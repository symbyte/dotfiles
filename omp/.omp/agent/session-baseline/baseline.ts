import { readFile } from "node:fs/promises";

export { repoRoot } from "./working-tree.ts";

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

export type Located<F extends Finding> = F & { readonly path: string };

export type FileBaseline<F extends Finding> = { readonly path: string; readonly findings: readonly F[] };

export type FileContents = { readonly path: string; readonly text: string | undefined };

export type Change = { readonly path: string; readonly before: string | undefined; readonly after: string };

const readContents = async (path: string): Promise<FileContents> => {
	try {
		return { path, text: await readFile(path, "utf8") };
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EISDIR")) return { path, text: undefined };
		throw error;
	}
};

export const scanFiles = async <F extends Finding>(scanner: Scanner<F>, files: readonly FileContents[]): Promise<FileBaseline<F>[]> => {
	const present: Source[] = [];
	for (const file of files) if (file.text !== undefined) present.push({ name: file.path, text: file.text });
	const findings = present.length === 0 ? [] : await scanner.scan(present);
	let index = 0;
	return files.map(file => ({ path: file.path, findings: file.text === undefined ? [] : findings[index++] }));
};

export const readFiles = (paths: readonly string[]): Promise<FileContents[]> => Promise.all(paths.map(readContents));

export const captureFiles = async <F extends Finding>(scanner: Scanner<F>, paths: readonly string[]): Promise<FileBaseline<F>[]> =>
	scanFiles(scanner, await readFiles(paths));

export const captureFile = async <F extends Finding>(scanner: Scanner<F>, file: string): Promise<readonly F[]> =>
	(await captureFiles(scanner, [file]))[0].findings;

/** Findings in `after` that `before` does not account for, each matched at most once. */
const unaccounted = <T>(after: readonly T[], before: readonly T[], identity: (finding: T) => string): T[] => {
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

export const introducedFindings = async <F extends Finding>(scanner: Scanner<F>, changes: readonly Change[]): Promise<FileBaseline<F>[]> => {
	const scanned = await scanFiles(scanner, changes.flatMap(({ path, before, after }) => [{ path, text: before }, { path, text: after }]));
	const byPath = new Map<string, F[]>();
	const kindAndKey = (finding: F): string => `${finding.kind}\0${finding.key}`;
	for (const [index, { path }] of changes.entries()) {
		const introduced = unaccounted(scanned[2 * index + 1].findings, scanned[2 * index].findings, kindAndKey);
		byPath.set(path, [...byPath.get(path) ?? [], ...introduced]);
	}
	return [...byPath].flatMap(([path, findings]) => findings.length === 0 ? [] : [{ path, findings }]);
};

export type ScanCache<F extends Finding> = Map<string, { readonly text: FileContents["text"]; readonly baseline: FileBaseline<F> }>;

export const addedInFiles = async <F extends Finding>(scanner: Scanner<F>, baseline: readonly FileBaseline<F>[], cache?: ScanCache<F>): Promise<Located<F>[]> => {
	const files = await readFiles(baseline.map(file => file.path));
	let current: FileBaseline<F>[];
	if (cache === undefined) {
		current = await scanFiles(scanner, files);
	} else {
		const stale = files.filter(({ path, text }) => !cache.has(path) || cache.get(path)?.text !== text);
		const scanned = await scanFiles(scanner, stale);
		for (const [index, { path, text }] of stale.entries()) cache.set(path, { text, baseline: scanned[index] });
		current = files.map(({ path }) => cache.get(path)!.baseline);
	}
	const allFindings = (snapshots: readonly FileBaseline<F>[]) => snapshots.flatMap(file => located(file.path, file.findings));
	return added(scanner, allFindings(current), allFindings(baseline));
};

export const addedInFile = async <F extends Finding>(scanner: Scanner<F>, file: string, before: readonly F[]): Promise<Located<F>[]> =>
	addedInFiles(scanner, [{ path: file, findings: before }]);
