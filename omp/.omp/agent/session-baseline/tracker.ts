import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { addedInFiles, readFiles, scanFiles, type FileBaseline, type FileContents, type Finding, type Located, type Scanner } from "./baseline.ts";
import { beforeShellCall, shellWrites, type WorkingTree } from "./working-tree.ts";

type Entry<F extends Finding> = FileBaseline<F> & { readonly kind: "file" };
type StopEntry = { readonly kind: "stop"; readonly key: string };
type FileWrite<F extends Finding> = { readonly before: readonly FileContents[]; readonly baseline: readonly FileBaseline<F>[] };

export const fileWritingTools: ReadonlySet<string> = new Set(["edit", "write", "ast_edit"]);
const shellTools: ReadonlySet<string> = new Set(["bash", "eval"]);
export const writingTools: ReadonlySet<string> = new Set([...fileWritingTools, ...shellTools]);

const internalUrl = /^[a-z][a-z0-9+.-]*:\/\//i;
const sectionHeader = /^\[(.+)#[0-9a-f]{4}\]\s*$/gim;
const renameOperation = /^MV (.+)$/gm;

export const editedPaths = (toolName: string, input: Record<string, unknown>): string[] => {
	if (!fileWritingTools.has(toolName)) return [];
	const patch = toolName === "edit" && typeof input.input === "string" ? input.input : "";
	const sections = [...patch.matchAll(sectionHeader)].map(match => match[1]);
	const destinations = [...patch.matchAll(renameOperation)].map(match => match[1].trim().replace(/^"(.*)"$/, "$1"));
	const named: unknown[] = Array.isArray(input.paths) ? input.paths : [input.path];
	return [...new Set([...sections, ...destinations, ...named])].filter((path): path is string => typeof path === "string" && !internalUrl.test(path));
};

const toAbsolute = (path: string, cwd: string): string => {
	const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
	return resolve(cwd, expanded);
};

const maximumStopBlocks = 3;
const ancestors = (dir: string): string[] => (dirname(dir) === dir ? [dir] : [dir, ...ancestors(dirname(dir))]);

const rootArtifactDir = (sessionFile: string): string =>
	ancestors(dirname(sessionFile)).findLast(dir => existsSync(`${dir}.jsonl`)) ?? sessionFile.replace(/\.jsonl$/, "");

type Shared = { readonly role: "main" | "sub"; readonly file: string };

export type SessionFindings<F extends Finding> = {
	/** Findings the session added, wherever it worked, each with an absolute path. */
	readonly added: () => Promise<Located<F>[]>;
	readonly shouldBlock: (findings: readonly Located<F>[]) => boolean;
};

/** Records baselines for `scanner` as the session goes; `entryType` names its records in the session. */
export const trackSession = <F extends Finding>(pi: Pick<ExtensionAPI, "on" | "appendEntry" | "logger">, scanner: Scanner<F>, entryType: string): SessionFindings<F> => {
	const stopEntryType = `${entryType}.stop-block`;
	const entries = new Map<string, Entry<F>>();
	const fileWrites = new Map<string, FileWrite<F>>();
	const attempts = new Map<string, number>();
	const shells = new Map<string, WorkingTree[]>();
	let shared: Shared | undefined;

	const handedOverEntries = async (): Promise<Map<string, Entry<F>>> => {
		const first = new Map<string, Entry<F>>();
		if (shared?.role !== "main" || !existsSync(shared.file)) return first;
		for (const line of (await readFile(shared.file, "utf8")).split("\n")) {
			if (line === "") continue;
			let entry: Entry<F> | null;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry?.kind !== "file" || typeof entry.path !== "string" || !isAbsolute(entry.path) || !Array.isArray(entry.findings)) continue;
			if (!first.has(entry.path)) first.set(entry.path, entry);
		}
		return first;
	};

	const record = async (baselines: readonly FileBaseline<F>[]): Promise<void> => {
		if (baselines.length === 0) return;
		const fromSubagents = await handedOverEntries();
		const captured = baselines.values().filter(baseline => !entries.has(baseline.path))
			.map((baseline): Entry<F> => fromSubagents.get(baseline.path) ?? { ...baseline, kind: "file" }).toArray();
		if (shared?.role === "sub" && captured.length > 0) {
			await appendFile(shared.file, `\n${captured.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		}
		for (const entry of captured) {
			if (entries.has(entry.path)) continue;
			pi.appendEntry(entryType, entry);
			entries.set(entry.path, entry);
		}
	};

	const restore = (
		branch: readonly { readonly type: string; readonly customType?: string; readonly data?: unknown }[],
		role: "main" | "sub",
		sessionFile: string | undefined,
	): void => {
		entries.clear();
		fileWrites.clear();
		attempts.clear();
		shells.clear();
		shared = sessionFile === undefined ? undefined : { role, file: join(rootArtifactDir(sessionFile), `${entryType}.jsonl`) };
		for (const entry of branch) {
			if (entry.type !== "custom") continue;
			const data = entry.data as Entry<F> | StopEntry | undefined;
			if (entry.customType === stopEntryType && data?.kind === "stop") {
				attempts.set(data.key, (attempts.get(data.key) ?? 0) + 1);
			} else if (entry.customType === entryType && data?.kind === "file" && !entries.has(data.path)) {
				entries.set(data.path, data);
			}
		}
	};

	const warn = pi.logger.warn.bind(pi.logger);
	const ownSource = (path: string): boolean => scanner.isSource(path) && !entries.has(path);

	pi.on("session_start", (_event, ctx) => restore(ctx.sessionManager.getBranch(), ctx.agent.kind, ctx.sessionManager.getSessionFile()));
	pi.on("session_switch", (_event, ctx) => restore(ctx.sessionManager.getBranch(), ctx.agent.kind, ctx.sessionManager.getSessionFile()));
	pi.on("tool_call", async (event, ctx) => {
		if (shellTools.has(event.toolName)) {
			try {
				shells.set(event.toolCallId, await beforeShellCall(ctx.cwd, ownSource, warn));
			} catch (error) {
				warn("Could not capture shell write baseline", { root: ctx.cwd, error: String(error) });
			}
			return;
		}
		const paths = [...new Set(editedPaths(event.toolName, event.input).map(path => toAbsolute(path, ctx.cwd)))].filter(ownSource);
		if (paths.length === 0) return;
		try {
			const before = await readFiles(paths);
			fileWrites.set(event.toolCallId, { before, baseline: await scanFiles(scanner, before) });
		} catch (error) {
			pi.logger.warn("Could not capture file write baseline", { entryType, paths, error: String(error) });
		}
	});
	pi.on("tool_result", async event => {
		const write = fileWrites.get(event.toolCallId);
		if (write !== undefined) {
			fileWrites.delete(event.toolCallId);
			try {
				const current = await readFiles(write.before.map(file => file.path));
				await record(write.baseline.filter((_file, index) => write.before[index].text !== current[index].text));
			} catch (error) {
				pi.logger.warn("Could not attribute file writes", { entryType, error: String(error) });
			}
		}
		const before = shells.get(event.toolCallId);
		if (before === undefined) return;
		shells.delete(event.toolCallId);
		for (const tree of before) {
			try {
				const changed = await shellWrites(tree, ownSource, warn);
				await record(await scanFiles(scanner, changed));
			} catch (error) {
				warn("Could not attribute shell writes", { root: tree.root, error: String(error) });
			}
		}
	});

	return {
		added: async () => {
			const merged = await handedOverEntries();
			for (const [path, entry] of entries) merged.set(path, entry);
			return addedInFiles(scanner, [...merged.values()]);
		},
		shouldBlock: findings => {
			if (findings.length === 0) return false;
			const key = JSON.stringify(findings.map(({ path, kind, key }) => JSON.stringify([path, kind, key])).sort());
			const blocked = attempts.get(key) ?? 0;
			if (blocked <= maximumStopBlocks) {
				const entry: StopEntry = { kind: "stop", key };
				pi.appendEntry(stopEntryType, entry);
				attempts.set(key, blocked + 1);
			}
			if (blocked === maximumStopBlocks) warn("Stop block limit reached for unchanged findings", { entryType, count: findings.length });
			return blocked < maximumStopBlocks;
		},
	};
};
