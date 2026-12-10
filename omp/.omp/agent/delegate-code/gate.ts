import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { editedPaths } from "../session-baseline/tracker.ts";

const codeExtensions = ".ts .tsx .js .jsx .mjs .cjs .mts .cts .py .go .rs .java .kt .rb .php .vue .svelte .mdx .sh .bash .zsh .lua .sql .prisma .css .scss .html .c .h .cpp .swift";
const extensions = new Set(codeExtensions.split(" "));
const configuration = "configuration (.yml, .yaml, .toml, .ini, .json, .env.example, .gitignore, .editorconfig, Dockerfile, Makefile)";
const configurationNames = new Set([".gitignore", ".editorconfig", "dockerfile", "makefile"]);

export const isKickoffSession = (entries: readonly SessionEntry[]): boolean =>
	entries.some(entry => {
		if (entry.type !== "custom_message" || entry.customType !== "skill-prompt") return false;
		const { details } = entry;
		return typeof details === "object" && details !== null && "name" in details && details.name === "kickoff";
	});

export const shouldEnforceDelegation = (ctx: ExtensionContext, logger: ExtensionAPI["logger"]): boolean => {
	if (ctx.agent.kind !== "main") return false;
	try {
		if (!ctx.sessionManager) throw new Error("Session manager unavailable");
		return isKickoffSession(ctx.sessionManager.getBranch());
	} catch (error) {
		logger.warn("Could not read the session branch; enforcing code delegation", { cwd: ctx.cwd, error: String(error) });
		return true;
	}
};

const mayContainCredentials = (path: string): boolean => /^\.env/i.test(basename(path)) ||
	/(?:^|\/)\.config\/[^/]+\/credentials[^/]*$/i.test(path) || basename(path) === "credentials";

export const isCodeExtension = (path: string): boolean => !mayContainCredentials(path) && extensions.has(extname(path).toLowerCase());
export const canBeScript = (path: string): boolean => extname(path) === "" && !mayContainCredentials(path) && !configurationNames.has(basename(path).toLowerCase());
export const hasShebang = (bytes: Uint8Array): boolean => bytes[0] === 35 && bytes[1] === 33;

const absolute = (cwd: string, path: string): string => path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path);
const briefPathPrefix = (cwd: string): string =>
	resolve(cwd, process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "brief") + sep;

const isScript = (path: string): boolean => {
	const stat = statSync(path, { throwIfNoEntry: false });
	if (!stat?.isFile() || (stat.mode & 0o111) === 0) return false;
	const file = openSync(path, "r");
	try {
		const prefix = Buffer.alloc(2);
		return fstatSync(file).isFile() && readSync(file, prefix, 0, 2, 0) === 2 && hasShebang(prefix);
	} finally {
		closeSync(file);
	}
};

type ToolInput = Parameters<typeof editedPaths>[1];

const toolText = (input: ToolInput, field: string): string | undefined => {
	const value = input[field];
	return typeof value === "string" ? value : undefined;
};

const scriptContent = /^#!(?!\[)/;

