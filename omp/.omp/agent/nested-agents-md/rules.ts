import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { repoRoot } from "../session-baseline/baseline.ts";
import { editedPaths } from "../session-baseline/tracker.ts";

const lead = "Before this edit, read the repository rules below. They are the AGENTS.md files for the directories you are about to edit, and they bind your change. Follow them, then retry the edit if it still fits them.";

type AgentKind = "main" | "sub";
type RulesFile = { path: string; realPath: string };

const targetDirectory = (toolName: string, target: string, cwd: string): string => {
	const path = target.startsWith("~/") ? join(homedir(), target.slice(2)) : target;
	const globAt = toolName === "ast_edit" ? path.search(/[*?[{]/) : -1;
	const absolute = resolve(cwd, globAt < 0 ? path : path.slice(0, path.lastIndexOf(sep, globAt) + 1));
	let directory = globAt >= 0 || (toolName === "ast_edit" && statSync(absolute, { throwIfNoEntry: false })?.isDirectory()) ? absolute : dirname(absolute);
	while (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) directory = dirname(directory);
	return realpathSync(directory);
};

const governingRules = (directory: string, root: string, agent: AgentKind, delivered: ReadonlySet<string>): RulesFile[] => {
	const directories: string[] = [];
	for (let current = directory; current !== root; current = dirname(current)) {
		if (current === dirname(current)) return [];
		directories.push(current);
	}
	if (agent !== "main" && !statSync(join(root, "CLAUDE.md"), { throwIfNoEntry: false })?.isFile()) directories.push(root);

	const files: RulesFile[] = [];
	for (const dir of directories.reverse()) {
		const path = join(dir, "AGENTS.md");
		if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
		const realPath = realpathSync(path);
		if (!delivered.has(realPath)) files.push({ path, realPath });
	}
	return files;
};

export const rulesRefusal = async (
	toolName: string,
	input: Parameters<typeof editedPaths>[1],
	cwd: string,
	agent: AgentKind,
	delivered: Set<string>,
	previewPaths?: readonly string[],
): Promise<string | undefined> => {
	const targets = previewPaths ?? editedPaths(toolName, input);
	const directories = new Set(targets.map(target => targetDirectory(toolName, target, cwd)));
	if (directories.size === 0) return undefined;

	const repositories = await Promise.all([...directories].map(async directory => ({ directory, root: await repoRoot(directory) })));
	const pending = new Map<string, string>();
	for (const { directory, root } of repositories) {
		if (root === undefined) continue;
		for (const { path, realPath } of governingRules(directory, root, agent, delivered)) {
			if (!pending.has(realPath)) pending.set(realPath, `=== ${relative(cwd, path)} ===\n${readFileSync(realPath, "utf8")}`);
		}
	}
	if (pending.size === 0) return undefined;
	for (const realPath of pending.keys()) delivered.add(realPath);
	return [lead, ...pending.values()].join("\n\n");
};
