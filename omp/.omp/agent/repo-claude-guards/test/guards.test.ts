import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRepoClaudeGuards } from "../guards.ts";

type Group = { matcher: string; hooks: { type: string; command: string }[] };
const repositories: string[] = [];
const deny = (reason: string) => JSON.stringify({
	hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: reason },
});
const refuse = (reason: string) => `printf '%s\\n' '${deny(reason)}'`;
const guard = (matcher: string, ...names: string[]): Group => ({
	matcher,
	hooks: names.map(name => ({ type: "command", command: `bash "$CLAUDE_PROJECT_DIR/.claude/${name}.sh"` })),
});
const readPayload = `IFS= read -rd '' payload || true`;

const repo = async (remote = "git@github.com:codenta-ai/example.git") => {
	const root = await mkdtemp(join(tmpdir(), "repo claude guards-"));
	repositories.push(root);
	for (const args of [["init", "-q"], ["remote", "add", "origin", remote]]) {
		const result = Bun.spawnSync(["git", "--no-pager", "-C", root, ...args]);
		if (!result.success) throw new Error(result.stderr.toString());
	}
	await mkdir(join(root, ".claude"));
	return {
		root,
		path: (name: string) => join(root, name),
		settings: (...hooks: Group[]) => writeFile(join(root, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: hooks } })),
		script: (name: string, body: string) => writeFile(join(root, ".claude", `${name}.sh`), body),
	};
};

