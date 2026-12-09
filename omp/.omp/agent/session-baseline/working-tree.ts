import { existsSync } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import type { BigIntStats, Dirent } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { Change, FileContents } from "./baseline.ts";

const fileSizeLimit = 1024 * 1024;
const dirtyFileLimit = 2_000;
const warnedAboutSize = new Set<string>();
export const symlinkMode = 0o120000;

type IsSource = (path: string) => boolean;
type Warn = (message: string, data: { readonly root: string; readonly error?: string }) => void;
export type Contents = { readonly mode: number; readonly bytes: Buffer };
export type GitObject = { readonly mode: number; readonly oid: string; readonly size: number };
export type WorkingTree = {
	readonly root: string;
	readonly head: string | undefined;
	readonly dirty: ReadonlySet<string>;
	readonly file: (path: string, maxSize?: number) => Promise<Contents | null | undefined>;
};
export type TreeCapture = { readonly tree: WorkingTree } | { readonly root: string; readonly error: unknown };

type Entry = { readonly stat: BigIntStats | undefined; contents?: Promise<Contents> };
const entries = new WeakMap<WorkingTree, ReadonlyMap<string, Promise<Entry>>>();

const git = async (root: string, args: readonly string[], input?: string) => {
	const run = Bun.spawn(["git", "--no-pager", "--no-optional-locks", "--literal-pathspecs", "-C", root, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		stdin: input === undefined ? "ignore" : Buffer.from(input),
	});
	const [stdout, stderr, code] = await Promise.all([new Response(run.stdout).arrayBuffer(), new Response(run.stderr).text(), run.exited]);
	return { stdout: Buffer.from(stdout), stderr, code };
};

export const gitOutput = async (root: string, args: readonly string[], input?: string): Promise<Buffer> => {
	const { stdout, stderr, code } = await git(root, args, input);
	if (code !== 0) throw new Error(`git ${args[0]} exited ${code} in ${root}: ${stderr.trim()}`);
	return stdout;
};

const nulRecords = (output: Buffer): string[] => {
	const records = output.toString().split("\0");
	records.pop();
	return records;
};

const inBatches = (paths: readonly string[]): string[][] => {
	const batches: string[][] = [];
	for (let index = 0; index < paths.length; index += 128) batches.push(paths.slice(index, index + 128));
	return batches;
};

const mayContainCredentials = (path: string): boolean => /^\.env/i.test(basename(path)) ||
	/(?:^|\/)\.config\/[^/]+\/credentials[^/]*$/i.test(path) || basename(path) === "credentials";

export const isMissing = (error: Error): boolean => "code" in error &&
	(error.code === "ENOENT" || error.code === "ENOTDIR");

const sameStat = (old: BigIntStats, now: BigIntStats): boolean => old.dev === now.dev && old.ino === now.ino &&
	old.mode === now.mode && old.size === now.size && old.mtimeNs === now.mtimeNs && old.ctimeNs === now.ctimeNs;

const readEntry = async (path: string, previous?: Promise<Entry>): Promise<Entry> => {
	try {
		const stat = await lstat(path, { bigint: true });
		const old = await previous;
		return old?.stat !== undefined && sameStat(old.stat, stat) ? old : { stat };
	} catch (error) {
		if (!(error instanceof Error) || !isMissing(error)) throw error;
		return { stat: undefined };
	}
};

