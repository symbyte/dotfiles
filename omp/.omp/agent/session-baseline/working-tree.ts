import { existsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { FileContents } from "./baseline.ts";

const fileSizeLimit = 1024 * 1024;
const dirtyFileLimit = 2_000;
const warnedAboutSize = new Set<string>();

type Fingerprint = string | null | undefined;
export type WorkingTree = { readonly root: string; readonly head: string | undefined; readonly dirty: ReadonlyMap<string, Fingerprint> };
type IsSource = (path: string) => boolean;
type Warn = (message: string, data: { readonly root: string; readonly error?: string }) => void;

const git = async (root: string, args: readonly string[], input?: string) => {
	const run = Bun.spawn(["git", "--no-pager", "--no-optional-locks", "--literal-pathspecs", "-C", root, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		stdin: input === undefined ? "ignore" : Buffer.from(input),
	});
	const [stdout, stderr, code] = await Promise.all([new Response(run.stdout).arrayBuffer(), new Response(run.stderr).text(), run.exited]);
	return { stdout: Buffer.from(stdout), stderr, code };
};

const gitOutput = async (root: string, args: readonly string[], input?: string): Promise<Buffer> => {
	const { stdout, stderr, code } = await git(root, args, input);
	if (code !== 0) throw new Error(`git ${args[0]} exited ${code}: ${stderr.trim()}`);
	return stdout;
};

const gitPaths = async (root: string, args: readonly string[]): Promise<string[]> => {
	const paths = (await gitOutput(root, args)).toString().split("\0");
	paths.pop();
	return paths;
};

const inBatches = (paths: readonly string[]): string[][] => {
	const batches: string[][] = [];
	for (let index = 0; index < paths.length; index += 128) batches.push(paths.slice(index, index + 128));
	return batches;
};

const dirtyPaths = async (root: string): Promise<string[]> =>
	(await gitPaths(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"])).map(record => record.slice(3));

const snapshot = async (
	root: string,
	paths: readonly string[],
	isSource: IsSource,
	warn: Warn,
	storeBlobs: boolean,
): Promise<WorkingTree | undefined> => {
	if (paths.length > dirtyFileLimit) {
		if (!warnedAboutSize.has(root)) {
			warnedAboutSize.add(root);
			warn(`Skipping shell write attribution: more than ${dirtyFileLimit} dirty files`, { root });
		}
		return;
	}
	const ref = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
	if (ref.code !== 0 && ref.code !== 1) throw new Error(`git rev-parse exited ${ref.code}: ${ref.stderr.trim()}`);
	const head = ref.code === 0 ? ref.stdout.toString().trimEnd() : undefined;
	const dirty = new Map<string, Fingerprint>();
	const files = await Promise.all(paths.values().filter(path => isSource(join(root, path))).map(async path => {
		try {
			const stat = await lstat(join(root, path));
			if (stat.isFile() && stat.size <= fileSizeLimit) return path;
			dirty.set(path, null);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))) throw error;
			dirty.set(path, undefined);
		}
	}));
	for (const batch of inBatches(files.filter(path => path !== undefined))) {
		const args = ["hash-object", "--no-filters", ...(storeBlobs ? ["-w"] : []), "--", ...batch];
		const hashes = (await gitOutput(root, args)).toString().trimEnd().split("\n");
		batch.forEach((path, index) => dirty.set(path, hashes[index]));
	}
	return { root, head, dirty };
};

export const repoRoot = async (cwd: string): Promise<string | undefined> => {
	const result = await git(cwd, ["rev-parse", "--show-toplevel"]);
	if (result.code === 0) return result.stdout.toString().replace(/\n$/, "");
};

const repositoriesUnder = async (directory: string): Promise<string[]> => {
	if (existsSync(join(directory, ".git"))) return [directory];
	const entries = await readdir(directory, { withFileTypes: true });
	const children = [];
	for (const entry of entries) if (entry.isDirectory()) children.push(...await repositoriesUnder(join(directory, entry.name)));
	return children;
};

