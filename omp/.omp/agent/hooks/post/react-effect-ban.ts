import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	captureFile,
	captureRepo,
	fileViolations,
	type Located,
	type RepoBaseline,
	repoRoot,
	repoViolations,
} from "../../react-effect-ban/baseline.ts";
import { type Finding, sourceFile } from "../../react-effect-ban/lint.ts";

// Enforces the React effect ban in ~/.omp/agent/AGENTS.md. Each repository the
// session works in is recorded as first found; after every edit or write the
// agent hears about effect code it added, and the session cannot finish while
// any remains, whichever tool wrote it.

const entryType = "symbyte.react-effect-ban.baseline";

type Entry =
	| { readonly kind: "repo"; readonly baseline: RepoBaseline }
	| { readonly kind: "file"; readonly path: string; readonly findings: readonly Finding[] };

const alternatives =
	"Replace each with an alternative: an existing hook that already does the job, a value computed during render, an event handler, a `key` to reset state, `useSyncExternalStore`, the project's data layer, or a ref callback that returns its cleanup. Import React hooks by name; never hold the React module as a value. Do not ask the user about it. Only if every alternative fails: remove the effect anyway, leave that piece unbuilt, and in your final reply say what it needs and why each alternative fails.";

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

export default function reactEffectBan(pi: ExtensionAPI): void {
	let repos = new Map<string, Promise<RepoBaseline>>();
	let files = new Map<string, Promise<readonly Finding[]>>();

	const remember = (entry: Entry): void => {
		if (entry.kind === "repo") repos.set(entry.baseline.root, Promise.resolve(entry.baseline));
		else files.set(entry.path, Promise.resolve(entry.findings));
	};

	/** Records the repository holding `path`, or the file itself outside one, before the session first changes it. */
	const track = async (path: string): Promise<void> => {
		const nearest = existingAncestor(path);
		const root = await repoRoot(statSync(nearest).isDirectory() ? nearest : dirname(nearest));
		if (root !== undefined) {
			if (repos.has(root)) return;
			const baseline = captureRepo(root);
			repos.set(root, baseline);
			pi.appendEntry(entryType, { kind: "repo", baseline: await baseline } satisfies Entry);
			return;
		}
		if (!sourceFile.test(path) || files.has(path)) return;
		const findings = captureFile(path);
		files.set(path, findings);
		pi.appendEntry(entryType, { kind: "file", path, findings: await findings } satisfies Entry);
	};

	const violations = async (cwd: string): Promise<string[]> => {
		const inRepos = await Promise.all(
			[...repos.values()].map(async pending => {
				const baseline = await pending;
				const found = await repoViolations(baseline);
				return found.map(finding => ({ ...finding, path: join(baseline.root, finding.path) }));
			}),
		);
		const inFiles = await Promise.all([...files].map(async ([path, before]) => fileViolations(path, await before)));
		return [...inRepos, ...inFiles].flat().map((finding: Located) => {
			const where = `${relative(cwd, finding.path)}:${finding.line}:${finding.column}`;
			return finding.kind === "unparsable" ? `${where}  does not parse, so it cannot be checked for effects; fix the syntax` : `${where}  ${finding.excerpt}`;
		});
	};

	const restore = async (cwd: string, branch: readonly { readonly type: string; readonly customType?: string; readonly data?: unknown }[]): Promise<void> => {
		repos = new Map();
		files = new Map();
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== entryType) continue;
			// SAFETY: entries of this custom type are written only by `track` above, as `Entry` values.
			remember(entry.data as Entry);
		}
		await track(cwd);
	};

	pi.on("session_start", (_event, ctx) => restore(ctx.cwd, ctx.sessionManager.getBranch()));
	pi.on("session_switch", (_event, ctx) => restore(ctx.cwd, ctx.sessionManager.getBranch()));

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		await Promise.all(editedPaths(event.input).map(path => track(toAbsolute(path, ctx.cwd))));
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
		const found = await violations(ctx.cwd);
		if (found.length === 0) return;
		return { additionalContext: `React effects are banned (~/.omp/agent/AGENTS.md), and this session added effect code:\n${found.join("\n")}\n${alternatives}` };
	});

	pi.on("session_stop", async (_event, ctx) => {
		const found = await violations(ctx.cwd);
		if (found.length === 0) return;
		return {
			decision: "block",
			reason: `You cannot finish while this session's code contains React effects it added (~/.omp/agent/AGENTS.md):\n${found.join("\n")}\n${alternatives}`,
		};
	});
}
