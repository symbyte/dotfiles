import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { addedInFile, addedInRepo, captureFile, captureRepo, type Finding, type Located, type RepoBaseline, repoRoot, type Scanner } from "./baseline.ts";

// Each repository the session works in is recorded as first found, and so is
// each file outside a repository, before the session first changes it; the
// records are kept in the session so a resumed session compares against the
// same starting point.

type Entry<F extends Finding> =
	| { readonly kind: "repo"; readonly baseline: RepoBaseline<F> }
	| { readonly kind: "file"; readonly path: string; readonly findings: readonly F[] };

const internalUrl = /^[a-z][a-z0-9+.-]*:\/\//i;

const editedPaths = (input: Record<string, unknown>): string[] => {
	const paths = Array.isArray(input.paths) ? input.paths : [input.path];
	return paths.filter((path): path is string => typeof path === "string" && !internalUrl.test(path));
};

const toAbsolute = (path: string, cwd: string): string => {
	const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
	return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
};

const existingAncestor = (path: string): string => (existsSync(path) ? path : existingAncestor(dirname(path)));

export type SessionFindings<F extends Finding> = {
	/** Findings the session added, wherever it worked, each with an absolute path. */
	readonly added: () => Promise<Located<F>[]>;
};

/** Records baselines for `scanner` as the session goes; `entryType` names its records in the session. */
export const trackSession = <F extends Finding>(pi: ExtensionAPI, scanner: Scanner<F>, entryType: string): SessionFindings<F> => {
	let repos = new Map<string, Promise<RepoBaseline<F>>>();
	let files = new Map<string, Promise<readonly F[]>>();

	const track = async (path: string): Promise<void> => {
		const nearest = existingAncestor(path);
		const root = await repoRoot(statSync(nearest).isDirectory() ? nearest : dirname(nearest));
		if (root !== undefined) {
			if (repos.has(root)) return;
			const baseline = captureRepo(scanner, root);
			repos.set(root, baseline);
			pi.appendEntry(entryType, { kind: "repo", baseline: await baseline } satisfies Entry<F>);
			return;
		}
		if (!scanner.isSource(path) || files.has(path)) return;
		const findings = captureFile(scanner, path);
		files.set(path, findings);
		pi.appendEntry(entryType, { kind: "file", path, findings: await findings } satisfies Entry<F>);
	};

	const restore = async (cwd: string, branch: readonly { readonly type: string; readonly customType?: string; readonly data?: unknown }[]): Promise<void> => {
		repos = new Map();
		files = new Map();
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== entryType) continue;
			// SAFETY: entries of this custom type are written only by `track` above, as `Entry` values.
			const data = entry.data as Entry<F>;
			if (data.kind === "repo") repos.set(data.baseline.root, Promise.resolve(data.baseline));
			else files.set(data.path, Promise.resolve(data.findings));
		}
		await track(cwd);
	};

	pi.on("session_start", (_event, ctx) => restore(ctx.cwd, ctx.sessionManager.getBranch()));
	pi.on("session_switch", (_event, ctx) => restore(ctx.cwd, ctx.sessionManager.getBranch()));
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		await Promise.all(editedPaths(event.input).map(path => track(toAbsolute(path, ctx.cwd))));
	});

	return {
		added: async () => {
			const inRepos = await Promise.all(
				[...repos.values()].map(async pending => {
					const baseline = await pending;
					const found = await addedInRepo(scanner, baseline);
					return found.map(finding => ({ ...finding, path: join(baseline.root, finding.path) }));
				}),
			);
			const inFiles = await Promise.all([...files].map(async ([path, before]) => addedInFile(scanner, path, await before)));
			return [...inRepos, ...inFiles].flat();
		},
	};
};
