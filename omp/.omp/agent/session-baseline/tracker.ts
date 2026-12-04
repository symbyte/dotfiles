import { existsSync, statSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { addedInFile, addedInRepo, captureFile, captureRepo, type Finding, type Located, repoRoot, type RepoBaseline, type Scanner } from "./baseline.ts";

// Each repository the session works in is recorded as first found, and so is
// each file outside a repository, before the session first changes it; the
// records are kept in the session so a resumed session compares against the
// same starting point.

type Entry<F extends Finding> =
	| { readonly kind: "repo"; readonly baseline: RepoBaseline<F> }
	| { readonly kind: "file"; readonly path: string; readonly findings: readonly F[] };

export const fileWritingTools: ReadonlySet<string> = new Set(["edit", "write", "ast_edit"]);

const internalUrl = /^[a-z][a-z0-9+.-]*:\/\//i;
const sectionHeader = /^\[(.+)#[0-9a-f]{4}\]\s*$/gim;

export const editedPaths = (toolName: string, input: Record<string, unknown>): string[] => {
	if (!fileWritingTools.has(toolName)) return [];
	const sections = toolName === "edit" && typeof input.input === "string" ? [...input.input.matchAll(sectionHeader)].map(match => match[1]) : [];
	const named: unknown[] = Array.isArray(input.paths) ? input.paths : [input.path];
	return [...new Set([...sections, ...named])].filter((path): path is string => typeof path === "string" && !internalUrl.test(path));
};

const toAbsolute = (path: string, cwd: string): string => {
	const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
	return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
};

const existingAncestor = (path: string): string => (existsSync(path) ? path : existingAncestor(dirname(path)));

const ancestors = (dir: string): string[] => (dirname(dir) === dir ? [dir] : [dir, ...ancestors(dirname(dir))]);

const rootArtifactDir = (sessionFile: string): string =>
	ancestors(dirname(sessionFile)).findLast(dir => existsSync(`${dir}.jsonl`)) ?? sessionFile.replace(/\.jsonl$/, "");

const keyOf = <F extends Finding>(entry: Entry<F>): string => (entry.kind === "repo" ? entry.baseline.root : entry.path);

type Shared = { readonly role: "main" | "sub"; readonly file: string };

export type SessionFindings<F extends Finding> = {
	/** Findings the session added, wherever it worked, each with an absolute path. */
	readonly added: () => Promise<Located<F>[]>;
};

/** Records baselines for `scanner` as the session goes; `entryType` names its records in the session. */
export const trackSession = <F extends Finding>(pi: Pick<ExtensionAPI, "on" | "appendEntry">, scanner: Scanner<F>, entryType: string): SessionFindings<F> => {
	let entries = new Map<string, Promise<Entry<F>>>();
	let shared: Shared | undefined;
	let handedOver = new Set<string>();

	const handedOverEntries = async (): Promise<Map<string, Entry<F>>> => {
		const first = new Map<string, Entry<F>>();
		if (shared?.role !== "main" || !existsSync(shared.file)) return first;
		const completeLines = (await readFile(shared.file, "utf8")).split("\n").slice(0, -1);
		for (const line of completeLines) {
			const entry: Entry<F> = JSON.parse(line);
			if (!first.has(keyOf(entry))) first.set(keyOf(entry), entry);
		}
		for (const [key, entry] of first) if (entry.kind === "repo" && !existsSync(entry.baseline.root)) first.delete(key);
		return first;
	};

	const capture = async (key: string, root: string | undefined, path: string): Promise<Entry<F>> =>
		(await handedOverEntries()).get(key) ??
		(root === undefined ? { kind: "file", path, findings: await captureFile(scanner, path) } : { kind: "repo", baseline: await captureRepo(scanner, root) });

	const track = async (path: string): Promise<string | undefined> => {
		const nearest = existingAncestor(path);
		const root = await repoRoot(statSync(nearest).isDirectory() ? nearest : dirname(nearest));
		const key = root ?? (scanner.isSource(path) ? path : undefined);
		if (key === undefined || entries.has(key)) return key;
		const entry = capture(key, root, path);
		entries.set(key, entry);
		pi.appendEntry(entryType, await entry);
		return key;
	};

	const handOver = async (key: string): Promise<void> => {
		if (shared?.role !== "sub" || handedOver.has(key)) return;
		handedOver.add(key);
		await appendFile(shared.file, `${JSON.stringify(await entries.get(key))}\n`);
	};

	const restore = async (
		cwd: string,
		branch: readonly { readonly type: string; readonly customType?: string; readonly data?: unknown }[],
		role: "main" | "sub",
		sessionFile: string | undefined,
	): Promise<void> => {
		entries = new Map();
		handedOver = new Set();
		shared = sessionFile === undefined ? undefined : { role, file: join(rootArtifactDir(sessionFile), `${entryType}.jsonl`) };
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== entryType) continue;
			// SAFETY: entries of this custom type are written only by `track` above, as `Entry` values.
			const data = entry.data as Entry<F>;
			entries.set(keyOf(data), Promise.resolve(data));
		}
		await track(cwd);
	};

	pi.on("session_start", (_event, ctx) => restore(ctx.cwd, ctx.sessionManager.getBranch(), ctx.agent.kind, ctx.sessionManager.getSessionFile()));
	pi.on("session_switch", (_event, ctx) => restore(ctx.cwd, ctx.sessionManager.getBranch(), ctx.agent.kind, ctx.sessionManager.getSessionFile()));
	pi.on("tool_call", async (event, ctx) => {
		const keys = await Promise.all(editedPaths(event.toolName, event.input).map(path => track(toAbsolute(path, ctx.cwd))));
		for (const key of new Set(keys)) if (key !== undefined) await handOver(key);
	});

	const addedIn = async (entry: Entry<F>): Promise<Located<F>[]> => {
		if (entry.kind === "file") return addedInFile(scanner, entry.path, entry.findings);
		const found = await addedInRepo(scanner, entry.baseline);
		return found.map(finding => ({ ...finding, path: join(entry.baseline.root, finding.path) }));
	};

	return {
		added: async () => {
			const own = await Promise.all(entries.values());
			const fromSubagents = [...(await handedOverEntries())].flatMap(([key, entry]) => (entries.has(key) ? [] : [entry]));
			return (await Promise.all([...own, ...fromSubagents].map(addedIn))).flat();
		},
	};
};
