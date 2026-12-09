import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { CustomMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import commentPolicy from "../../hooks/post/comment-policy.ts";
import reactEffectBan from "../../hooks/post/react-effect-ban.ts";
import delegateCode from "../../hooks/pre/delegate-code.ts";
import type { Finding, Scanner } from "../baseline.ts";
import { testExtensionSession, testSession } from "./extension-session.ts";

const badLines: Scanner<Finding> = {
	isSource: path => path.endsWith(".ts"),
	scan: async sources =>
		sources.map(source =>
			source.text.split("\n").flatMap((line, index) => (line.includes("BAD") ? [{ kind: "bad", key: line.trim(), line: index + 1, column: 1, excerpt: line.trim() }] : [])),
		),
	movable: () => false,
	revises: () => false,
};

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "session-baseline-test-"));
	dirs.push(dir);
	return dir;
};

const git = (root: string, ...args: string[]): void => {
	const run = Bun.spawnSync(["git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
	if (run.exitCode !== 0) throw new Error(run.stderr.toString());
};

const repo = (files: Readonly<Record<string, string>>): string => {
	const root = tempDir();
	git(root, "init", "-q");
	git(root, "config", "user.name", "t");
	git(root, "config", "user.email", "t@t");
	for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
	git(root, "add", ".");
	git(root, "commit", "-q", "--allow-empty", "-m", "start");
	return root;
};

const otherAuthor = ["-c", "user.name=o", "-c", "user.email=o@o"] as const;
const original = "local first = 1\n\n\n\nlocal last = 2\n";

const withUpstreamComment = (): string => {
	const root = repo({ "a.lua": original });
	git(root, "checkout", "-qb", "upstream");
	appendFileSync(join(root, "a.lua"), "-- upstream comment\n");
	git(root, ...otherAuthor, "commit", "-qam", "upstream change");
	git(root, "checkout", "-q", "-");
	return root;
};

const kickoffEntry: CustomMessageEntry = {
	type: "custom_message",
	customType: "skill-prompt",
	details: { name: "kickoff" },
	content: "/skill:kickoff",
	display: true,
	id: "kickoff",
	parentId: null,
	timestamp: new Date(0).toISOString(),
};

test.each([
	["a serial Bash call", "bash", false],
	["a concurrent eval call", "eval", true],
] as const)("all three hooks share one Git status per side of %s", async (_name, tool, concurrent) => {
	const root = repo({ "a.ts": "export const value = 1;\n", "notes.md": "before\n" });
	const main = testExtensionSession(root, "main", undefined, [kickoffEntry]);
	delegateCode(main.pi);
	commentPolicy(main.pi);
	reactEffectBan(main.pi);
	const spawn = spyOn(Bun, "spawn");
	const statuses = () => spawn.mock.calls.filter(([args]) => Array.isArray(args) && args[0] === "git" && args.includes("status"));
	try {
		await main.start();
		await main.call(tool, {}, concurrent);
		expect(statuses()).toHaveLength(1);
		writeFileSync(join(root, "a.ts"), "export const value = 2;\n");
		writeFileSync(join(root, "notes.md"), "after\n");
		expect((await main.result(tool)).filter(Boolean)).toEqual([{ additionalContext: expect.stringContaining("undone") }]);
		expect(statuses()).toHaveLength(2);
		expect(statuses().every(([args]) => args.includes("--porcelain=v2"))).toBe(true);
		expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("export const value = 1;\n");
		expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("after\n");
	} finally {
		spawn.mockRestore();
	}
});

test("an undone Bash write does not make the policies claim a file another session adds later", async () => {
	const root = repo({});
	const main = testExtensionSession(root, "main", undefined, [kickoffEntry]);
	delegateCode(main.pi);
	commentPolicy(main.pi);
	reactEffectBan(main.pi);
	await main.start();
	await main.call("bash", {});
	const file = join(root, "a.ts");
	const effect = 'import { useEffect } from "react";\nuseEffect(() => connect(), []);\n';
	writeFileSync(file, `// session comment\n${effect}`);
	expect((await main.result("bash")).filter(Boolean)).toEqual([{ additionalContext: expect.stringContaining("undone") }]);
	writeFileSync(file, `// external comment\n${effect}`);
	expect((await main.stop()).filter(Boolean)).toEqual([]);
});

test("Bash does not lint unchanged React files", async () => {
	const root = repo({ "a.ts": "export const value = 1;\n", "b.ts": "export const value = 2;\n", "notes.md": "before\n" });
	const sub = testExtensionSession(root, "sub");
	reactEffectBan(sub.pi);
	await sub.start();
	await sub.call("write", { path: "a.ts" });
	appendFileSync(join(root, "a.ts"), 'import { useEffect } from "react";\nuseEffect(() => connect(), []);\n');
	expect((await sub.result("write")).filter(Boolean)).toEqual([{ additionalContext: expect.stringContaining("useEffect") }]);
	const spawn = spyOn(Bun, "spawn");
	try {
		await sub.call("bash", {});
		writeFileSync(join(root, "notes.md"), "after\n");
		expect((await sub.result("bash")).filter(Boolean)).toEqual([]);
		expect(spawn.mock.calls.filter(([args]) => Array.isArray(args) && String(args[0]).endsWith("/oxlint"))).toEqual([]);
		await sub.call("bash", {});
		appendFileSync(join(root, "b.ts"), 'import { useEffect } from "react";\nuseEffect(() => disconnect(), []);\n');
		expect((await sub.result("bash")).filter(Boolean)).toEqual([{ additionalContext: expect.stringContaining("b.ts:3:1  useEffect") }]);
		const linted = spawn.mock.calls.flatMap(([args]) => Array.isArray(args) && String(args[0]).endsWith("/oxlint")
			? [args.filter(arg => arg.endsWith(".ts"))]
			: []);
		expect(linted).toEqual([["0.ts"], ["0.ts"]]);
	} finally {
		spawn.mockRestore();
	}
	expect((await sub.stop()).filter(Boolean)).toEqual([expect.objectContaining({ decision: "block", reason: expect.stringContaining("useEffect") })]);
});

const session = (
	cwd: string,
	kind: "main" | "sub",
	sessionFile: string | undefined,
	scanner = badLines,
	hook?: (api: ExtensionAPI) => void,
) => testSession(cwd, scanner, kind, sessionFile, hook);

const sessionFiles = () => {
	const sessions = tempDir();
	const main = join(sessions, "2026-12-03T18-06-54-068Z_01a2.jsonl");
	writeFileSync(main, "");
	const artifacts = main.replace(/\.jsonl$/, "");
	mkdirSync(join(artifacts, "Parent"), { recursive: true });
	writeFileSync(join(artifacts, "Parent.jsonl"), "");
	return { main, sub: (name: string) => join(artifacts, name) };
};

test("a comment committed by another session in an untouched file is ignored", async () => {
	const root = repo({ "other.lua": "return 1\n" });
	const main = session(root, "main", undefined, undefined, commentPolicy);
	await main.start();
	appendFileSync(join(root, "other.lua"), "-- outside comment\n");
	git(root, "commit", "-qam", "other session");
	await main.call("write", { path: "notes.md" });
	writeFileSync(join(root, "notes.md"), "notes\n");
	await main.result("write");
	expect((await main.stop()).filter(Boolean)).toEqual([]);
});

test("the first write allows a comment already present, and its new comment survives push and resume", async () => {
	const root = repo({ "a.lua": "return 1\n" });
	const remote = tempDir();
	git(remote, "init", "--bare", "-q");
	git(root, "remote", "add", "origin", remote);
	git(root, "push", "-qu", "origin", "HEAD");
	const main = session(root, "main", undefined, undefined, commentPolicy);
	await main.start();
	writeFileSync(join(root, "a.lua"), "-- outside comment\nreturn 1\n");
	await main.call("write", { path: "a.lua" });
	writeFileSync(join(root, "a.lua"), "-- outside comment\nlocal value = 1\n-- mine\nreturn value\n");
	await main.result("write");
	git(root, "commit", "-qam", "session change");
	git(root, "push", "-q");
	await main.resume();
	const blocks = (await main.stop()).filter(Boolean);
	expect(blocks).toEqual([expect.objectContaining({ decision: "block", reason: expect.stringContaining("a.lua:3  mine") })]);
	expect(JSON.stringify(blocks)).not.toContain("outside comment");
});

test("the first edit of a TypeScript file that does not parse allows its comments after the syntax error and reports the one it adds", async () => {
	const misplaced = "describe('release', () => {\n  it('deletes', () => {});\n});\n\n      'inv_open',\n";
	const complete = "describe('complete', () => {\n  it('stamps', () => {\n    // The SetNull'd line never reaches the UPDATE.\n    expect(1).toBe(1);\n  });\n});\n";
	const root = repo({ "a.test.ts": `describe('lock', () => {\n  it('holds', () => {\n    expect([\n${misplaced}    ]);\n  });\n});\n${complete}` });
	const main = session(root, "main", undefined, undefined, commentPolicy);
	await main.start();
	await main.call("edit", { path: "a.test.ts" });
	writeFileSync(join(root, "a.test.ts"), `describe('lock', () => {\n  it('holds', () => {\n    expect([\n      'inv_open',\n    ]);\n  });\n});\n// added by the session\n${complete}`);
	await main.result("edit");
	const blocks = (await main.stop()).filter(Boolean);
	expect(blocks).toEqual([expect.objectContaining({ decision: "block", reason: expect.stringContaining("a.test.ts:8  added by the session") })]);
	expect(JSON.stringify(blocks)).not.toContain("SetNull");
});

test("applying a bulk AST preview reports a new comment in each written file, not comments already present at apply time", async () => {
	const root = repo({});
	const directory = join(root, "src");
	mkdirSync(directory);
	const first = join(directory, "first.ts");
	const second = join(directory, "second.ts");
	writeFileSync(first, "export const first = 1;\n");
	writeFileSync(second, "export const second = 2;\n");
	const agent = session(root, "sub", undefined, undefined, commentPolicy);
	await agent.start();
	await agent.call("ast_edit", { paths: ["src"] });
	await agent.result("ast_edit", { applied: false, cwd: directory, files: ["first.ts", "second.ts"] });
	writeFileSync(first, "// user comment before apply\nexport const first = 1;\n");
	await agent.call("resolve", { reason: "apply the rewrite" });
	appendFileSync(first, "// first applied comment\n");
	appendFileSync(second, "// second applied comment\n");
	const result = await agent.result("resolve", {
		action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { applied: true, files: ["src/first.ts", "src/second.ts"] },
	});
	const [report] = result.filter(Boolean);
	expect(report).toEqual({ additionalContext: expect.stringContaining("src/first.ts:3  first applied comment") });
	expect(report).toEqual({ additionalContext: expect.stringContaining("src/second.ts:2  second applied comment") });
	expect(JSON.stringify(report)).not.toContain("user comment before apply");
	expect((await agent.stop()).filter(Boolean)).toEqual([expect.objectContaining({ decision: "block" })]);
});

test("an abandoned AST preview does not report an external change in its target", async () => {
	const root = repo({ "sample.ts": "export const n = 1;\n" });
	const agent = session(root, "sub", undefined, undefined, commentPolicy);
	await agent.start();
	await agent.call("ast_edit", { paths: ["sample.ts"], ops: [{ pat: "1", out: "2; // staged comment" }] });
	const preview = await agent.result("ast_edit", { applied: false, files: ["sample.ts"] });
	expect(preview.filter(Boolean)).toEqual([]);
	appendFileSync(join(root, "sample.ts"), "// external change after preview\n");
	expect((await agent.stop()).filter(Boolean)).toEqual([]);
});

test("an AST apply reporting a stale preview still checks React effects in newly matched files", async () => {
	const root = repo({ "first.ts": "export const first = 1;\n", "new-match.ts": "export const second = 2;\n" });
	const agent = session(root, "sub", undefined, undefined, reactEffectBan);
	await agent.start();
	await agent.call("ast_edit", { paths: ["*.ts"] });
	await agent.result("ast_edit", { applied: false, files: ["first.ts"] });
	await agent.call("resolve", { reason: "apply the rewrite" });
	appendFileSync(join(root, "new-match.ts"), 'import { useEffect } from "react";\nuseEffect(() => connect(), []);\n');
	const result = await agent.result("resolve", {
		action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { applied: true, files: ["new-match.ts"] },
	}, true);
	expect(result.filter(Boolean)).toEqual([{
		additionalContext: expect.stringMatching(/new-match\.ts:3:\d+ {2}useEffect/),
	}]);
	expect((await agent.stop()).filter(Boolean)).toEqual([expect.objectContaining({ decision: "block" })]);
});

test("a Bash-dispatched AST apply reports the comments it wrote", async () => {
	const root = repo({ "sample.ts": "export const n = 1;\n" });
	const agent = session(root, "sub", undefined, undefined, commentPolicy);
	await agent.start();
	await agent.call("ast_edit", { paths: ["*.ts"] });
	await agent.result("ast_edit", { applied: false, files: ["sample.ts"] });
	await agent.call("bash", { command: "resolve 'apply the rewrite'" });
	appendFileSync(join(root, "sample.ts"), "// applied from Bash\n");
	const result = await agent.result("bash", { toolCommands: [{
		tool: "resolve", mode: "execute", exitCode: 0,
		inner: { action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { applied: true, files: ["sample.ts"] } },
	}] });
	expect(result.filter(Boolean)).toEqual([{ additionalContext: expect.stringContaining("sample.ts:2  applied from Bash") }]);
});

test("a preview result is not used as an opportunity to report old findings again", async () => {
	const root = repo({ "sample.ts": "export const n = 1;\n" });
	const agent = session(root, "sub", undefined, undefined, commentPolicy);
	await agent.start();
	await agent.call("write", { path: "sample.ts" });
	appendFileSync(join(root, "sample.ts"), "// reported on write\n");
	expect((await agent.result("write")).filter(Boolean)).toEqual([{ additionalContext: expect.stringContaining("reported on write") }]);
	await agent.call("ast_edit", { paths: ["sample.ts"] });
	expect((await agent.result("ast_edit", { applied: false, files: ["sample.ts"] })).filter(Boolean)).toEqual([]);
});

test("a heredoc is attributed, but differences between shell calls are not", async () => {
	const root = repo({ "outside.lua": "return 1\n" });
	const main = session(root, "main", undefined, undefined, commentPolicy);
	await main.start();
	const command = "cat > mine.lua <<'EOF'\n-- from heredoc\nreturn 1\nEOF";
	await main.call("bash", { command });
	expect(Bun.spawnSync(["bash", "-c", command], { cwd: root }).exitCode).toBe(0);
	await main.result("bash");
	appendFileSync(join(root, "outside.lua"), "-- outside change\n");
	await main.call("bash", { command: "git status --short" });
	await main.result("bash");
	const blocks = (await main.stop()).filter(Boolean);
	expect(blocks).toEqual([expect.objectContaining({ decision: "block", reason: expect.stringContaining("mine.lua:1  from heredoc") })]);
	expect(JSON.stringify(blocks)).not.toContain("outside change");
});

test("a bash rebase does not attribute a comment from the new HEAD", async () => {
	const root = repo({ "a.lua": "return 1\n" });
	git(root, "checkout", "-qb", "upstream");
	appendFileSync(join(root, "a.lua"), "-- upstream comment\n");
	git(root, "commit", "-qam", "upstream change");
	git(root, "checkout", "-q", "-");
	writeFileSync(join(root, "local.md"), "local commit\n");
	git(root, "add", "local.md");
	git(root, "commit", "-qm", "local change");
	const main = session(root, "main", undefined, undefined, commentPolicy);
	await main.start();
	await main.call("bash", { command: "git rebase upstream" });
	git(root, "rebase", "upstream");
	await main.result("bash");
	expect((await main.stop()).filter(Boolean)).toEqual([]);
});

test.each([
	["rebase", ["rebase", "-q", "upstream"]],
	["merge", ["merge", "-q", "--no-edit", "upstream"]],
	["cherry-pick", ["cherry-pick", "upstream"]],
] as const)("a %s that brings another author's comment into a file the session edited reports only the comment the session committed", async (_name, operation) => {
	const root = withUpstreamComment();
	const main = session(root, "main", undefined, undefined, commentPolicy);
	await main.start();
	await main.call("write", { path: "a.lua" });
	writeFileSync(join(root, "a.lua"), original.replace("first = 1", "first = 10"));
	await main.result("write");
	await main.call("bash", { command: `sed -i '1i -- mine' a.lua && git commit -qam mine && git ${operation.join(" ")}` });
	writeFileSync(join(root, "a.lua"), `-- mine\n${original.replace("first = 1", "first = 10")}`);
	git(root, "commit", "-qam", "mine");
	git(root, ...operation);
	await main.result("bash");
	expect(readFileSync(join(root, "a.lua"), "utf8")).toContain("-- upstream comment");
	const blocks = (await main.stop()).filter(Boolean);
	expect(blocks).toEqual([expect.objectContaining({ decision: "block", reason: expect.stringContaining("a.lua:1  mine") })]);
	expect(JSON.stringify(blocks)).not.toContain("upstream comment");
});

test("a rebase in the top-level session does not report another author's comment in a file a subagent edited", async () => {
	const files = sessionFiles();
	const root = withUpstreamComment();
	const main = session(root, "main", files.main, undefined, commentPolicy);
	await main.start();
	const sub = session(root, "sub", files.sub("Child.jsonl"), undefined, commentPolicy);
	await sub.start();
	await sub.call("write", { path: "a.lua" });
	writeFileSync(join(root, "a.lua"), original.replace("first = 1", "first = 10"));
	await sub.result("write");
	git(root, "commit", "-qam", "subagent change");
	await main.call("bash", { command: "git rebase upstream" });
	git(root, "rebase", "-q", "upstream");
	await main.result("bash");
	expect(readFileSync(join(root, "a.lua"), "utf8")).toContain("-- upstream comment");
	expect((await main.stop()).filter(Boolean)).toEqual([]);
});

test("a comment the session committed is reported after checking out another branch and back", async () => {
	const root = withUpstreamComment();
	const main = session(root, "main", undefined, undefined, commentPolicy);
	await main.start();
	await main.call("write", { path: "a.lua" });
	writeFileSync(join(root, "a.lua"), `-- mine\n${original}`);
	await main.result("write");
	git(root, "commit", "-qam", "mine");
	for (const target of ["upstream", "-"]) {
		await main.call("bash", { command: `git checkout ${target}` });
		git(root, "checkout", "-q", target);
		await main.result("bash");
	}
	const blocks = (await main.stop()).filter(Boolean);
	expect(blocks).toEqual([expect.objectContaining({ decision: "block", reason: expect.stringContaining("a.lua:1  mine") })]);
	expect(JSON.stringify(blocks)).not.toContain("upstream comment");
});

test("an edit that did not change its named file does not claim a later external write", async () => {
	const root = repo({ "a.ts": "ok\n" });
	const main = session(root, "main", undefined);
	await main.start();
	await main.call("edit", { path: "a.ts" });
	await main.result("edit");
	appendFileSync(join(root, "a.ts"), "BAD outside change\n");
	expect(await main.reported()).toEqual([]);
});

test("shell attribution follows nested repositories and skips ignored and oversized files", async () => {
	const root = repo({ ".gitignore": "ignored.ts\n" });
	const nested = join(root, "nested");
	mkdirSync(nested);
	git(nested, "init", "-q");
	const main = session(root, "main", undefined);
	await main.start();
	await main.call("bash", {});
	writeFileSync(join(root, "ignored.ts"), "BAD ignored\n");
	writeFileSync(join(root, "large.ts"), `BAD big\n${"x".repeat(1024 * 1024)}`);
	writeFileSync(join(nested, "a.ts"), "BAD nested\n");
	await main.result("bash");
	expect(await main.reported()).toEqual([`${join(nested, "a.ts")}: BAD nested`]);
});

test("a repository with more than 2000 dirty files skips shell attribution and warns once", async () => {
	const root = repo({});
	mkdirSync(join(root, "dirty"));
	for (let index = 0; index < 2001; index++) writeFileSync(join(root, "dirty", `${index}.md`), "");
	const main = session(root, "main", undefined);
	await main.start();
	await main.call("bash", {});
	writeFileSync(join(root, "a.ts"), "BAD too many dirty files\n");
	await main.result("bash");
	await main.call("bash", {});
	await main.result("bash");
	expect(await main.reported()).toEqual([]);
	expect(main.warnings).toEqual([expect.stringContaining("more than 2000 dirty files")]);
});

test("eval retains dirty pre-call content and ignores a separate file brought clean into HEAD", async () => {
	const root = repo({ "a.ts": "ok\n", "b.ts": "ok\n" });
	const main = session(root, "main", undefined);
	await main.start();
	writeFileSync(join(root, "a.ts"), "BAD preexisting\n");
	await main.call("eval", {});
	appendFileSync(join(root, "a.ts"), "BAD added to dirty file\n");
	appendFileSync(join(root, "b.ts"), "BAD committed inside call\n");
	git(root, "commit", "-qm", "committed change", "--", "b.ts");
	await main.result("eval");
	expect(await main.reported()).toEqual([`${join(root, "a.ts")}: BAD added to dirty file`]);
});

test("failed baseline capture is logged and retried on the next write", async () => {
	const root = repo({ "a.ts": "BAD preexisting\n" });
	let fail = true;
	const main = session(root, "main", undefined, {
		...badLines,
		scan: async sources => {
			if (sources.some(source => source.text.includes("BAD preexisting")) && fail) {
				fail = false;
				throw new Error("transient capture failure");
			}
			return badLines.scan(sources);
		},
	});
	await main.start();
	await main.call("write", { path: "a.ts" });
	await main.result("write");
	await main.call("write", { path: "a.ts" });
	appendFileSync(join(root, "a.ts"), "BAD session change\n");
	await main.result("write");
	expect(await main.reported()).toEqual([`${join(root, "a.ts")}: BAD session change`]);
	expect(main.warnings).toHaveLength(1);
});

test.each([
	["comments", commentPolicy, "a.lua", "-- first issue\nlocal value = 1\n", "-- another issue\nreturn value\n"],
	["React effects", reactEffectBan, "a.tsx", 'import { useEffect } from "react";\nuseEffect(() => first(), []);\n', "useEffect(() => second(), []);\n"],
] as const)("stop blocks at most three times for the same %s, and blocks again for a new finding", async (_name, hook, path, first, next) => {
	const root = repo({});
	const main = session(root, "main", undefined, undefined, hook);
	await main.start();
	await main.call("write", { path });
	writeFileSync(join(root, path), first);
	await main.result("write");
	for (let attempt = 0; attempt < 3; attempt++) {
		expect((await main.stop()).filter(Boolean)).toEqual([expect.objectContaining({ decision: "block" })]);
	}
	await main.resume();
	await main.call("edit", { path });
	writeFileSync(join(root, path), `\n${first}`);
	await main.result("edit");
	expect((await main.stop()).filter(Boolean)).toEqual([]);
	expect((await main.stop()).filter(Boolean)).toEqual([]);
	expect(main.warnings).toHaveLength(1);
	await main.call("edit", { path });
	appendFileSync(join(root, path), next);
	await main.result("edit");
	expect((await main.stop()).filter(Boolean)).toEqual([expect.objectContaining({ decision: "block" })]);
});

describe("a session reports what it adds in repositories outside its cwd", () => {
	test("a hashline edit to another repository is tracked from its section header", async () => {
		const other = repo({ "a.ts": "ok\n" });
		const main = session(repo({}), "main", undefined);
		await main.start();
		await main.call("edit", { input: `*** Begin Patch\n[${join(other, "a.ts")}#8B8A]\nPUT 1.=1:\n+BAD one\n*** End Patch\n` });
		writeFileSync(join(other, "a.ts"), "BAD one\n");
		await main.result("edit");
		expect(await main.reported()).toEqual([`${join(other, "a.ts")}: BAD one`]);
	});

	test("a hashline edit that renames a file tracks its quoted destination", async () => {
		const root = repo({ "a.ts": "ok\n" });
		const main = session(root, "main", undefined);
		await main.start();
		await main.call("edit", { input: `[a.ts#8B8A]\nPUT 1.=1:\n+BAD renamed\nMV "b file.ts"\n` });
		renameSync(join(root, "a.ts"), join(root, "b file.ts"));
		writeFileSync(join(root, "b file.ts"), "BAD renamed\n");
		await main.result("edit");
		expect(await main.reported()).toEqual([`${join(root, "b file.ts")}: BAD renamed`]);
	});

	test("an AST apply to another repository is tracked from the preview paths", async () => {
		const other = repo({ "a.ts": "ok\n" });
		const main = session(repo({}), "main", undefined);
		await main.start();
		await main.call("ast_edit", { paths: [join(other, "a.ts")], ops: [{ pat: "ok", out: "BAD two" }] });
		await main.result("ast_edit", { applied: false, files: [join(other, "a.ts")] });
		await main.call("resolve", { reason: "apply the external rewrite" });
		writeFileSync(join(other, "a.ts"), "BAD two\n");
		await main.result("resolve", {
			action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { applied: true, files: [join(other, "a.ts")] },
		});
		expect(await main.reported()).toEqual([`${join(other, "a.ts")}: BAD two`]);
	});
});

const completion = (jobId: string, type: "task" | "bash" = "task") => ({
	role: "custom",
	customType: "async-result",
	content: "The background job completed.",
	timestamp: 100,
	display: true,
	details: { jobs: [{ jobId, type, status: "completed" }] },
} as const);

describe("the top-level session reports what its subagents add", () => {
	const policies = [
		["comment", commentPolicy, "a.ts", "// subagent comment\n", "a.ts:1  subagent comment", "// a different comment\n", "a different comment"],
		["React effect", reactEffectBan, "a.tsx", 'import { useEffect } from "react";\nuseEffect(() => run(), []);\n', "a.tsx:2:1  useEffect(() => run(), [])", "useEffect(() => stop(), []);\n", "useEffect(() => stop(), [])"],
	] as const;
	const deliveries = ["task", "wait", "async completion"] as const;
	test.each(deliveries.flatMap(delivery => policies.map(policy => [delivery, ...policy] as const)))("%s reports a subagent's %s only to the top-level session", async (delivery, _name, hook, path, content, location, more, newFinding) => {
		const files = sessionFiles();
		const root = repo({});
		const main = session(root, "main", files.main, undefined, hook);
		const sub = session(root, "sub", files.sub("Child.jsonl"), undefined, hook);
		const firstCompletion = completion("Child");
		const contextReports = async () => (await main.context([firstCompletion])).flatMap(result => result && "messages" in result
			? result.messages.filter(message => message !== firstCompletion).map(message => message.content)
			: []);
		const toolReports = async (toolName: string) => (await main.result(toolName)).flatMap(result => result && "additionalContext" in result ? [result.additionalContext] : []);
		await main.start();
		await main.call("task", {});
		expect((await main.result("task")).filter(Boolean)).toEqual([]);

		await main.call(delivery === "wait" ? "wait" : "task", {});
		await sub.start();
		await sub.call("write", { path });
		writeFileSync(join(root, path), content);
		const [writeReport] = (await sub.result("write")).flatMap(result => result && "additionalContext" in result ? [result.additionalContext] : []);
		expect(writeReport).toContain(location);
		await sub.call("task", {});
		expect((await sub.result("task")).filter(Boolean)).toEqual([]);
		await sub.call("wait", {});
		expect((await sub.result("wait")).filter(Boolean)).toEqual([]);
		expect((await sub.context([firstCompletion])).filter(Boolean)).toEqual([]);
		expect((await main.context([completion("Shell", "bash")])).filter(Boolean)).toEqual([]);
		const firstReport = `A subagent you started added these. Send the fix back to an implementer.\n${writeReport}`;
		expect(await (delivery === "async completion" ? contextReports() : toolReports(delivery))).toEqual([firstReport]);

		await main.call("wait", {});
		expect(await toolReports("wait")).toEqual(delivery === "async completion" ? [firstReport] : []);
		expect(await contextReports()).toEqual([firstReport]);
		expect(await contextReports()).toEqual([firstReport]);

		await sub.call("write", { path });
		appendFileSync(join(root, path), `\n${more}`);
		await sub.result("write");
		const [contextReport] = await contextReports();
		expect(contextReport).toContain(newFinding);
		expect(contextReport).toContain(location);
		await main.call("task", {});
		const [toolReport] = await toolReports("task");
		expect(toolReport).toContain(newFinding);
		expect(toolReport).not.toContain(location);
		await main.call("wait", {});
		expect(await toolReports("wait")).toEqual([]);
		rmSync(join(root, path));
		expect(await contextReports()).toEqual([]);
	});

	test("a subagent's addition in a repository the top-level session never touched", async () => {
		const files = sessionFiles();
		const other = repo({ "a.ts": "ok\n" });
		const main = session(repo({}), "main", files.main);
		await main.start();
		const sub = session(repo({}), "sub", files.sub("Parent/Child.jsonl"));
		await sub.start();
		await sub.call("write", { path: join(other, "a.ts"), content: "BAD three\n" });
		writeFileSync(join(other, "a.ts"), "BAD three\n");
		await sub.result("write");
		expect(await main.reported()).toEqual([`${join(other, "a.ts")}: BAD three`]);
	});

	test("a torn hand-over line does not hide another subagent's comment", async () => {
		const files = sessionFiles();
		const root = repo({});
		const main = session(root, "main", files.main, undefined, commentPolicy);
		await main.start();
		const handover = join(files.main.replace(/\.jsonl$/, ""), "symbyte.comment-policy.baseline.jsonl");
		writeFileSync(handover, '{"kind":');
		const sub = session(root, "sub", files.sub("Child.jsonl"), undefined, commentPolicy);
		await sub.start();
		await sub.call("write", { path: "a.lua" });
		writeFileSync(join(root, "a.lua"), "-- subagent comment\n");
		await sub.result("write");
		appendFileSync(handover, '{"kind":');
		expect((await main.stop()).filter(Boolean)).toEqual([expect.objectContaining({ decision: "block", reason: expect.stringContaining("a.lua:1  subagent comment") })]);
	});

	test("a later subagent does not excuse an earlier subagent's addition", async () => {
		const files = sessionFiles();
		const other = repo({ "a.ts": "ok\n" });
		const main = session(repo({}), "main", files.main);
		await main.start();
		const first = session(repo({}), "sub", files.sub("First.jsonl"));
		await first.start();
		await first.call("write", { path: join(other, "a.ts"), content: "BAD four\n" });
		writeFileSync(join(other, "a.ts"), "BAD four\n");
		await first.result("write");
		const second = session(repo({}), "sub", files.sub("Second.jsonl"));
		await second.start();
		await second.call("write", { path: join(other, "b.ts"), content: "fine\n" });
		writeFileSync(join(other, "b.ts"), "fine\n");
		await second.result("write");
		expect(await main.reported()).toEqual([`${join(other, "a.ts")}: BAD four`]);
	});

	test("the top-level session writing in a subagent's repository afterwards does not excuse the subagent's addition", async () => {
		const files = sessionFiles();
		const other = repo({ "a.ts": "ok\n" });
		const main = session(repo({}), "main", files.main);
		await main.start();
		const sub = session(repo({}), "sub", files.sub("Child.jsonl"));
		await sub.start();
		await sub.call("write", { path: join(other, "a.ts"), content: "BAD five\n" });
		writeFileSync(join(other, "a.ts"), "BAD five\n");
		await sub.result("write");
		await main.call("write", { path: join(other, "notes.md"), content: "notes\n" });
		writeFileSync(join(other, "notes.md"), "notes\n");
		await main.result("write");
		expect(await main.reported()).toEqual([`${join(other, "a.ts")}: BAD five`]);
	});

	test("a finding already in the repository before the subagent's first edit is not reported", async () => {
		const files = sessionFiles();
		const other = repo({ "a.ts": "ok\n" });
		writeFileSync(join(other, "old.ts"), "BAD before\n");
		const main = session(repo({}), "main", files.main);
		await main.start();
		const sub = session(repo({}), "sub", files.sub("Child.jsonl"));
		await sub.start();
		await sub.call("edit", { input: `[${join(other, "a.ts")}#2A2A]\nPUT 1.=1:\n+BAD six\n` });
		writeFileSync(join(other, "a.ts"), "BAD six\n");
		await sub.result("edit");
		expect(await main.reported()).toEqual([`${join(other, "a.ts")}: BAD six`]);
	});

	test("a subagent's repository deleted since, like an isolated task copy, is skipped", async () => {
		const files = sessionFiles();
		const other = repo({ "a.ts": "ok\n" });
		const main = session(repo({}), "main", files.main);
		await main.start();
		const sub = session(repo({}), "sub", files.sub("Child.jsonl"));
		await sub.start();
		await sub.call("write", { path: join(other, "a.ts"), content: "BAD seven\n" });
		writeFileSync(join(other, "a.ts"), "BAD seven\n");
		await sub.result("write");
		rmSync(other, { recursive: true, force: true });
		expect(await main.reported()).toEqual([]);
	});
});
