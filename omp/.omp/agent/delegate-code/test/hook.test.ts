import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import delegateCode from "../../hooks/pre/delegate-code.ts";
import { captureTrees } from "../../session-baseline/working-tree.ts";

const inRepository = async (run: (cwd: string) => Promise<void>) => {
	const cwd = await mkdtemp(join(tmpdir(), "delegate-code-"));
	try {
		execute(cwd, ["git", "--no-pager", "init", "-q"]);
		await run(cwd);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
};

const execute = (cwd: string, command: string[]) => {
	const result = Bun.spawnSync(command, { cwd });
	expect(result.stderr.toString()).toBe("");
	expect(result.exitCode).toBe(0);
};

const inDirectoryWithUnreadableSibling = async (run: (cwd: string, repository: string) => Promise<void>) => {
	const cwd = await mkdtemp(join(tmpdir(), "delegate-code-"));
	const repository = join(cwd, "repository");
	const unreadable = join(cwd, "unreadable");
	try {
		await mkdir(repository);
		execute(repository, ["git", "--no-pager", "init", "-q"]);
		await mkdir(unreadable, { mode: 0o700 });
		try {
			await chmod(unreadable, 0o000);
			await expect(readdir(unreadable)).rejects.toMatchObject({ code: expect.stringMatching(/^(EACCES|EPERM)$/) });
			await run(cwd, repository);
		} finally {
			await chmod(unreadable, 0o700);
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
};

const commitFixture = (cwd: string) => execute(cwd, ["git", "--no-pager", "-c", "user.name=Gate Test", "-c", "user.email=gate@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture"]);

const toolSession = (cwd: string, kind: "main" | "sub") => {
	type Result = { block?: boolean; reason?: string; additionalContext?: string } | undefined;
	type Event = { toolName: string; toolCallId: string; input: { command?: string; async?: boolean; name?: string } };
	type Handler = (event: Event, ctx: { cwd: string; agent: { kind: typeof kind } }) => Result | Promise<Result>;
	const handlers = new Map<string, Handler>();
	const warnings: unknown[] = [];
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		logger: { warn: (...args: unknown[]) => warnings.push(args) },
	};
	delegateCode(pi as ExtensionAPI);
	const ctx = { cwd, agent: { kind } };
	return {
		call: (event: Event) => handlers.get("tool_call")?.(event, ctx),
		result: (event: Event) => handlers.get("tool_result")?.(event, ctx),
		warnings,
	};
};

const permissionTest = test.skipIf(process.getuid?.() === 0);

permissionTest("captureTrees finds a nested repository beside an unreadable folder", async () => inDirectoryWithUnreadableSibling(async (cwd, repository) => {
	expect(await captureTrees(cwd)).toEqual([{ tree: expect.objectContaining({ root: await realpath(repository) }) }]);
}));

permissionTest("a main-session Bash call can run outside Git beside an unreadable folder", async () => inDirectoryWithUnreadableSibling(async (cwd, repository) => {
	const session = toolSession(cwd, "main");
	const command = "printf 'export const a = 1;\\n' > repository/a.ts";
	const event = { toolName: "bash", toolCallId: "1", input: { command } };
	expect(await session.call(event)).toBeUndefined();
	execute(cwd, ["bash", "-c", command]);
	const result = await session.result(event);
	expect(await Bun.file(join(repository, "a.ts")).exists()).toBe(false);
	expect(result?.additionalContext).toContain("undone");
	expect(session.warnings).toEqual([]);
}));

test.each([
	["main-session Bash code write is undone", "main", "a.ts", false],
	["subagent Bash code write stays", "sub", "a.ts", true],
	["main-session Bash Markdown write stays", "main", "notes.md", true],
] as const)("%s", async (_description, kind, file, stays) => inRepository(async cwd => {
	const session = toolSession(cwd, kind);
	const text = "export const a = 1;\n";
	const command = `cat > ${file} <<'EOF'\n${text}EOF`;
	const event = { toolName: "bash", toolCallId: "1", input: { command } };
	expect(await session.call(event)).toBeUndefined();
	execute(cwd, ["bash", "-c", command]);
	const result = await session.result(event);
	if (stays) {
		expect(await readFile(join(cwd, file), "utf8")).toBe(text);
		expect(result).toBeUndefined();
	} else {
		expect(await Bun.file(join(cwd, file)).exists()).toBe(false);
		expect(result?.additionalContext).toContain("undone");
		expect(result?.additionalContext).toContain(file);
		expect(result?.additionalContext).toContain("implementer");
	}
	expect(session.warnings).toEqual([]);
}));

test.each(["eval", "lsp", "resolve"])("%s restores local changes instead of the committed file", async toolName => inRepository(async cwd => {
	const file = join(cwd, "dirty.vue");
	await writeFile(file, "<template>committed</template>\n");
	execute(cwd, ["git", "--no-pager", "add", "dirty.vue"]);
	commitFixture(cwd);
	const localChange = "<template>older local work</template>\n";
	await writeFile(file, localChange);
	const session = toolSession(cwd, "main");
	const event = { toolName, toolCallId: "1", input: {} };
	expect(await session.call(event)).toBeUndefined();
	await rm(file);
	const result = await session.result(event);
	expect(await readFile(file, "utf8")).toBe(localChange);
	expect(result?.additionalContext).toContain("dirty.vue");
	expect(session.warnings).toEqual([]);
}));

test("a Bash write cannot turn an executable script into an extensionless text file", async () => inRepository(async cwd => {
	const file = join(cwd, "run");
	const text = "#!/bin/sh\nexit 0\n";
	await writeFile(file, text);
	await chmod(file, 0o755);
	const session = toolSession(cwd, "main");
	const command = "printf 'different\n' > run; chmod -x run";
	const event = { toolName: "bash", toolCallId: "1", input: { command } };
	expect(await session.call(event)).toBeUndefined();
	execute(cwd, ["bash", "-c", command]);
	const result = await session.result(event);
	expect(await readFile(file, "utf8")).toBe(text);
	expect((await stat(file)).mode & 0o777).toBe(0o755);
	expect(result?.additionalContext).toContain("run");
	expect(session.warnings).toEqual([]);
}));

test.each([
	["a redirected write", "printf x > a.ts", true],
	["tee", "printf x | tee a.ts", true],
	["an in-place edit", "sed -i 's/x/y/' a.ts", true],
	["a copy", "cp template a.ts", true],
	["a move", "mv template a.ts", true],
	["a read", "cat a.ts", false],
	["a copy from code to notes", "cp a.ts notes.md", false],
	["a Markdown write", "printf x > notes.md", false],
] as const)("background Bash distinguishes %s", async (_description, command, refused) => inRepository(async cwd => {
	const session = toolSession(cwd, "main");
	const result = await session.call({ toolName: "bash", toolCallId: "1", input: { command, async: true } });
	if (refused) {
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("implementer");
	} else {
		expect(result).toBeUndefined();
	}
}));

test("an older extensionless note is restored after Bash replaces it with a script", async () => inRepository(async cwd => {
	const path = join(cwd, "run");
	await writeFile(path, "older local note\n", { mode: 0o644 });
	const session = toolSession(cwd, "main");
	const command = "printf '#!/bin/sh\\nexit 0\\n' > run; chmod +x run";
	const event = { toolName: "bash", toolCallId: "1", input: { command } };
	expect(await session.call(event)).toBeUndefined();
	execute(cwd, ["bash", "-c", command]);
	const result = await session.result(event);
	expect(await readFile(path, "utf8")).toBe("older local note\n");
	expect((await stat(path)).mode & 0o111).toBe(0);
	expect(result?.additionalContext).toContain("run");
}));

test("the working tree copy is restored even if a Bash write also stages the change", async () => inRepository(async cwd => {
	const path = join(cwd, "clean.ts");
	await writeFile(join(cwd, ".gitattributes"), "*.ts text eol=crlf\n");
	const previous = "export const a = 1;\r\n";
	await writeFile(path, previous);
	execute(cwd, ["git", "--no-pager", "add", "clean.ts"]);
	commitFixture(cwd);
	const session = toolSession(cwd, "main");
	const command = "printf 'export const a = 2;\\r\\n' > clean.ts; git add clean.ts";
	const event = { toolName: "bash", toolCallId: "1", input: { command } };
	expect(await session.call(event)).toBeUndefined();
	execute(cwd, ["bash", "-c", command]);
	const result = await session.result(event);
	expect(await readFile(path, "utf8")).toBe(previous);
	expect(result?.additionalContext).toContain("clean.ts");
}));

test("new ignore rules do not make the gate report a change to an existing code file", async () => inRepository(async cwd => {
	const file = join(cwd, "local.ts");
	const previous = "export const local = true;\n";
	await writeFile(file, previous);
	const session = toolSession(cwd, "main");
	const command = "printf 'local.ts\\n' > .gitignore";
	const event = { toolName: "bash", toolCallId: "1", input: { command } };
	expect(await session.call(event)).toBeUndefined();
	execute(cwd, ["bash", "-c", command]);
	expect(await session.result(event)).toBeUndefined();
	expect(await readFile(file, "utf8")).toBe(previous);
	expect(await readFile(join(cwd, ".gitignore"), "utf8")).toBe("local.ts\n");
}));
