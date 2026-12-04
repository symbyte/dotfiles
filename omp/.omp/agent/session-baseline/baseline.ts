import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// A session is held to what it adds, never to what it found. What counts as
// "already there" is the code as the session first found it, so findings on a
// branch that predate the session (a teammate's PR, work from before a rule)
// are left alone, while one the session writes, copies or rewrites is reported.

export type Source = { readonly name: string; readonly text: string };

export type Finding = {
	readonly kind: string;
	/** The finding with formatting differences removed, to recognize it after a reformat or a move. */
	readonly key: string;
	readonly line: number;
	readonly column: number;
	readonly excerpt: string;
};

/** What a rule looks for, and in which files. */
export type Scanner<F extends Finding> = {
	readonly isSource: (path: string) => boolean;
	/** Findings for each source, in input order. */
	readonly scan: (sources: readonly Source[]) => Promise<F[][]>;
	/** A movable finding that reappears in another file was moved, not added. */
	readonly movable: (finding: F) => boolean;
	readonly revises: (before: F, after: F) => boolean;
};

/** Where a finding is: a path relative to its repository root, or absolute for a file outside any repository. */
export type Located<F extends Finding> = F & { readonly path: string };

/** A repository as the session first found it: HEAD, plus findings in files that already differed from HEAD. */
export type RepoBaseline<F extends Finding> = {
	readonly root: string;
	readonly head: string | undefined;
	readonly dirty: readonly { readonly path: string; readonly findings: readonly F[] }[];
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

const isAncestor = async (root: string, ancestor: string, descendant: string): Promise<boolean> =>
	(await git(root, ["merge-base", "--is-ancestor", ancestor, descendant])) !== undefined;

type Incoming = { readonly from: string; readonly to: string };

const incomingSince = async (root: string, head: string): Promise<Incoming[]> => {
	const tips = new Set<string>();
	for (const ref of ["@{upstream}", "refs/remotes/origin/HEAD"]) {
		const remote = (await git(root, ["rev-parse", "--verify", "-q", ref]))?.trim();
		const tip = remote && (await git(root, ["merge-base", "HEAD", remote]))?.trim();
		if (tip && !(await isAncestor(root, tip, head))) tips.add(tip);
	}
	const incoming: Incoming[] = [];
	for (const to of tips) {
		const others = [...tips].filter(tip => tip !== to);
		if ((await Promise.all(others.map(tip => isAncestor(root, to, tip)))).includes(true)) continue;
		const from = (await git(root, ["merge-base", head, to]))?.trim();
		if (from) incoming.push({ from, to });
	}
	return incoming;
};

const readIfPresent = async (file: string): Promise<string | undefined> => (existsSync(file) ? readFile(file, "utf8") : undefined);

export const captureRepo = async <F extends Finding>(scanner: Scanner<F>, root: string): Promise<RepoBaseline<F>> => {
	const head = (await git(root, ["rev-parse", "--verify", "-q", "HEAD"]))?.trim() || undefined;
	const present = [];
	for (const path of (await changedSince(root, head)).keys()) {
		const text = scanner.isSource(path) ? await readIfPresent(join(root, path)) : undefined;
		if (text !== undefined) present.push({ name: path, text });
	}
	const findings = await scanner.scan(present);
	return { root, head, dirty: present.map((source, index) => ({ path: source.name, findings: findings[index] })) };
};

export const captureFile = async <F extends Finding>(scanner: Scanner<F>, file: string): Promise<readonly F[]> => {
	const text = await readIfPresent(file);
	return text === undefined ? [] : (await scanner.scan([{ name: file, text }]))[0];
};

/** Findings in `after` that `before` does not account for, each matched at most once. */
const unaccounted = <F extends Finding>(after: readonly Located<F>[], before: readonly Located<F>[], identity: (finding: Located<F>) => string): Located<F>[] => {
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

const inFile = (finding: Located<Finding>): string => `${finding.path}\0${finding.kind}\0${finding.key}`;

/** Findings the session added: movable ones are matched within their file first, then anywhere, so moving one is not adding it. */
const added = <F extends Finding>(scanner: Scanner<F>, after: readonly Located<F>[], before: readonly Located<F>[]): Located<F>[] => {
	const movable = (findings: readonly Located<F>[]) => findings.filter(finding => scanner.movable(finding));
	const fixed = (findings: readonly Located<F>[]) => findings.filter(finding => !scanner.movable(finding));
	const byKey = (finding: Located<F>): string => finding.key;
	const unmoved = unaccounted(movable(after), movable(before), inFile);
	const vacated = unaccounted(movable(before), movable(after), inFile);
	const unmatched = [...unaccounted(unmoved, vacated, byKey), ...unaccounted(fixed(after), fixed(before), inFile)];
	const lost = [...unaccounted(vacated, unmoved, byKey), ...unaccounted(fixed(before), fixed(after), inFile)];
	return unmatched.filter(finding => {
		const revised = lost.findIndex(old => old.path === finding.path && old.kind === finding.kind && scanner.revises(old, finding));
		if (revised === -1) return true;
		lost.splice(revised, 1);
		return false;
	});
};

const located = <F extends Finding>(path: string, findings: readonly F[]): Located<F>[] => findings.map(finding => ({ ...finding, path }));

export const addedInRepo = async <F extends Finding>(scanner: Scanner<F>, baseline: RepoBaseline<F>): Promise<Located<F>[]> => {
	const { root, head } = baseline;
	const incoming = head === undefined ? [] : await incomingSince(root, head);
	const ontoIndex = incoming.findIndex(stretch => stretch.from === head);
	const base = ontoIndex === -1 ? head : incoming[ontoIndex].to;
	const dirty = new Map(baseline.dirty.map(entry => [entry.path, entry.findings]));
	const changed = await changedSince(root, base);
	// A file edited before the session and restored since differs from neither HEAD nor itself; compare it anyway.
	for (const path of dirty.keys()) if (!changed.has(path)) changed.set(path, path);

	type Side = "before" | "after" | { readonly stretch: number; readonly end: "from" | "to" };
	const toScan: { readonly path: string; readonly side: Side; readonly text: string }[] = [];
	const show = async (commit: string, at: string, path: string, side: Side): Promise<void> => {
		const text = await git(root, ["show", `${commit}:${at}`]);
		if (text !== undefined) toScan.push({ path, side, text });
	};
	const before: Located<F>[] = [];
	for (const [path, basePath] of changed) {
		if (!scanner.isSource(path)) continue;
		const known = dirty.get(path) ?? (basePath === undefined ? undefined : dirty.get(basePath));
		if (known !== undefined) before.push(...located(path, known));
		else if (basePath !== undefined && base !== undefined) await show(base, basePath, path, "before");
		for (const [stretch, { from, to }] of incoming.entries()) {
			if (known === undefined && stretch === ontoIndex) continue;
			await show(from, basePath ?? path, path, { stretch, end: "from" });
			await show(to, path, path, { stretch, end: "to" });
		}
		const text = await readIfPresent(join(root, path));
		if (text !== undefined) toScan.push({ path, side: "after", text });
	}

	const findings = await scanner.scan(toScan.map(source => ({ name: source.path, text: source.text })));
	const after: Located<F>[] = [];
	const ends = new Map<string, { from: Located<F>[]; to: Located<F>[] }>();
	toScan.forEach(({ path, side }, index) => {
		const found = located(path, findings[index]);
		if (side === "before") before.push(...found);
		else if (side === "after") after.push(...found);
		else {
			const key = `${side.stretch}\0${path}`;
			const pair = ends.get(key) ?? { from: [], to: [] };
			pair[side.end].push(...found);
			ends.set(key, pair);
		}
	});
	for (const { from, to } of ends.values()) before.push(...added(scanner, to, from));
	return added(scanner, after, before);
};

export const addedInFile = async <F extends Finding>(scanner: Scanner<F>, file: string, before: readonly F[]): Promise<Located<F>[]> =>
	added(scanner, located(file, await captureFile(scanner, file)), located(file, before));
