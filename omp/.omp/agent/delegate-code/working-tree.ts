import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { repoRoot } from "../session-baseline/working-tree.ts";
import { canBeScript, hasShebang, isCodeExtension } from "./gate.ts";

type Contents = { readonly mode: number; readonly bytes: Buffer };
type Fingerprint = { readonly mode: number; readonly object: string } | Contents;
export type WorkingTree = { readonly root: string; readonly files: ReadonlyMap<string, Fingerprint> };
type Snapshot = WorkingTree & { readonly nested: string[] };

const symlinkMode = 0o120000;
const workingTreeContains = (directory: string, path: string) => {
	const rel = relative(directory, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`);
};

const git = async (root: string, args: readonly string[]): Promise<Buffer> => {
	const run = Bun.spawn(["git", "--no-pager", "--no-optional-locks", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
	const [output, error, exit] = await Promise.all([new Response(run.stdout).arrayBuffer(), new Response(run.stderr).text(), run.exited]);
	if (exit !== 0) throw new Error(`git ${args[0]} failed in ${root}: ${error.trim()}`);
	return Buffer.from(output);
};

const isMissing = (error: Error): boolean => "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

const readContents = async (path: string): Promise<Contents | undefined> => {
	try {
		const stat = await lstat(path);
		if (stat.isSymbolicLink()) return { mode: symlinkMode, bytes: await readlink(path, { encoding: "buffer" }) };
		if (stat.isFile()) return { mode: stat.mode, bytes: await readFile(path) };
	} catch (error) {
		if (!(error instanceof Error) || !isMissing(error)) throw error;
	}
};

const snapshot = async (root: string): Promise<Snapshot> => {
	const [index, status] = await Promise.all([
		git(root, ["ls-files", "--stage", "-z"]),
		git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"]),
	]);
	const files = new Map<string, Fingerprint>();
	const nested: string[] = [];
	for (const row of index.toString().split("\0")) {
		if (!row) continue;
		const tab = row.indexOf("\t");
		const [mode, object, stage] = row.slice(0, tab).split(" ");
		if (stage !== "0") continue;
		const path = row.slice(tab + 1);
		if (mode === "160000") nested.push(path);
		else if (isCodeExtension(path) || canBeScript(path)) files.set(path, { mode: Number.parseInt(mode, 8), object });
	}
	for (const row of status.toString().split("\0")) {
		if (!row) continue;
		const path = row.slice(3);
		if (path.endsWith("/")) {
			nested.push(path.slice(0, -1));
			continue;
		}
		if (!isCodeExtension(path) && !canBeScript(path)) continue;
		const contents = await readContents(join(root, path));
		if (contents) files.set(path, contents);
		else files.delete(path);
	}
	return { root, files, nested };
};

const containsGit = async (path: string) => {
	try {
		await lstat(join(path, ".git"));
		return true;
	} catch (error) {
		if (!(error instanceof Error) || !isMissing(error)) throw error;
		return false;
	}
};

const repositoriesUnder = async (directory: string): Promise<string[]> => {
	const roots: string[] = [];
	const pending = [directory];
	for (const path of pending) {
		if (await containsGit(path)) {
			roots.push(path);
			continue;
		}
		for (const entry of await readdir(path, { withFileTypes: true })) {
			if (entry.isDirectory()) pending.push(join(path, entry.name));
		}
	}
	return roots;
};

export const captureWorkingTrees = async (cwd: string): Promise<WorkingTree[]> => {
	const root = await repoRoot(cwd);
	const directory = await realpath(cwd);
	const roots = new Set(root === undefined ? await repositoriesUnder(directory) : [root]);
	const trees: WorkingTree[] = [];
	for (const path of roots) {
		const tree = await snapshot(path);
		trees.push(tree);
		for (const child of tree.nested) {
			const nested = join(path, child);
			if (workingTreeContains(directory, nested) && await containsGit(nested) && await realpath(nested) === nested) roots.add(nested);
		}
	}
	return trees;
};

const contentsOf = async (root: string, path: string, file: Fingerprint | undefined): Promise<Contents | undefined> => {
	if (!file || "bytes" in file) return file;
	const args = file.mode === symlinkMode ? ["blob", file.object] : ["--filters", `--path=${path}`, file.object];
	return { mode: file.mode, bytes: await git(root, ["cat-file", ...args]) };
};

const isScript = (file: Contents | undefined): boolean =>
	file !== undefined && file.mode !== symlinkMode && (file.mode & 0o111) !== 0 && hasShebang(file.bytes);

const sameContents = (before: Contents | undefined, after: Contents | undefined): boolean => {
	if (!before || !after) return before === after;
	return (before.mode & 0o170111) === (after.mode & 0o170111) && before.bytes.equals(after.bytes);
};

const ensureLocalParent = async (directory: string): Promise<void> => {
	let actual: string;
	try {
		actual = await realpath(directory);
	} catch (error) {
		if (!(error instanceof Error) || !isMissing(error)) throw error;
		await ensureLocalParent(dirname(directory));
		await mkdir(directory);
		return;
	}
	if (actual !== directory) throw new Error(`Cannot restore through a symbolic link: ${directory}`);
};

const restore = async (path: string, previous: Contents | undefined): Promise<void> => {
	const parent = dirname(path);
	if (!previous) {
		if (await realpath(parent) !== parent) throw new Error(`Cannot remove through a symbolic link: ${path}`);
		await unlink(path);
		return;
	}
	await ensureLocalParent(parent);
	const temporary = join(parent, `.delegate-code-${crypto.randomUUID()}`);
	try {
		if (previous.mode === symlinkMode) await symlink(previous.bytes.toString(), temporary);
		else {
			await writeFile(temporary, previous.bytes, { flag: "wx", mode: previous.mode & 0o777 });
			await chmod(temporary, previous.mode & 0o777);
		}
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
};

type Rollback = { restored: string[]; failures: { path: string; error: string }[] };

export const rollbackCode = async (trees: readonly WorkingTree[]): Promise<Rollback> => {
	const result: Rollback = { restored: [], failures: [] };
	for (const { root, files: before } of trees) {
		let after: ReadonlyMap<string, Fingerprint>;
		try {
			after = (await snapshot(root)).files;
		} catch (error) {
			result.failures.push({ path: root, error: String(error) });
			continue;
		}
		const paths = new Set(before.keys());
		for (const path of after.keys()) paths.add(path);
		for (const path of paths) {
			const old = before.get(path);
			const current = after.get(path);
			if (old && current && "object" in old && "object" in current && old.object === current.object && old.mode === current.mode) continue;
			const fullPath = join(root, path);
			try {
				const prior = await contentsOf(root, path, old);
				const now = current ? await contentsOf(root, path, current) : await readContents(fullPath);
				if (!isCodeExtension(path) && !isScript(prior) && !isScript(now)) continue;
				if (sameContents(prior, now)) continue;
				await restore(fullPath, prior);
				result.restored.push(fullPath);
			} catch (error) {
				result.failures.push({ path: fullPath, error: String(error) });
			}
		}
	}
	return result;
};