afterEach(async () => {
	await Promise.all(repositories.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const session = (timeoutMs = 10_000) => {
	const warnings: string[] = [];
	return { ...createRepoClaudeGuards({ warn: message => warnings.push(message), timeoutMs }), warnings };
};

test("Write is denied before touching a file even when its parent doesn't exist", async () => {
	const r = await repo();
	await r.settings(guard("^Write$", "inspect-write"));
	await r.script("inspect-write", `
		[ "$PWD" = "$CLAUDE_PROJECT_DIR" ] || exit 1
		${readPayload}
		[[ "$payload" == *'"tool_name":"Write"'* ]] || exit 1
		[[ "$payload" == *'"file_path":"'"$PWD"'/new/file.ts"'* ]] || exit 1
		[[ "$payload" == *'"content":"forbidden"'* ]] || exit 1
		${refuse("no forbidden write")}
	`);
	const result = await session().beforeToolCall("write", "write", { path: "new/file.ts", content: "forbidden" }, r.root);
	expect(result).toEqual({ block: true, reason: "Repository guard inspect-write.sh refused this: no forbidden write" });
	expect(await Bun.file(r.path("new/file.ts")).exists()).toBe(false);
});

test("Bash is denied with stderr from exit 2, using the cwd's git root", async () => {
	const r = await repo("https://github.com/codenta-ai/example.git");
	await mkdir(r.path("subdir"));
	await r.settings(guard("Bash", "inspect-command"));
	await r.script("inspect-command", `
		[ "$PWD" = "$CLAUDE_PROJECT_DIR" ] || exit 1
		${readPayload}
		[[ "$payload" == *'"tool_name":"Bash"'*'"command":"touch forbidden"'* ]] || exit 1
		printf '%s\\n' 'no forbidden command' >&2
		exit 2
	`);
	const result = await session().beforeToolCall("bash", "bash", { command: "touch forbidden" }, r.path("subdir"));
	expect(result).toEqual({ block: true, reason: "Repository guard inspect-command.sh refused this: no forbidden command" });
});

test("an edit is undone and reported after checking against the original disk content", async () => {
	const r = await repo();
	await r.settings(guard("Edit|Write|MultiEdit", "check-diff"));
	await r.script("check-diff", `
		[ "$(<sample.ts)" = 'before' ] || exit 1
		${readPayload}
		[[ "$payload" == *'"tool_name":"Write"'*'"content":"after"'* ]] || exit 1
		${refuse("no forbidden change")}
	`);
	const guards = session();
	const path = r.path("sample.ts");
	await writeFile(path, "before");
	await guards.beforeToolCall("edit", "edit", { input: "*** Begin Patch\n[sample.ts#ABCD]\nPUT 1.=1:\n+after\n*** End Patch" }, r.root);
	await writeFile(path, "after");
	const result = await guards.afterToolResult("edit");
	expect(await readFile(path, "utf8")).toBe("before");
	expect(result?.additionalContext).toContain("undone");
	expect(result?.additionalContext).toContain("sample.ts");
	expect(result?.additionalContext).toContain("Repository guard check-diff.sh refused this: no forbidden change");
});

test.each(["resolve", "bash"])("an allowed AST edit keeps its new text after %s applies it", async tool => {
	const r = await repo();
	await r.settings(guard("^Edit$", "allow"));
	await r.script("allow", `printf '%s\\n' checked > checked; exit 0`);
	const guards = session();
	const path = r.path("sample.ts");
	const preview = { applied: false, totalReplacements: 1, files: ["sample.ts"] };
	const applied = { action: "apply", sourceToolName: "ast_edit", sourceResultDetails: preview };
	await writeFile(path, "before");
	await guards.afterToolResult("ast", "ast_edit", preview, r.root);
	await guards.beforeToolCall("apply", tool, { command: "resolve 'apply AST changes'" }, r.root);
	await writeFile(path, "after");
	const details = tool === "resolve" ? applied : { toolCommands: [{ tool: "resolve", mode: "execute", inner: applied }] };
	expect(await guards.afterToolResult("apply", tool, details, r.root)).toBeUndefined();
	expect(await readFile(path, "utf8")).toBe("after");
	expect(await readFile(r.path("checked"), "utf8")).toBe("checked\n");
});

test("a denied AST apply restores the text from immediately before resolve", async () => {
	const r = await repo();
	await r.settings(guard("^Edit$", "deny-ast"));
	await r.script("deny-ast", `[ "$( <sample.ts )" = 'before apply' ] || exit 1; ${refuse("no AST rewrite")}`);
	const guards = session();
	const path = r.path("sample.ts");
	await writeFile(path, "before preview");
	await guards.afterToolResult("ast", "ast_edit", { applied: false, totalReplacements: 1, files: ["sample.ts"] }, r.root);
	await writeFile(path, "before apply");
	await guards.beforeToolCall("apply", "resolve", {}, r.root);
	await writeFile(path, "after apply");
	const result = await guards.afterToolResult("apply", "resolve", {
		action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { files: ["sample.ts"] },
	}, r.root);
	expect(result?.additionalContext).toContain("no AST rewrite");
	expect(await readFile(path, "utf8")).toBe("before apply");
});

test("a stale AST apply restores an unpreviewed file's pre-apply untracked text", async () => {
	const r = await repo();
	await r.settings(guard("^Edit$", "deny-extra"));
	await r.script("deny-extra", `
		${readPayload}
		[[ "$payload" == *'/extra.ts"'* ]] || exit 0
		[ "$(<extra.ts)" = 'user work before apply' ] || exit 1
		${refuse("no unexpected rewrite")}
	`);
	const guards = session();
	await writeFile(r.path("sample.ts"), "before");
	await guards.afterToolResult("ast", "ast_edit", { applied: false, files: ["sample.ts"] }, r.root);
	await writeFile(r.path("extra.ts"), "user work before apply");
	await guards.beforeToolCall("apply", "resolve", {}, r.root);
	await writeFile(r.path("sample.ts"), "after");
	await writeFile(r.path("extra.ts"), "unexpected rewrite");
	const result = await guards.afterToolResult("apply", "resolve", {
		action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { files: ["sample.ts", "extra.ts"] },
	}, r.root);
	expect(result?.additionalContext).toContain("no unexpected rewrite");
	expect(await readFile(r.path("extra.ts"), "utf8")).toBe("user work before apply");
	expect(await readFile(r.path("sample.ts"), "utf8")).toBe("after");
});

test("a stale AST deny leaves an unpreviewed file alone when its prior text is unknown", async () => {
	const r = await repo();
	await r.settings(guard("^Edit$", "deny-extra"));
	await r.script("deny-extra", `
		${readPayload}
		[[ "$payload" == *'/extra.ts"'* ]] || exit 0
		${refuse("no unexpected rewrite")}
	`);
	const guards = session();
	await writeFile(r.path("sample.ts"), "before");
	await writeFile(r.path(".gitignore"), "extra.ts\n");
	await writeFile(r.path("extra.ts"), "unobserved text");
	await guards.afterToolResult("ast", "ast_edit", { applied: false, files: ["sample.ts"] }, r.root);
	await guards.beforeToolCall("apply", "resolve", {}, r.root);
	await rm(r.path(".gitignore"));
	await writeFile(r.path("extra.ts"), "unexpected rewrite");
	const result = await guards.afterToolResult("apply", "resolve", {
		action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { files: ["extra.ts"] },
	}, r.root);
	expect(result?.additionalContext).toContain("not undone because its previous content is unknown");
	expect(result?.additionalContext).toContain("no unexpected rewrite");
	expect(await readFile(r.path("extra.ts"), "utf8")).toBe("unexpected rewrite");
});

test("a pending AST preview does not suppress a separate edit dispatched by Bash", async () => {
	const r = await repo();
	await r.settings(guard("^Edit$", "deny-edit"));
	await r.script("deny-edit", refuse("no forbidden change"));
	const guards = session();
	await writeFile(r.path("preview.ts"), "preview");
	await writeFile(r.path("sample.ts"), "before");
	await guards.afterToolResult("ast", "ast_edit", { applied: false, files: ["preview.ts"] }, r.root);
	await guards.beforeToolCall("bash", "bash", { command: "edit ..." }, r.root);
	await guards.beforeToolCall("edit", "edit", { path: "sample.ts" }, r.root);
	await writeFile(r.path("sample.ts"), "after");
	const result = await guards.afterToolResult("edit", "edit", undefined, r.root, "", "bash");
	expect(result?.additionalContext).toContain("no forbidden change");
	expect(await readFile(r.path("sample.ts"), "utf8")).toBe("before");
});

test("a denied rename into a trusted repo preserves its source outside git", async () => {
	const r = await repo();
	const outside = await mkdtemp(join(tmpdir(), "rename-outside-git-"));
	repositories.push(outside);
	const source = join(outside, "source.ts");
	const destination = r.path("destination.ts");
	await r.settings(guard("Edit", "deny-destination"));
	await r.script("deny-destination", refuse("no destination file"));
	const guards = session();
	await writeFile(source, "outside file");
	await guards.beforeToolCall("rename", "edit", { path: source, edits: [{ rename: destination }] }, r.root);
	await rename(source, destination);
	expect((await guards.afterToolResult("rename"))?.additionalContext).toContain("no destination file");
	expect(await Bun.file(destination).exists()).toBe(false);
	expect(await readFile(source, "utf8")).toBe("outside file");
});

test("a denied edit of a new file removes it", async () => {
	const r = await repo();
	await r.settings(guard("^Edit$", "deny-create"));
	await r.script("deny-create", `[ ! -e sample.ts ] || exit 1; ${refuse("no new file")}`);
	const guards = session();
	const path = r.path("sample.ts");
	await guards.beforeToolCall("create", "edit", { path: "sample.ts" }, r.root);
	await writeFile(path, "new");
	expect((await guards.afterToolResult("create"))?.additionalContext).toContain("no new file");
	expect(await Bun.file(path).exists()).toBe(false);
});

test("a denied rename restores its source as well as removing the destination", async () => {
	const r = await repo();
	await r.settings(guard("Edit", "deny-destination"));
	await r.script("deny-destination", `
		${readPayload}
		[[ "$payload" == *'/destination.ts"'* ]] || exit 0
		${refuse("no destination file")}
	`);
	const guards = session();
	const source = r.path("source.ts");
	const destination = r.path("destination.ts");
	await writeFile(source, "before");
	await guards.beforeToolCall("rename", "edit", { input: "*** Begin Patch\n[source.ts#ABCD]\nMV destination.ts\n*** End Patch" }, r.root);
	await rename(source, destination);
	expect((await guards.afterToolResult("rename"))?.additionalContext).toContain("no destination file");
	expect(await Bun.file(destination).exists()).toBe(false);
	expect(await readFile(source, "utf8")).toBe("before");
});

test("unmatched tool groups do not run and matching hooks after an allow still do", async () => {
	const r = await repo();
	await r.settings(guard("^Edit$", "wrong"), guard("^Write$", "allow", "right"));
	await r.script("wrong", `touch wrong; ${refuse("wrong matcher")}`);
	await r.script("allow", "exit 0");
	await r.script("right", refuse("right matcher"));
	const result = await session().beforeToolCall("write", "write", { path: "sample.ts", content: "value" }, r.root);
	expect(result?.reason).toContain("right matcher");
	expect(await Bun.file(r.path("wrong")).exists()).toBe(false);
});

test("a timeout and a crash allow the call and are logged", async () => {
	const r = await repo();
	await r.settings(guard("Bash", "slow", "crash"));
	await r.script("slow", `sleep 5; ${refuse("late deny")}`);
	await r.script("crash", `${refuse("nonzero JSON ignored")}; exit 1`);
	const guards = session(100);
	const start = performance.now();
	expect(await guards.beforeToolCall("bash", "bash", { command: "echo x" }, r.root)).toBeUndefined();
	expect(performance.now() - start).toBeLessThan(1000);
	expect(guards.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/slow\.sh.*timed out/), expect.stringMatching(/crash\.sh.*exit 1/)]));
});