export const beforeShellCall = async (cwd: string, isSource: IsSource, warn: Warn): Promise<WorkingTree[]> => {
	const root = await repoRoot(cwd);
	const roots = root === undefined ? await repositoriesUnder(cwd) : [root];
	const visited = new Set<string>();
	const trees = [];
	for (const directory of roots) {
		if (visited.has(directory)) continue;
		visited.add(directory);
		try {
			const paths = await dirtyPaths(directory);
			const tree = await snapshot(directory, paths, isSource, warn, true);
			if (tree !== undefined) trees.push(tree);
			const gitlinks = await gitPaths(directory, ["ls-files", "--stage", "-z"]);
			const children = [
				...paths.filter(path => path.endsWith("/")),
				...gitlinks.flatMap(entry => entry.startsWith("160000 ") ? [entry.slice(entry.indexOf("\t") + 1)] : []),
			];
			for (const child of children) {
				const nested = join(directory, child);
				const fromCwd = relative(cwd, nested);
				if (fromCwd !== ".." && !fromCwd.startsWith(`..${sep}`) && !isAbsolute(fromCwd) && existsSync(join(nested, ".git"))) {
					roots.push(nested);
				}
			}
		} catch (error) {
			warn("Could not capture shell write baseline", { root: directory, error: String(error) });
		}
	}
	return trees;
};

const headFingerprints = async (tree: WorkingTree, paths: readonly string[]): Promise<Map<string, Fingerprint>> => {
	const result = new Map<string, Fingerprint>();
	if (tree.head === undefined) return result;
	for (const batch of inBatches(paths)) {
		for (const entry of await gitPaths(tree.root, ["ls-tree", "-r", "-l", "-z", tree.head, "--", ...batch])) {
			const tab = entry.indexOf("\t");
			const [mode, type, oid, size] = entry.slice(0, tab).split(/\s+/);
			result.set(entry.slice(tab + 1), type === "blob" && mode.startsWith("100") && Number(size) <= fileSizeLimit ? oid : null);
		}
	}
	return result;
};

const readBlobs = async (root: string, hashes: readonly string[]): Promise<Map<string, string>> => {
	const texts = new Map<string, string>();
	for (const batch of inBatches(hashes)) {
		const buffer = await gitOutput(root, ["cat-file", "--batch"], `${batch.join("\n")}\n`);
		let offset = 0;
		for (const hash of batch) {
			const newline = buffer.indexOf(10, offset);
			const [oid, type, size] = buffer.toString("utf8", offset, newline).split(" ");
			const length = Number(size);
			if (oid !== hash || type !== "blob" || !Number.isInteger(length) || length > fileSizeLimit) throw new Error(`Could not read baseline blob ${hash}`);
			offset = newline + 1;
			texts.set(hash, buffer.toString("utf8", offset, offset + length));
			offset += length + 1;
		}
	}
	return texts;
};

export const shellWrites = async (before: WorkingTree, isSource: IsSource, warn: Warn): Promise<FileContents[]> => {
	const { root } = before;
	if (!existsSync(join(root, ".git"))) return [];
	const after = await snapshot(root, await dirtyPaths(root), isSource, warn, false);
	if (after === undefined) return [];
	const headMoved = before.head !== after.head;
	const candidates = new Set(headMoved ? after.dirty.keys() : [...before.dirty.keys(), ...after.dirty.keys()]);
	const paths = [...candidates].filter(path => isSource(join(root, path)) &&
		!(before.dirty.has(path) && after.dirty.has(path) && before.dirty.get(path) === after.dirty.get(path)));
	const previousHead = await headFingerprints(before, headMoved
		? paths.filter(path => !before.dirty.has(path))
		: paths.filter(path => !before.dirty.has(path) || !after.dirty.has(path)));
	const currentHead = headMoved ? await headFingerprints(after, paths) : previousHead;
	const previous = (path: string) => before.dirty.has(path) ? before.dirty.get(path) : previousHead.get(path);
	const changed = paths.filter(path => {
		const old = previous(path);
		const now = after.dirty.has(path) ? after.dirty.get(path) : currentHead.get(path);
		return old !== null && now !== null && old !== now && (!headMoved || now !== currentHead.get(path));
	});
	const blobs = await readBlobs(root, [...new Set(changed.flatMap(path => previous(path) ?? []))]);
	return changed.map(path => ({ path: join(root, path), text: blobs.get(previous(path) ?? "") }));
};