export const captureTree = async (root: string, previous?: WorkingTree): Promise<{ tree: WorkingTree; nested: readonly string[] }> => {
	if (!existsSync(join(root, ".git"))) throw new Error(`Working tree no longer exists: ${root}`);
	const [output, links] = await Promise.all([
		gitOutput(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none", "--branch", "--no-ahead-behind"]),
		previous === undefined ? gitOutput(root, ["ls-files", "--stage", "-z"]) : undefined,
	]);
	const nested = new Set<string>();
	const dirty = new Set<string>();
	let head: string | undefined;
	for (const row of nulRecords(output)) {
		if (row.startsWith("# branch.oid ")) {
			const oid = row.slice(13);
			if (oid !== "(initial)") head = oid;
			continue;
		}
		const prefix = /^(?:\?|1(?: [^ ]+){7}|u(?: [^ ]+){9}) /.exec(row);
		if (!prefix) continue;
		const path = row.slice(prefix[0].length);
		if (path.endsWith("/")) nested.add(path.slice(0, -1));
		else dirty.add(path);
	}
	if (links !== undefined) {
		for (const row of nulRecords(links)) if (row.startsWith("160000 ")) nested.add(row.slice(row.indexOf("\t") + 1));
	}
	const captured = new Map<string, Promise<Entry>>();
	const prior = previous === undefined ? undefined : entries.get(previous);
	const tree: WorkingTree = {
		root, head, dirty,
		file: async (path, maxSize = Infinity) => {
			const absolute = join(root, path);
			if (mayContainCredentials(absolute)) return null;
			let pending = captured.get(path);
			if (pending === undefined) {
				pending = readEntry(absolute, prior?.get(path));
				captured.set(path, pending);
			}
			const entry = await pending;
			const { stat } = entry;
			if (!stat) return;
			if ((!stat.isFile() && !stat.isSymbolicLink()) || Number(stat.size) > maxSize) return null;
			const symbolic = stat.isSymbolicLink();
			entry.contents ??= (symbolic ? readlink(absolute, { encoding: "buffer" }) : readFile(absolute))
				.then(bytes => ({ mode: symbolic ? symlinkMode : Number(stat.mode), bytes }));
			return entry.contents;
		},
	};
	entries.set(tree, captured);
	return { tree, nested: [...nested] };
};

export const repoRoot = async (cwd: string): Promise<string | undefined> => {
	const result = await git(cwd, ["rev-parse", "--show-toplevel"]);
	if (result.code === 0) return result.stdout.toString().replace(/\n$/, "");
};

const repositoriesUnder = async (directory: string): Promise<string[]> => {
	const roots: string[] = [];
	const pending = [directory];
	for (const path of pending) {
		if (existsSync(join(path, ".git"))) {
			roots.push(path);
			continue;
		}
		let children: Dirent[];
		try {
			children = await readdir(path, { withFileTypes: true });
		} catch (error) {
			if (error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM")) continue;
			throw error;
		}
		for (const entry of children) {
			if (entry.isDirectory()) pending.push(join(path, entry.name));
		}
	}
	return roots;
};

export const captureTrees = async (cwd: string): Promise<TreeCapture[]> => {
	const [directory, root] = await Promise.all([realpath(cwd), repoRoot(cwd)]);
	const roots = new Set(root === undefined ? await repositoriesUnder(directory) : [root]);
	const trees: TreeCapture[] = [];
	for (const path of roots) {
		try {
			const { tree, nested } = await captureTree(path);
			trees.push({ tree });
			for (const child of nested) {
				const candidate = join(path, child);
				const fromCwd = relative(directory, candidate);
				if (fromCwd !== ".." && !fromCwd.startsWith(`..${sep}`) && !isAbsolute(fromCwd) &&
					existsSync(join(candidate, ".git")) && await realpath(candidate) === candidate) roots.add(candidate);
			}
		} catch (error) {
			trees.push({ root: path, error });
		}
	}
	return trees;
};

const canAttribute = (tree: WorkingTree, warn: Warn): boolean => {
	if (tree.dirty.size <= dirtyFileLimit) return true;
	if (!warnedAboutSize.has(tree.root)) {
		warnedAboutSize.add(tree.root);
		warn(`Skipping shell write attribution: more than ${dirtyFileLimit} dirty files`, { root: tree.root });
	}
	return false;
};

export const captureShellBaselines = async (trees: readonly TreeCapture[], isSource: IsSource, warn: Warn): Promise<WorkingTree[]> => {
	const result: WorkingTree[] = [];
	for (const capture of trees) {
		if ("error" in capture) {
			warn("Could not capture shell write baseline", { root: capture.root, error: String(capture.error) });
			continue;
		}
		const { tree } = capture;
		if (!canAttribute(tree, warn)) continue;
		try {
			await Promise.all(tree.dirty.values().filter(path => isSource(join(tree.root, path))).map(path => tree.file(path, fileSizeLimit)));
			result.push(tree);
		} catch (error) {
			warn("Could not capture shell write baseline", { root: tree.root, error: String(error) });
		}
	}
	return result;
};

export const beforeShellCall = async (cwd: string, isSource: IsSource, warn: Warn): Promise<WorkingTree[]> =>
	captureShellBaselines(await captureTrees(cwd), isSource, warn);

export const headFiles = async (tree: WorkingTree, paths: readonly string[]): Promise<Map<string, GitObject>> => {
	const result = new Map<string, GitObject>();
	if (tree.head === undefined) return result;
	const head = tree.head;
	for (const batch of inBatches(paths)) {
		for (const entry of nulRecords(await gitOutput(tree.root, ["ls-tree", "-r", "-l", "-z", head, "--", ...batch]))) {
			const tab = entry.indexOf("\t");
			const [mode, type, oid, size] = entry.slice(0, tab).split(/\s+/);
			if (type === "blob") result.set(entry.slice(tab + 1), { mode: Number.parseInt(mode, 8), oid, size: Number(size) });
		}
	}
	return result;
};

const readBlobs = async (root: string, hashes: readonly string[]): Promise<Map<string, Buffer>> => {
	const blobs = new Map<string, Buffer>();
	for (const batch of inBatches(hashes)) {
		const buffer = await gitOutput(root, ["cat-file", "--batch"], `${batch.join("\n")}\n`);
		let offset = 0;
		for (const hash of batch) {
			const newline = buffer.indexOf(10, offset);
			const [oid, type, size] = buffer.toString("utf8", offset, newline).split(" ");
			const length = Number(size);
			if (oid !== hash || type !== "blob" || !Number.isInteger(length)) throw new Error(`Could not read baseline blob ${hash}`);
			offset = newline + 1;
			if (length <= fileSizeLimit) blobs.set(hash, buffer.subarray(offset, offset + length));
			offset += length + 1;
		}
	}
	return blobs;
};

const identityEmail = async (root: string, variable: "GIT_AUTHOR_IDENT" | "GIT_COMMITTER_IDENT"): Promise<string> => {
	const email = /<([^>]*)>/.exec((await gitOutput(root, ["var", variable])).toString())?.[1];
	if (email === undefined) throw new Error(`git var ${variable} has no email in ${root}`);
	return email.toLowerCase();
};

const regularFile = (mode: string): boolean => mode === "100644" || mode === "100755";

export const changesByOthers = async (root: string, from: string | undefined, to: string, paths: readonly string[]): Promise<Change[]> => {
	const [author, committer] = await Promise.all([identityEmail(root, "GIT_AUTHOR_IDENT"), identityEmail(root, "GIT_COMMITTER_IDENT")]);
	const range = from === undefined ? [to] : [to, `^${from}`];
	const changes: { path: string; before: string | undefined; after: string }[] = [];
	for (const batch of inBatches(paths)) {
		const log = await gitOutput(root, ["log", "-z", "--no-merges", "--full-history", "--no-abbrev", "--raw", "--no-renames", "--format=%x01%ae%x00%ce", ...range, "--", ...batch]);
		for (const commit of log.toString().split("\x01").slice(1)) {
			const [authorEmail, committerEmail, ...diff] = commit.split("\0");
			if (authorEmail.toLowerCase() === author && committerEmail.toLowerCase() === committer) continue;
			for (let index = 0; index + 1 < diff.length; index += 2) {
				const [oldMode, newMode, oldOid, newOid] = diff[index].trim().slice(1).split(" ");
				if (regularFile(newMode)) changes.push({ path: diff[index + 1], before: regularFile(oldMode) ? oldOid : undefined, after: newOid });
			}
		}
	}
	const blobs = await readBlobs(root, [...new Set(changes.flatMap(({ before, after }) => before === undefined ? [after] : [before, after]))]);
	return changes.flatMap(({ path, before, after }): Change[] => {
		const [old, now] = [before === undefined ? undefined : blobs.get(before), blobs.get(after)];
		if (now === undefined || (before !== undefined && old === undefined)) return [];
		return [{ path: join(root, path), before: old?.toString(), after: now.toString() }];
	});
};

export const shellWrites = async (before: WorkingTree, isSource: IsSource, warn: Warn, captureAfter?: (before: WorkingTree) => Promise<WorkingTree>): Promise<FileContents[]> => {
	const { root } = before;
	if (!existsSync(join(root, ".git"))) return [];
	const after = captureAfter === undefined ? (await captureTree(root, before)).tree : await captureAfter(before);
	if (!canAttribute(after, warn)) return [];
	const headMoved = before.head !== after.head;
	const candidates = headMoved ? after.dirty : new Set([...before.dirty, ...after.dirty]);
	const paths = [...candidates].filter(path => !mayContainCredentials(join(root, path)) && isSource(join(root, path)));
	if (paths.length === 0) return [];
	const previousHead = await headFiles(before, paths.filter(path => !before.dirty.has(path) || (!headMoved && !after.dirty.has(path))));
	const currentHead = headMoved ? await headFiles(after, paths) : previousHead;
	const hashes = new Set<string>();
	for (const file of [...previousHead.values(), ...currentHead.values()]) {
		if (file.mode !== symlinkMode && file.size <= fileSizeLimit) hashes.add(file.oid);
	}
	const blobs = await readBlobs(root, [...hashes]);
	const headBytes = (object: GitObject | undefined) => object === undefined ? undefined : blobs.get(object.oid) ?? null;
	const dirtyBytes = async (tree: WorkingTree, path: string) => {
		const contents = await tree.file(path, fileSizeLimit);
		return contents === undefined ? undefined : contents === null || contents.mode === symlinkMode ? null : contents.bytes;
	};
	const sameBytes = (old: Buffer | undefined, now: Buffer | undefined): boolean =>
		old === now || (old !== undefined && now !== undefined && old.equals(now));
	const changed = await Promise.all(paths.map(async path => {
		const old = before.dirty.has(path) ? await dirtyBytes(before, path) : headBytes(previousHead.get(path));
		const now = after.dirty.has(path) ? await dirtyBytes(after, path) : headBytes(currentHead.get(path));
		const committed = headBytes(currentHead.get(path));
		if (old === null || now === null || sameBytes(old, now) || (headMoved && committed !== null && sameBytes(now, committed))) return;
		return { path: join(root, path), text: old?.toString() };
	}));
	return changed.filter(file => file !== undefined);
};
