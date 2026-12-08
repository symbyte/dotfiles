import { chmod, mkdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gitOutput, headFiles, isMissing, symlinkMode, type Contents, type GitObject, type TreeCapture, type WorkingTree } from "../session-baseline/working-tree.ts";
import { canBeScript, hasShebang, isCodeExtension } from "./gate.ts";

export const captureGateBaselines = async (captures: readonly TreeCapture[]): Promise<WorkingTree[]> => {
	const trees = [];
	for (const capture of captures) {
		if ("error" in capture) throw capture.error;
		const { tree } = capture;
		await Promise.all(tree.dirty.values().filter(path => isCodeExtension(path) || canBeScript(path)).map(path => tree.file(path)));
		trees.push(tree);
	}
	return trees;
};

const pathsChangedInHead = async (before: WorkingTree, after: WorkingTree): Promise<string[]> => {
	if (before.head === after.head) return [];
	const args = before.head !== undefined && after.head !== undefined
		? ["diff-tree", "--no-renames", "--name-only", "--no-commit-id", "-r", "-z", before.head, after.head]
		: ["ls-tree", "--name-only", "-r", "-z", (before.head ?? after.head)!];
	const paths = (await gitOutput(before.root, args)).toString().split("\0");
	paths.pop();
	return paths;
};

const isScript = (file: Contents | undefined): boolean =>
	file !== undefined && file.mode !== symlinkMode && (file.mode & 0o111) !== 0 && hasShebang(file.bytes);

const sameContents = (before: Contents | undefined, after: Contents | undefined): boolean => {
	if (before === after) return true;
	if (!before || !after) return false;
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

export const rollbackCode = async (trees: readonly WorkingTree[], captureAfter: (before: WorkingTree) => Promise<WorkingTree>): Promise<Rollback> => {
	const result: Rollback = { restored: [], failures: [] };
	for (const before of trees) {
		const { root } = before;
		let after: WorkingTree;
		let paths: readonly string[];
		let clean: ReadonlyMap<string, GitObject>;
		try {
			after = await captureAfter(before);
			const candidates = new Set([...before.dirty, ...after.dirty, ...await pathsChangedInHead(before, after)]);
			paths = [...candidates].filter(path => isCodeExtension(path) || canBeScript(path));
			clean = await headFiles(before, paths.filter(path => !before.dirty.has(path)));
		} catch (error) {
			result.failures.push({ path: root, error: String(error) });
			continue;
		}
		for (const path of paths) {
			const fullPath = join(root, path);
			try {
				const object = clean.get(path);
				const prior = before.dirty.has(path) ? (await before.file(path)) ?? undefined
					: object === undefined ? undefined
					: { mode: object.mode, bytes: await gitOutput(root, ["cat-file", ...(object.mode === symlinkMode
						? ["blob", object.oid] : ["--filters", `--path=${path}`, object.oid])]) };
				const now = (await after.file(path)) ?? undefined;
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