const patchScripts = (patch: string): Set<string> => {
	const paths = new Set<string>();
	let path: string | undefined;
	for (const line of patch.split("\n")) {
		const header = /^\[(.+)#[0-9a-f]{4}\]$/i.exec(line.trimEnd());
		if (header) path = header[1];
		if (path !== undefined && line.startsWith("+") && scriptContent.test(line.slice(1))) paths.add(path);
	}
	return paths;
};

export const codeTargets = (toolName: string, input: ToolInput, cwd = process.cwd()): string[] => {
	const patch = toolName === "edit" ? toolText(input, "input") : undefined;
	let newScripts: Set<string> | undefined;
	let briefPrefix: string | undefined;
	return editedPaths(toolName, input).filter(path => {
		const codeTarget = isCodeExtension(path);
		const scriptTarget = !codeTarget && canBeScript(path);
		if (!codeTarget && toolName !== "ast_edit" && !scriptTarget) return false;
		const fullPath = absolute(cwd, path);
		if (fullPath.startsWith(briefPrefix ??= briefPathPrefix(cwd))) return false;
		if (codeTarget) return true;
		if (scriptTarget) {
			if (toolName === "write" && scriptContent.test(toolText(input, "content") ?? "")) return true;
			if (patch !== undefined && (newScripts ??= patchScripts(patch)).has(path)) return true;
			if (isScript(fullPath)) return true;
		}
		if (toolName !== "ast_edit") return false;
		const stat = statSync(fullPath, { throwIfNoEntry: false });
		return /[*?[{]/.test(path) || stat?.isDirectory() || (stat === undefined && scriptTarget);
	});
};

const guidance = "Spawn an `implementer` with a spec instead: the goal, the files it may change, and the checks to run.";

const refusal = (paths: readonly string[]): string =>
	`In a kickoff session, the top-level session plans and delegates; code changes go to \`implementer\` subagents (~/.omp/agent/AGENTS.md), so this change to ${paths.join(", ")} was refused. ${guidance} That includes fixes the comment or React effect checks ask for. Code files are ${codeExtensions} and executable extensionless scripts with a shebang. Markdown, text, ${configuration}, brief pages under ~/.local/state/brief (or $XDG_STATE_HOME/brief when set), and internal URLs such as local:// stay writable here.`;

export const delegationRefusal = (agent: "main" | "sub", toolName: string, input: ToolInput, cwd?: string): string | undefined => {
	const targets = agent === "main" ? codeTargets(toolName, input, cwd) : [];
	return targets.length === 0 ? undefined : refusal(targets);
};

const bashWriteTargets = (command: string): string[] => {
	const tokens = command.match(/&?>>?|<<<?|[;&|\n]+|(?:\\.|"[^"]*"|'[^']*'|[^\s<>&;|'"\\])+/g) ?? [];
	const paths: string[] = [];
	let words: string[] = [];
	const addOperands = () => {
		const name = basename(words[0] ?? "");
		const operands = words.slice(1).filter(word => !word.startsWith("-"));
		if (name === "tee" || name === "mv" || (name === "sed" && words.some(word => /^-i|^--in-place(?:=|$)/.test(word)))) {
			paths.push(...operands);
		} else if (name === "cp" && operands.length > 1) {
			paths.push(operands.at(-1)!);
		}
		words = [];
	};
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (/^[;&|\n]+$/.test(token)) {
			addOperands();
		} else if (/^&?>>?$/.test(token)) {
			paths.push(tokens[++index] ?? "");
		} else {
			words.push(token);
		}
	}
	addOperands();
	return paths.map(path => path.replace(/^(["'])(.*)\1$/, "$2").replace(/\\(.)/g, "$1"));
};

export const backgroundWriteRefusal = (toolName: string, input: ToolInput, cwd: string): string | undefined => {
	if (toolName !== "bash") return;
	const command = toolText(input, "command");
	if (command === undefined) return;
	if (input.async !== true && !toolText(input, "name")?.trim() && !toolText(input, "notify")?.trim()) return;
	let briefPrefix: string | undefined;
	const paths = bashWriteTargets(command).filter(path => {
		const codeTarget = isCodeExtension(path);
		if (!codeTarget && !canBeScript(path)) return false;
		const fullPath = absolute(cwd, path);
		return !fullPath.startsWith(briefPrefix ??= briefPathPrefix(cwd)) && (codeTarget || isScript(fullPath));
	});
	return paths.length === 0 ? undefined : refusal([...new Set(paths)]);
};

export const rollbackNotice = (paths: readonly string[]): string =>
	`The changes to these code files were undone: ${paths.map(path => JSON.stringify(path)).join(", ")}. In a kickoff session, the top-level session must delegate these changes. ${guidance}`;
