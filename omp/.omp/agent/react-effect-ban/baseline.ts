import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Finding, lint, sourceFile } from "./lint.ts";

// A session may only remove effects, never add them. What counts as "already
// there" is the code as the session first found it, so effects on a branch
// that predate the session (a teammate's PR, work from before the ban) are left
// alone, while an effect the session writes, copies or rewrites is reported.

/** Where a finding is: a path relative to its repository root, or absolute for a file outside any repository. */
export type Located = Finding & { readonly path: string };

/** A repository as the session first found it: HEAD, plus findings in files that already differed from HEAD. */
export type RepoBaseline = {
	readonly root: string;
	readonly head: string | undefined;
	readonly dirty: readonly { readonly path: string; readonly findings: readonly Finding[] }[];
};

const git = async (root: string, args: readonly string[]): Promise<string | undefined> => {
	const run = Bun.spawn(["git", "-C", root, ...args], { stdout: "pipe", stderr: "ignore" });
	const [stdout, exitCode] = await Promise.all([new Response(run.stdout).text(), run.exited]);
	return exitCode === 0 ? stdout : undefined;
};

export const repoRoot = async (dir: string): Promise<string | undefined> =>
	(await git(dir, ["rev-parse", "--show-toplevel"]))?.trim();

/** Each path whose content differs from `head`, with the path its content had at `head` (undefined when new). */
const changedSince = async (root: string, head: string | undefined): Promise<Map<string, string | undefined>> => {
	const changed = new Map<string, string | undefined>();
	const fields = head === undefined ? [] : ((await git(root, ["diff", "--name-status", "-z", "-M", head])) ?? "").split("\0");
	for (let index = 0; index + 1 < fields.length; ) {
		const status = fields[index];
		if (status.startsWith("R")) {
			changed.set(fields[index + 2], fields[index + 1]);
			index += 3;
		} else {
			changed.set(fields[index + 1], status === "A" ? undefined : fields[index + 1]);
			index += 2;
		}
	}
	// Without a commit, every file is new, staged or not.
	const listing = head === undefined ? ["ls-files", "-z", "--cached", "--others", "--exclude-standard"] : ["ls-files", "-z", "--others", "--exclude-standard"];
	for (const path of ((await git(root, listing)) ?? "").split("\0")) if (path) changed.set(path, undefined);
	return changed;
};

const readIfPresent = async (file: string): Promise<string | undefined> => (existsSync(file) ? readFile(file, "utf8") : undefined);

export const captureRepo = async (root: string): Promise<RepoBaseline> => {
	const head = (await git(root, ["rev-parse", "--verify", "-q", "HEAD"]))?.trim() || undefined;
	const present = [];
	for (const path of (await changedSince(root, head)).keys()) {
		const text = sourceFile.test(path) ? await readIfPresent(join(root, path)) : undefined;
		if (text !== undefined) present.push({ name: path, text });
	}
	const findings = await lint(present);
	return { root, head, dirty: present.map((source, index) => ({ path: source.name, findings: findings[index] })) };
};

export const captureFile = async (file: string): Promise<readonly Finding[]> => {
	const text = await readIfPresent(file);
	return text === undefined ? [] : (await lint([{ name: file, text }]))[0];
};

/** Findings in `after` that `before` does not account for, each matched at most once. */
const unaccounted = (after: readonly Located[], before: readonly Located[], identity: (finding: Located) => string): Located[] => {
	const available = new Map<string, number>();
	for (const finding of before) available.set(identity(finding), (available.get(identity(finding)) ?? 0) + 1);
	return after.filter(finding => {
		const key = identity(finding);
		const count = available.get(key) ?? 0;
		if (count === 0) return true;
		available.set(key, count - 1);
		return false;
	});
};

const inFile = (finding: Located): string => `${finding.path}\0${finding.kind}\0${finding.key}`;

/** Findings the session added: effect code is matched within its file first, then anywhere, so moving an effect is not adding one. */
const added = (after: readonly Located[], before: readonly Located[]): Located[] => {
	const uses = (findings: readonly Located[]) => findings.filter(finding => finding.kind === "use");
	const others = (findings: readonly Located[]) => findings.filter(finding => finding.kind !== "use");
	const unmovedUses = unaccounted(uses(after), uses(before), inFile);
	const vacatedUses = unaccounted(uses(before), uses(after), inFile);
	return [...unaccounted(unmovedUses, vacatedUses, finding => finding.key), ...unaccounted(others(after), others(before), inFile)];
};

const located = (path: string, findings: readonly Finding[]): Located[] => findings.map(finding => ({ ...finding, path }));

export const repoViolations = async (baseline: RepoBaseline): Promise<Located[]> => {
	const { root, head } = baseline;
	const dirty = new Map(baseline.dirty.map(entry => [entry.path, entry.findings]));
	const changed = await changedSince(root, head);
	// A file edited before the session and restored since differs from neither HEAD nor itself; compare it anyway.
	for (const path of dirty.keys()) if (!changed.has(path)) changed.set(path, path);

	const before: Located[] = [];
	const toLint: { readonly path: string; readonly side: "before" | "after"; readonly text: string }[] = [];
	for (const [path, headPath] of changed) {
		if (!sourceFile.test(path)) continue;
		const known = dirty.get(path) ?? (headPath === undefined ? undefined : dirty.get(headPath));
		if (known !== undefined) before.push(...located(path, known));
		else if (headPath !== undefined && head !== undefined) {
			const text = await git(root, ["show", `${head}:${headPath}`]);
			if (text !== undefined) toLint.push({ path, side: "before", text });
		}
		const text = await readIfPresent(join(root, path));
		if (text !== undefined) toLint.push({ path, side: "after", text });
	}

	const findings = await lint(toLint.map(source => ({ name: source.path, text: source.text })));
	const after: Located[] = [];
	toLint.forEach((source, index) => (source.side === "before" ? before : after).push(...located(source.path, findings[index])));
	return added(after, before);
};

export const fileViolations = async (file: string, before: readonly Finding[]): Promise<Located[]> =>
	added(located(file, await captureFile(file)), located(file, before));