test("a project with no settings never runs its scripts", async () => {
	const r = await repo();
	await r.script("unused", "touch ran; exit 2");
	const guards = session();
	expect(await guards.beforeToolCall("bash", "bash", { command: "echo x" }, r.root)).toBeUndefined();
	expect(await Bun.file(r.path("ran")).exists()).toBe(false);
	expect(guards.warnings).toEqual([]);
});

test.each([
	["another GitHub organization", "git@github.com:example/project.git"],
	["a lookalike hostname", "https://evilgithub.com/codenta-ai/project.git"],
])("an untrusted remote (%s) cannot run a hook", async (_label, remote) => {
	const r = await repo(remote);
	await r.settings(guard("Bash", "untrusted"));
	await r.script("untrusted", `touch ran; ${refuse("untrusted deny")}`);
	expect(await session().beforeToolCall("bash", "bash", { command: "echo x" }, r.root)).toBeUndefined();
	expect(await Bun.file(r.path("ran")).exists()).toBe(false);
});

test("a write uses the target's git root and skips internal URLs and paths outside git", async () => {
	const r = await repo();
	const withoutGit = await mkdtemp(join(tmpdir(), "outside-git-"));
	repositories.push(withoutGit);
	await r.settings(guard("Write", "deny-write"));
	await r.script("deny-write", refuse("only in this repo"));
	const guards = session();
	const write = (path: string, cwd: string) => guards.beforeToolCall("write", "write", { path, content: "value" }, cwd);
	expect((await write(r.path("sample.ts"), withoutGit))?.reason).toContain("only in this repo");
	expect(await write(join(withoutGit, "sample.ts"), r.root)).toBeUndefined();
	expect(await write("local://test.md", r.root)).toBeUndefined();
});
