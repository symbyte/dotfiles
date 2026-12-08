import { execFile, spawn } from "node:child_process";
import { access, chmod, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { editedPaths } from "../session-baseline/tracker.ts";
import { beforeShellCall, shellWrites, type WorkingTree } from "../session-baseline/working-tree.ts";

type WritePayload = { tool_name: "Write"; tool_input: { file_path: string; content: string } };
type BashPayload = { tool_name: "Bash"; tool_input: { command: string } };
type EditPayload = { tool_name: "Edit"; tool_input: { file_path: string; old_string: string; new_string: string } };
type Hook = { command: string; name: string };
type GuardSet = { root: string; hooks: Hook[] };
type Warn = (message: string) => void;
type FileState = { bytes: Buffer; mode: number } | null;
type Snapshot = { path: string; before: FileState; guards: GuardSet | undefined };
type PendingEdit = { files: Snapshot[]; rename: boolean; phase: "edit" | "resolve"; trees: WorkingTree[] };
type Resolution = { action: "apply" | "discard"; files: string[] };

const internalUrl = /^[a-z][a-z0-9+.-]*:\/\//i;
const trustedRemote = /^(?:(?:https?|ssh|git):\/\/(?:[^/@\s]+@)?github\.com\/|(?:[^@/:\s]+@)?github\.com:)codenta-ai\/[^\s/]+\/?$/i;
const isPathError = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;
const record = (value: unknown) => typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
const strings = (value: unknown) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
const absolutePath = (cwd: string, path: string) => resolve(cwd, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
const writePayload = (file_path: string, content: string): WritePayload => ({ tool_name: "Write", tool_input: { file_path, content } });

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => {
	try {
		const { stdout } = await exec("git", ["--no-pager", "-C", cwd, ...args], { timeout: 1000 });
		return stdout.replace(/\n$/, "");
	} catch (error) {
		if (isPathError(error, "ENOENT")) throw error;
		return undefined;
	}
};

const repoRoot = async (directory: string) => {
	for (let path = directory; ; path = dirname(path)) {
		try {
			if ((await stat(path)).isDirectory()) return await git(path, "rev-parse", "--show-toplevel");
		} catch (error) {
			if (!isPathError(error, "ENOENT") && !isPathError(error, "ENOTDIR")) throw error;
		}
		if (path === dirname(path)) return;
	}
};

const matches = (matcher: unknown, tool: string) => {
	if (matcher === undefined || matcher === "" || matcher === "*") return true;
	if (typeof matcher !== "string") return false;
	if (/^[\w ,|\-]+$/.test(matcher)) return matcher.split(/[|,]/).some(name => name.trim() === tool);
	try {
		return new RegExp(matcher).test(tool);
	} catch {
		return false;
	}
};

const hookName = (command: string) => {
	const script = /\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR)\/([^\s"'`;&|<>()]+)/.exec(command)?.[1]
		?? /(?:^|\s)["']?([^\s"'`;&|<>()]+\.[a-z]+)(?=["'\s;&|<>()]|$)/i.exec(command)?.[1]
		?? command.split(/\s+/, 1)[0];
	return basename(script);
};

const configuredGuards = async (directory: string, tool: string, warn: Warn): Promise<GuardSet | undefined> => {
	try {
		const root = await repoRoot(directory);
		if (!root) return;
		const configPath = join(root, ".claude/settings.json");
		await access(configPath);
		const remotes = await git(root, "config", "--local", "--null", "--get-regexp", "^remote\\..*\\.url$");
		if (!remotes?.split("\0").some(entry => trustedRemote.test(entry.slice(entry.indexOf("\n") + 1)))) return;
		const settings: unknown = JSON.parse(await readFile(configPath, "utf8"));
		const groups = record(record(settings)?.hooks)?.PreToolUse;
		if (!Array.isArray(groups)) return;
		const hooks: Hook[] = [];
		for (const group of groups) {
			const entry = record(group);
			if (!entry || !matches(entry.matcher, tool) || !Array.isArray(entry.hooks)) continue;
			for (const value of entry.hooks) {
				const hook = record(value);
				if (hook?.type !== "command" || typeof hook.command !== "string") continue;
				const command = hook.command.trim();
				if (command) hooks.push({ command, name: hookName(command) });
			}
		}
		if (hooks.length > 0) return { root, hooks };
	} catch (error) {
		if (isPathError(error, "ENOENT")) return;
		warn(`Could not load repository guards for ${directory}: ${String(error)}`);
	}
};

const parseDecision = (stdout: string) => {
	if (!stdout.trim()) return;
	try {
		const output: unknown = JSON.parse(stdout);
		const decision = record(record(output)?.hookSpecificOutput);
		if (decision?.permissionDecision !== "deny") return;
		return typeof decision.permissionDecisionReason === "string" ? decision.permissionDecisionReason : "Denied without a reason.";
	} catch {
		return;
	}
};

const runHook = (root: string, hook: Hook, payload: string, timeoutMs: number, warn: Warn) => {
	const command = hook.command.replace(/^(\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR)(?=\/)/, '"$1"');
	const { promise, resolve: done } = Promise.withResolvers<string | undefined>();
	let child;
	try {
		child = spawn("bash", ["-c", command], { cwd: root, env: { ...process.env, CLAUDE_PROJECT_DIR: root }, detached: true, stdio: "pipe" });
	} catch (error) {
		warn(`Repository guard ${hook.name} could not run: ${String(error)}`);
		return;
	}
	let stdout = "";
	let stderr = "";
	let finished = false;
	const finish = (reason?: string, warning?: string) => {
		if (finished) return;
		finished = true;
		clearTimeout(timer);
		if (warning) warn(`Repository guard ${hook.name} ${warning}`);
		done(reason);
	};
	const timer = setTimeout(() => {
		if (child.pid !== undefined) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		}
		finish(undefined, `timed out after ${timeoutMs} ms`);
	}, timeoutMs);
	child.stdout?.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
	child.stderr?.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
	child.stdin?.on("error", () => {});
	child.on("error", error => finish(undefined, `could not run: ${error.message}`));
	child.on("close", (code, signal) => {
		if (code === 0) finish(parseDecision(stdout));
		else if (code === 2) finish(stderr.trim() || "Denied without a reason.");
		else finish(undefined, code === null ? `terminated by ${signal}` : `failed with exit ${code}`);
	});
	child.stdin?.end(payload);
	return promise;
};

const check = async (guards: GuardSet, payload: WritePayload | BashPayload | EditPayload, timeoutMs: number, warn: Warn) => {
	const json = JSON.stringify(payload);
	const reasons = await Promise.all(guards.hooks.map(hook => runHook(guards.root, hook, json, timeoutMs, warn)));
	const denied = reasons.findIndex(reason => reason !== undefined);
	if (denied >= 0) return `Repository guard ${guards.hooks[denied].name} refused this: ${reasons[denied]}`;
};

const readState = async (path: string): Promise<FileState> => {
	try {
		const info = await stat(path);
		if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
		return { bytes: await readFile(path), mode: info.mode };
	} catch (error) {
		if (isPathError(error, "ENOENT")) return null;
		throw error;
	}
};

const putState = async (path: string, state: FileState, current: FileState) => {
	if (state === null) await unlink(path);
	else {
		await writeFile(path, state.bytes);
		if (current?.mode !== state.mode) await chmod(path, state.mode);
	}
};

const editRenames = (input: Record<string, unknown>) => [
	...(typeof input.input === "string" ? Array.from(input.input.matchAll(/^(?:MV |\*\*\* Move to: )(.+)$/gm), match => match[1].trim().replace(/^"(.*)"$/, "$1")) : []),
	...strings(Array.isArray(input.edits) ? input.edits.map(edit => record(edit)?.rename) : []),
];

const astResolution = (details: unknown): Resolution | undefined => {
	const result = record(details);
	if (result?.sourceToolName !== "ast_edit" || (result.action !== "apply" && result.action !== "discard")) return;
	return { action: result.action, files: strings(record(result.sourceResultDetails)?.files) };
};

const resolutions = (tool: string, details: unknown) => {
	if (tool === "resolve" || tool === "reject") return [astResolution(details)].filter(entry => entry !== undefined);
	const commands = tool === "bash" ? record(details)?.toolCommands : undefined;
	if (!Array.isArray(commands)) return [];
	return commands.flatMap(value => {
		const command = record(value);
		if (command?.mode !== "execute" || (command.tool !== "resolve" && command.tool !== "reject")) return [];
		const resolution = astResolution(command.inner);
		return resolution ? [resolution] : [];
	});
};

export const createRepoClaudeGuards = ({ warn, timeoutMs = 10_000 }: { warn: Warn; timeoutMs?: number }) => {
	const pending = new Map<string, PendingEdit>();
	const previews = new Map<string, string[][]>();
	const gitWarn = (message: string, data: { root: string; error?: string }) => warn(`${message} (${data.root})${data.error ? `: ${data.error}` : ""}`);

	const snapshot = async (id: string, paths: string[], rename: boolean, phase: PendingEdit["phase"]) => {
		const files: Snapshot[] = [];
		const byDirectory = new Map<string, Promise<GuardSet | undefined>>();
		for (const path of new Set(paths)) {
			const directory = dirname(path);
			let guards = byDirectory.get(directory);
			if (guards === undefined) {
				guards = configuredGuards(directory, "Edit", warn);
				byDirectory.set(directory, guards);
			}
			const configured = await guards;
			if (!configured && !rename) continue;
			try {
				files.push({ path, before: await readState(path), guards: configured });
			} catch (error) {
				warn(`Could not snapshot ${path} for repository guards: ${String(error)}`);
			}
		}
		if (phase === "edit" && !files.some(file => file.guards)) return;
		const roots = phase === "resolve" ? new Set(files.flatMap(({ guards }) => guards ? [guards.root] : [])) : [];
		const trees: WorkingTree[] = [];
		for (const root of roots) trees.push(...await beforeShellCall(root, () => true, gitWarn));
		pending.set(id, { files, rename, phase, trees });
	};

	const beforeToolCall = async (id: string, tool: string, input: Record<string, unknown>, cwd: string, agent = "") => {
		if (tool === "edit") {
			const targets = editRenames(input);
			await snapshot(id, [...editedPaths(tool, input), ...targets].flatMap(path => internalUrl.test(path) ? [] : [absolutePath(cwd, path)]), targets.length > 0, "edit");
			return;
		}
		let reason: string | undefined;
		if (tool === "write" && typeof input.path === "string" && typeof input.content === "string" && !internalUrl.test(input.path)) {
			const path = absolutePath(cwd, input.path);
			const guards = await configuredGuards(dirname(path), "Write", warn);
			if (guards) reason = await check(guards, writePayload(path, input.content), timeoutMs, warn);
		} else if (tool === "bash" && typeof input.command === "string") {
			const guards = await configuredGuards(cwd, "Bash", warn);
			if (guards) reason = await check(guards, { tool_name: "Bash", tool_input: { command: input.command } }, timeoutMs, warn);
		}
		if (reason !== undefined) return { block: true, reason };
		if (tool === "resolve" || tool === "bash") {
			const stack = previews.get(agent);
			const paths = tool === "resolve" ? stack?.at(-1) : stack?.flat();
			if (paths !== undefined) await snapshot(id, paths, false, "resolve");
		}
	};

	const afterToolResult = async (id: string, tool = "edit", details?: unknown, cwd = "", agent = "", parentId?: string) => {
		if (tool === "ast_edit") {
			const preview = record(details);
			const files = strings(preview?.files).filter(path => !internalUrl.test(path));
			if (preview?.applied === false && files.length > 0) {
				const previewCwd = typeof preview.cwd === "string" ? preview.cwd : cwd;
				const stack = previews.get(agent) ?? [];
				stack.push(files.map(path => absolutePath(previewCwd, path)));
				previews.set(agent, stack);
			}
			return;
		}
		const entry = pending.get(id);
		pending.delete(id);
		if ((tool === "resolve" || tool === "reject") && parentId && pending.get(parentId)?.phase === "resolve") return;
		const resolved = resolutions(tool, details);
		const stack = previews.get(agent);
		if (stack && resolved.length > 0) {
			stack.splice(Math.max(0, stack.length - resolved.length));
			if (stack.length === 0) previews.delete(agent);
		}
		if (!entry) return;
		if (entry.phase === "resolve" && !resolved.some(result => result.action === "apply")) return;
		const applied = new Set(resolved.flatMap(result => result.files.flatMap(path => internalUrl.test(path) ? [] : [absolutePath(cwd, path)])));
		const files = entry.files;
		const messages: string[] = [];
		if (applied.size > 0) {
			const extra = new Set(applied);
			for (const file of files) extra.delete(file.path);
			const baseline = new Map<string, string>();
			if (extra.size > 0) {
				for (const tree of entry.trees) {
					try {
						for (const previous of await shellWrites(tree, path => extra.has(path), gitWarn)) {
							if (previous.text !== undefined) baseline.set(previous.path, previous.text);
						}
					} catch (error) {
						gitWarn("Could not read the pre-apply Git baseline", { root: tree.root, error: String(error) });
					}
				}
			}
			for (const path of extra) {
				const guards = await configuredGuards(dirname(path), "Edit", warn);
				if (!guards) continue;
				try {
					const after = await readState(path);
					if (!after) continue;
					const text = baseline.get(path);
					if (text !== undefined) {
						files.push({ path, before: { bytes: Buffer.from(text), mode: after.mode }, guards });
					} else {
						const reason = await check(guards, { tool_name: "Edit", tool_input: { file_path: path, old_string: "", new_string: after.bytes.toString("utf8") } }, timeoutMs, warn);
						if (reason !== undefined) messages.push(`The edit to ${path} was not undone because its previous content is unknown. ${reason}`);
					}
				} catch (error) {
					warn(`Could not check the unpreviewed AST edit to ${path}: ${String(error)}`);
				}
			}
		}
		const changed: { file: Snapshot; after: FileState }[] = [];
		for (const file of files) {
			if (entry.phase === "resolve" && applied.size > 0 && !applied.has(file.path)) continue;
			try {
				const after = await readState(file.path);
				if (after === null ? file.before === null : file.before?.bytes.equals(after.bytes)) continue;
				await putState(file.path, file.before, after);
				changed.push({ file, after });
			} catch (error) {
				warn(`Could not restore ${file.path} for repository guards: ${String(error)}`);
			}
		}
		const decisions = await Promise.all(changed.map(({ file, after }) => file.guards && check(file.guards, writePayload(file.path, after?.bytes.toString("utf8") ?? ""), timeoutMs, warn)));
		const renameDenied = entry.rename && decisions.some(reason => reason !== undefined);
		for (const [index, { file, after }] of changed.entries()) {
			const reason = decisions[index];
			if (reason !== undefined) messages.push(`The edit to ${file.path} was undone. ${reason}`);
			else if (!renameDenied) {
				try {
					await putState(file.path, after, file.before);
				} catch (error) {
					warn(`Could not reapply ${file.path} after repository guards: ${String(error)}`);
					messages.push(`Could not reapply the edit to ${file.path}: ${String(error)}`);
				}
			}
		}
		if (renameDenied) messages.push("The full edit was undone to preserve the rename source.");
		if (messages.length > 0) return { additionalContext: messages.join("\n\n") };
	};

	return { beforeToolCall, afterToolResult };
};
