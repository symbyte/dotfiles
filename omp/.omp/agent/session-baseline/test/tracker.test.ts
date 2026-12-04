import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding, Scanner } from "../baseline.ts";
import { trackSession } from "../tracker.ts";

const badLines: Scanner<Finding> = {
	isSource: path => path.endsWith(".ts"),
	scan: async sources =>
		sources.map(source =>
			source.text.split("\n").flatMap((line, index) => (line.includes("BAD") ? [{ kind: "bad", key: line.trim(), line: index + 1, column: 1, excerpt: line.trim() }] : [])),
		),
	movable: () => false,
	revises: () => false,
};

const entryType = "test.baseline";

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
	for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
	git(root, "add", ".");
	git(root, "commit", "-q", "--allow-empty", "-m", "start");
	return root;
};

type Handler = (event: unknown, ctx: unknown) => unknown;

const session = (cwd: string, kind: "main" | "sub", sessionFile: string | undefined) => {
	const handlers = new Map<string, Handler[]>();
	const branch: { type: string; customType: string; data: unknown }[] = [];
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
	};
	const ctx = { cwd, agent: { kind }, sessionManager: { getBranch: () => branch, getSessionFile: () => sessionFile } };
	const fire = async (name: string, event: unknown): Promise<void> => {
		for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
	};
	const findings = trackSession(pi, badLines, entryType);
	return {
		start: () => fire("session_start", {}),
		call: (toolName: string, input: Record<string, unknown>) => fire("tool_call", { toolName, input }),
		reported: async () => (await findings.added()).map(finding => `${finding.path}: ${finding.excerpt}`),
	};
};

const sessionFiles = () => {
	const sessions = tempDir();
	const main = join(sessions, "2026-12-03T18-06-54-068Z_01a2.jsonl");
	writeFileSync(main, "");
	const artifacts = main.replace(/\.jsonl$/, "");
	mkdirSync(join(artifacts, "Parent"), { recursive: true });
	writeFileSync(join(artifacts, "Parent.jsonl"), "");
	return { main, sub: (name: string) => join(artifacts, name) };
};

describe("a session reports what it adds in repositories outside its cwd", () => {
	test("a hashline edit to another repository is tracked from its section header", async () => {
		const other = repo({ "a.ts": "ok\n" });
		const main = session(repo({}), "main", undefined);
		await main.start();
		await main.call("edit", { input: `*** Begin Patch\n[${join(other, "a.ts")}#8B8A]\nPUT 1.=1:\n+BAD one\n*** End Patch\n` });
		writeFileSync(join(other, "a.ts"), "BAD one\n");
		expect(await main.reported()).toEqual([`${join(other, "a.ts")}: BAD one`]);
	});

	test("an ast_edit to another repository is tracked from its paths", async () => {
		const other = repo({ "a.ts": "ok\n" });
		const main = session(repo({}), "main", undefined);
		await main.start();
		await main.call("ast_edit", { paths: [join(other, "a.ts")], ops: [{ pat: "ok", out: "BAD two" }] });
		writeFileSync(join(other, "a.ts"), "BAD two\n");
		expect(await main.reported()).toEqual([`${join(other, "a.ts")}: BAD two`]);
	});
});

describe("the top-level session reports what its subagents add", () => {
	test("a subagent's addition in a repository the top-level session never touched", async () => {
		const files = sessionFiles();
		const other = repo({ "a.ts": "ok\n" });
		const main = session(repo({}), "main", files.main);
		await main.start();
		const sub = session(repo({}), "sub", files.sub("Parent/Child.jsonl"));
		await sub.start();
		await sub.call("write", { path: join(other, "a.ts"), content: "BAD three\n" });
		writeFileSync(join(other, "a.ts"), "BAD three\n");
		expect(await main.reported()).toEqual([`${join(other, "a.ts")}: BAD three`]);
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
		const second = session(repo({}), "sub", files.sub("Second.jsonl"));
		await second.start();
		await second.call("write", { path: join(other, "b.ts"), content: "fine\n" });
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
		await main.call("write", { path: join(other, "notes.md"), content: "notes\n" });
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
		rmSync(other, { recursive: true, force: true });
		expect(await main.reported()).toEqual([]);
	});
});
