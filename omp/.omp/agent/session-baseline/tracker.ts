import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { ExtensionAPI, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { absolutePath, appliedAstFiles, appliesPreview, astPreviews, isLocalPath } from "./ast-preview.ts";
import { addedInFiles, introducedFindings, readFiles, scanFiles, type FileBaseline, type FileContents, type Finding, type Located, type ScanCache, type Scanner } from "./baseline.ts";
import { acquireCallSnapshot, type CallSnapshot } from "./call-snapshot.ts";
import { captureShellBaselines, changesByOthers, shellWrites, type WorkingTree } from "./working-tree.ts";

type Entry<F extends Finding> = FileBaseline<F> & { readonly kind: "file" };
type Inherited<F extends Finding> = FileBaseline<F> & { readonly kind: "inherited" };
type HandedOver<F extends Finding> = { readonly files: Map<string, Entry<F>>; readonly inherited: readonly Inherited<F>[] };
type StopEntry = { readonly kind: "stop"; readonly key: string };
type FileWrite<F extends Finding> = { readonly before: readonly FileContents[]; readonly baseline: readonly FileBaseline<F>[] };

export const fileWritingTools: ReadonlySet<string> = new Set(["edit", "write", "ast_edit"]);
const shellTools: ReadonlySet<string> = new Set(["bash", "eval"]);
export const writingTools: ReadonlySet<string> = new Set(["edit", "write", ...shellTools]);

const sectionHeader = /^\[(.+)#[0-9a-f]{4}\]\s*$/gim;
const renameOperation = /^MV (.+)$/gm;

export const editedPaths = (toolName: string, input: Record<string, unknown>): string[] => {
	if (!fileWritingTools.has(toolName)) return [];
	const patch = toolName === "edit" && typeof input.input === "string" ? input.input : "";
	const sections = [...patch.matchAll(sectionHeader)].map(match => match[1]);
	const destinations = [...patch.matchAll(renameOperation)].map(match => match[1].trim().replace(/^"(.*)"$/, "$1"));
	const named: unknown[] = Array.isArray(input.paths) ? input.paths : [input.path];
	return [...new Set([...sections, ...destinations, ...named])].filter((path): path is string => typeof path === "string" && isLocalPath(path));
};

const maximumStopBlocks = 3;
const ancestors = (dir: string): string[] => (dirname(dir) === dir ? [dir] : [dir, ...ancestors(dirname(dir))]);

const rootArtifactDir = (sessionFile: string): string =>
	ancestors(dirname(sessionFile)).findLast(dir => existsSync(`${dir}.jsonl`)) ?? sessionFile.replace(/\.jsonl$/, "");

type Shared = { readonly role: "main" | "sub"; readonly file: string };

export type SessionFindings<F extends Finding> = {
	/** Findings the session added, wherever it worked, each with an absolute path. */
	readonly added: () => Promise<Located<F>[]>;
	readonly addedAfterWrite: (event: ToolResultEvent) => Promise<Located<F>[]>;
	readonly shouldBlock: (findings: readonly Located<F>[]) => boolean;
};

/** Records baselines for `scanner` as the session goes; `entryType` names its records in the session. */
export const trackSession = <F extends Finding>(
	pi: Pick<ExtensionAPI, "on" | "appendEntry" | "logger">,
	scanner: Scanner<F>,
	entryType: string,
	{ onlyReportChanged = false } = {},
): SessionFindings<F> => {
	const stopEntryType = `${entryType}.stop-block`;
	const entries = new Map<string, Entry<F>>();
	const inherited: Inherited<F>[] = [];
	const fileWrites = new Map<string, FileWrite<F>>();
	const attempts = new Map<string, number>();
	const shells = new Map<string, { call: CallSnapshot; trees: WorkingTree[] }>();
	const changed = new WeakSet<ToolResultEvent>();
	const scanCache: ScanCache<F> | undefined = onlyReportChanged ? new Map() : undefined;
	const previews = astPreviews();
	let shared: Shared | undefined;

	const handedOver = async (): Promise<HandedOver<F>> => {
		const first = new Map<string, Entry<F>>();
		const brought: Inherited<F>[] = [];
		if (shared?.role !== "main" || !existsSync(shared.file)) return { files: first, inherited: brought };
		for (const line of (await readFile(shared.file, "utf8")).split("\n")) {
			if (line === "") continue;
			let entry: Entry<F> | Inherited<F> | null;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if ((entry?.kind !== "file" && entry?.kind !== "inherited") || typeof entry.path !== "string" || !isAbsolute(entry.path) || !Array.isArray(entry.findings)) continue;
			if (entry.kind === "inherited") brought.push(entry);
			else if (!first.has(entry.path)) first.set(entry.path, entry);
		}
		return { files: first, inherited: brought };
	};

	const share = async (records: readonly (Entry<F> | Inherited<F>)[]): Promise<void> => {
		if (shared?.role === "sub" && records.length > 0) {
			await appendFile(shared.file, `\n${records.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		}
	};

	const record = async (baselines: readonly FileBaseline<F>[]): Promise<void> => {
		if (baselines.length === 0) return;
		const fromSubagents = (await handedOver()).files;
		const captured = baselines.values().filter(baseline => !entries.has(baseline.path))
			.map((baseline): Entry<F> => fromSubagents.get(baseline.path) ?? { ...baseline, kind: "file" }).toArray();
		await share(captured);
		for (const entry of captured) {
			if (entries.has(entry.path)) continue;
			pi.appendEntry(entryType, entry);
			entries.set(entry.path, entry);
		}
	};

	const recordInherited = async (root: string, from: string | undefined, to: string): Promise<void> => {
		const paths = new Set([...(await handedOver()).files.keys(), ...entries.keys()].values().map(path => relative(root, path))
			.filter(path => path !== "" && !path.startsWith("..") && !isAbsolute(path)));
		if (paths.size === 0) return;
		const brought = (await introducedFindings(scanner, await changesByOthers(root, from, to, [...paths])))
			.map((baseline): Inherited<F> => ({ ...baseline, kind: "inherited" }));
		await share(brought);
		for (const entry of brought) {
			pi.appendEntry(entryType, entry);
			inherited.push(entry);
		}
	};

	const restore = (
		branch: readonly { readonly type: string; readonly customType?: string; readonly data?: unknown }[],
		role: "main" | "sub",
		sessionFile: string | undefined,
	): void => {
		entries.clear();
		inherited.length = 0;
		fileWrites.clear();
		attempts.clear();
		previews.clear();
		for (const { call } of shells.values()) call.release();
		shells.clear();
		shared = sessionFile === undefined ? undefined : { role, file: join(rootArtifactDir(sessionFile), `${entryType}.jsonl`) };
		scanCache?.clear();
		for (const entry of branch) {
			if (entry.type !== "custom") continue;
			const data = entry.data as Entry<F> | Inherited<F> | StopEntry | undefined;
			if (entry.customType === stopEntryType && data?.kind === "stop") {
				attempts.set(data.key, (attempts.get(data.key) ?? 0) + 1);
			} else if (entry.customType === entryType && data?.kind === "inherited") {
				inherited.push(data);
			} else if (entry.customType === entryType && data?.kind === "file" && !entries.has(data.path)) {
				entries.set(data.path, data);
			}
		}
	};

	const warn = pi.logger.warn.bind(pi.logger);
	const ownSource = (path: string): boolean => scanner.isSource(path) && !entries.has(path);
	const shellSource = onlyReportChanged ? scanner.isSource : ownSource;

	pi.on("session_start", (_event, ctx) => restore(ctx.sessionManager.getBranch(), ctx.agent.kind, ctx.sessionManager.getSessionFile()));
	pi.on("session_switch", (_event, ctx) => restore(ctx.sessionManager.getBranch(), ctx.agent.kind, ctx.sessionManager.getSessionFile()));
	pi.on("tool_call", async (event, ctx) => {
		const { toolName, input, toolCallId } = event;
		const previewPaths = appliesPreview(toolName, input) ? previews.pending(ctx.agent.id) : [];
		if (shellTools.has(toolName) || (toolName === "resolve" && previewPaths.length > 0)) {
			const call = acquireCallSnapshot(ctx.cwd, ctx.agent.id, toolCallId);
			try {
				shells.set(toolCallId, { call, trees: await captureShellBaselines(await call.before, shellSource, warn) });
			} catch (error) {
				call.release();
				warn("Could not capture shell write baseline", { root: ctx.cwd, error: String(error) });
			}
		}
		const targets = toolName === "edit" || toolName === "write"
			? editedPaths(toolName, input).map(path => absolutePath(path, ctx.cwd))
			: previewPaths;
		if (targets.length === 0) return;
		const paths = [...new Set(targets)].filter(shellSource);
		if (paths.length === 0) return;
		try {
			const before = await readFiles(paths);
			fileWrites.set(event.toolCallId, { before, baseline: await scanFiles(scanner, before.filter(file => ownSource(file.path))) });
		} catch (error) {
			pi.logger.warn("Could not capture file write baseline", { entryType, paths, error: String(error) });
		}
	});
	pi.on("tool_result", async (event, ctx) => {
		previews.observe(event, ctx.cwd, ctx.agent.id);
		const actual = event.toolName === "resolve" || (event.toolName === "bash" && fileWrites.has(event.toolCallId))
			? new Set(appliedAstFiles(event).map(path => absolutePath(path, ctx.cwd)))
			: undefined;
		const write = fileWrites.get(event.toolCallId);
		if (write !== undefined) {
			fileWrites.delete(event.toolCallId);
			try {
				const current = await readFiles(write.before.map(file => file.path));
				const written = new Set(write.before.flatMap((file, index) =>
					(actual === undefined || actual.has(file.path)) && file.text !== current[index].text ? [file.path] : []));
				if (written.size > 0) changed.add(event);
				await record(write.baseline.filter(file => written.has(file.path)));
			} catch (error) {
				pi.logger.warn("Could not attribute file writes", { entryType, error: String(error) });
			}
		}
		const snapshot = shells.get(event.toolCallId);
		if (snapshot === undefined) return;
		shells.delete(event.toolCallId);
		const { call, trees } = snapshot;
		try {
			if (actual?.size === 0 && event.toolName === "resolve") return;
			const relevant = (path: string) => !call.restored.has(path) && shellSource(path) &&
				(event.toolName !== "resolve" || actual === undefined || actual.has(path));
			for (const tree of trees) {
				try {
					const files = await shellWrites(tree, relevant, warn, call.after);
					if (files.length > 0) changed.add(event);
					await record(await scanFiles(scanner, files.filter(file => ownSource(file.path))));
				} catch (error) {
					warn("Could not attribute shell writes", { root: tree.root, error: String(error) });
				}
			}
			for (const tree of trees) {
				try {
					const after = await call.after(tree);
					if (after.head !== undefined && after.head !== tree.head) await recordInherited(tree.root, tree.head, after.head);
				} catch (error) {
					warn("Could not attribute commits by others", { root: tree.root, error: String(error) });
				}
			}
		} finally {
			call.release();
		}
	});

	const added = async () => {
		const { files: merged, inherited: fromSubagents } = await handedOver();
		for (const [path, entry] of entries) merged.set(path, entry);
		const brought = Map.groupBy([...fromSubagents, ...inherited], entry => entry.path);
		const baselines = merged.values().map(entry => ({ path: entry.path, findings: [...entry.findings, ...(brought.get(entry.path) ?? []).flatMap(record => record.findings)] }));
		return addedInFiles(scanner, [...baselines], scanCache);
	};
	return {
		added,
		addedAfterWrite: async event => !onlyReportChanged || changed.has(event) ? added() : [],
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
