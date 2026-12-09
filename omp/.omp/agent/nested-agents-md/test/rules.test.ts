import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { CustomMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import nestedAgentsMd from "../../hooks/pre/nested-agents-md.ts";
import type { TestResultDetails } from "../../session-baseline/test/extension-session.ts";
import { rulesRefusal } from "../rules.ts";

const lead = "Before this edit, read the repository rules below. They are the AGENTS.md files for the directories you are about to edit, and they bind your change. Follow them, then retry the edit if it still fits them.";
const blockedBy = (...files: Array<[string, string]>) => ({
	block: true,
	reason: [lead, ...files.map(([path, content]) => `=== ${path} ===\n${content}`)].join("\n\n"),
});

type ToolInput = Parameters<typeof rulesRefusal>[1];
type TestContext = {
	cwd: string;
	agent: { kind: "main" | "sub"; id: string };
	sessionManager: { getBranch: () => readonly CustomMessageEntry[] };
};
type TestResultIdentity = { toolCallId: string; parentToolCallId?: string };
type TestEvent = { toolName: string; input: ToolInput; details?: TestResultDetails } & Partial<TestResultIdentity>;
type ToolHandler = (
	event: TestEvent,
	ctx: TestContext,
) => Promise<{ block?: boolean; reason?: string } | undefined> | void;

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

const session = (cwd: string, kind: "main" | "sub" = "sub", getBranch: () => readonly CustomMessageEntry[] = () => [kickoffEntry]) => {
	const handlers = new Map<string, ToolHandler>();
	const warnings: string[] = [];
	nestedAgentsMd({
		on(name: string, handler: ToolHandler) { handlers.set(name, handler); },
		logger: { warn: (message: string) => warnings.push(message) },
	} as ExtensionAPI);
	const context = { cwd, agent: { kind, id: kind }, sessionManager: { getBranch } };
	const call = (toolName: string, input: ToolInput) => {
		const handle = handlers.get("tool_call");
		if (!handle) throw new Error("Missing tool_call handler");
		return handle({ toolName, input }, context);
	};
	const result = (toolName: string, details?: TestResultDetails, identity: TestResultIdentity = { toolCallId: toolName }) =>
		handlers.get("tool_result")?.({ toolName, input: {}, details, ...identity }, context);
	return { call, result, warnings, write: (path: string) => call("write", { path, content: "new text" }) };
};

let temp: string;
let repo: string;

const put = (path: string, content: string) => {
	const file = join(repo, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
};

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "nested-agents-md-"));
	repo = join(temp, "repo");
	mkdirSync(repo);
	const result = spawnSync("git", ["--no-pager", "init", "--quiet", repo], { encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
});

afterEach(() => rmSync(temp, { recursive: true, force: true }));

test("deep edits get full ancestor rules, deepest last, without the root rules covered by CLAUDE.md", async () => {
	const deepRules = `# Deep rules\n${"Full content\n".repeat(6_000)}Last line\r\n`;
	put("CLAUDE.md", "@AGENTS.md\n");
	put("AGENTS.md", "Root rules");
	put("a/AGENTS.md", "Parent rules\n");
	put("a/b/AGENTS.md", deepRules);
	put("a/b/x.ts", "export const x = 1;\n");
	const agent = session(join(repo, "a"));

	expect(await agent.call("edit", { input: "[b/x.ts#ABCD]\nPUT 1.=1:\n+export const x = 2;\n" })).toEqual(
		blockedBy(["AGENTS.md", "Parent rules\n"], ["b/AGENTS.md", deepRules]),
	);
});

test("only subagents get root rules when there is no root CLAUDE.md", async () => {
	put("AGENTS.md", "Root rules");
	put("a/AGENTS.md", "Nested rules");

	expect(await session(repo).write("a/notes.md")).toEqual(blockedBy(["AGENTS.md", "Root rules"], ["a/AGENTS.md", "Nested rules"]));
	expect(await session(repo, "main").write("a/notes.md")).toEqual(blockedBy(["a/AGENTS.md", "Nested rules"]));
});

test("the main session in kickoff only receives rules for edits the delegation gate allows", async () => {
	put("a/AGENTS.md", "Nested rules");
	const agent = session(repo, "main");

	expect(await agent.write("a/x.ts")).toBeUndefined();
	expect(await agent.write("a/notes.md")).toEqual(blockedBy(["a/AGENTS.md", "Nested rules"]));
});

test("a main-session TypeScript edit gets nested rules outside kickoff, then can proceed", async () => {
	put("a/AGENTS.md", "Nested rules");
	const agent = session(repo, "main", () => []);
	const input = { input: "[a/x.ts#ABCD]\nPUT 1.=1:\n+export const x = 2;\n" };

	expect(await agent.call("edit", input)).toEqual(blockedBy(["a/AGENTS.md", "Nested rules"]));
	expect(await agent.call("edit", input)).toBeUndefined();
});

test("main-session reads and Markdown edits do not warn when the session branch is unavailable", async () => {
	put("a/AGENTS.md", "Nested rules");
	const agent = session(repo, "main", () => { throw new Error("branch unavailable"); });

	expect(await agent.call("read", { path: "a/x.ts" })).toBeUndefined();
	expect(await agent.write("a/notes.md")).toEqual(blockedBy(["a/AGENTS.md", "Nested rules"]));
	expect(agent.warnings).toEqual([]);
});

test("a retry and later edits pass; a sibling edit delivers only the new sibling rules", async () => {
	put("a/AGENTS.md", "Parent rules");
	put("a/b/AGENTS.md", "First sibling rules");
	put("a/c/AGENTS.md", "Second sibling rules");
	const agent = session(repo);

	expect(await agent.write("a/b/x.ts")).toEqual(blockedBy(["a/AGENTS.md", "Parent rules"], ["a/b/AGENTS.md", "First sibling rules"]));
	expect(await agent.write("a/b/x.ts")).toBeUndefined();
	expect(await agent.write("a/b/y.ts")).toBeUndefined();
	expect(await agent.write("a/c/z.ts")).toEqual(blockedBy(["a/c/AGENTS.md", "Second sibling rules"]));
});

test("a new file inherits rules from its nearest existing directory", async () => {
	put("a/AGENTS.md", "Existing directory rules");

	expect(await session(repo).write("a/new/deeper/x.ts")).toEqual(blockedBy(["a/AGENTS.md", "Existing directory rules"]));
});

test("targets outside Git, internal URLs, and read-only tool calls are not blocked", async () => {
	put("a/AGENTS.md", "Nested rules");
	put("local:/a/AGENTS.md", "Rules that would match a URL treated as a literal path");
	writeFileSync(join(temp, "AGENTS.md"), "Outside rules");
	const agent = session(repo);

	expect(await agent.write(join(temp, "outside.ts"))).toBeUndefined();
	expect(await agent.write("local://a/x.ts")).toBeUndefined();
	expect(await agent.call("read", { path: "a/x.ts" })).toBeUndefined();
	expect(await agent.write("a/x.ts")).toEqual(blockedBy(["a/AGENTS.md", "Nested rules"]));
});

test("multiple edit sections deliver the union of governing files", async () => {
	put("a/AGENTS.md", "Common rules");
	put("a/b/AGENTS.md", "First branch rules");
	put("a/c/AGENTS.md", "Second branch rules");
	const agent = session(repo);
	const input = { input: "*** Begin Patch\n[a/b/x.ts#ABCD]\nPUT 1.=1:\n+x\n[a/c/y.ts#1234]\nPUT 1.=1:\n+y\n*** End Patch\n" };

	expect(await agent.call("edit", input)).toEqual(
		blockedBy(["a/AGENTS.md", "Common rules"], ["a/b/AGENTS.md", "First branch rules"], ["a/c/AGENTS.md", "Second branch rules"]),
	);
	expect(await agent.call("edit", input)).toBeUndefined();
});

test("ast_edit explicit path arrays deliver rules for every target", async () => {
	put("a/AGENTS.md", "First directory rules");
	put("b/AGENTS.md", "Second directory rules");
	put("a/x.ts", "export const x = 1;\n");
	put("b/y.ts", "export const y = 1;\n");
	const agent = session(repo);
	const input = { paths: ["a/x.ts", join(repo, "b/y.ts")] };

	expect(await agent.call("ast_edit", input)).toEqual(blockedBy(["a/AGENTS.md", "First directory rules"], ["b/AGENTS.md", "Second directory rules"]));
	expect(await agent.call("ast_edit", input)).toBeUndefined();
});

test("two paths to the same rules file deliver it once by real path", async () => {
	put("a/AGENTS.md", "Shared rules");
	mkdirSync(join(repo, "b"));
	symlinkSync("../a/AGENTS.md", join(repo, "b/AGENTS.md"));
	const agent = session(repo);

	expect(await agent.call("ast_edit", { paths: ["b/x.ts", "a/y.ts"] })).toEqual(blockedBy(["b/AGENTS.md", "Shared rules"]));
	expect(await agent.write("a/y.ts")).toBeUndefined();
});

test("ast_edit bulk selectors deliver rules for the selector directory but do not expand it", async () => {
	put("a/AGENTS.md", "Directory rules");
	put("a/b/AGENTS.md", "Nested rules");
	put("a/b/x.ts", "export const x = 1;\n");
	put("c/AGENTS.md", "Glob prefix rules");
	put("c/d/AGENTS.md", "Glob descendant rules");
	put("c/d/y.ts", "export const y = 1;\n");
	const agent = session(repo);

	expect(await agent.call("ast_edit", { paths: ["a", "c/**/y.ts"] })).toEqual(
		blockedBy(["a/AGENTS.md", "Directory rules"], ["c/AGENTS.md", "Glob prefix rules"]),
	);
	expect(await agent.call("ast_edit", { paths: ["a/b/x.ts", "c/d/y.ts"] })).toEqual(
		blockedBy(["a/b/AGENTS.md", "Nested rules"], ["c/d/AGENTS.md", "Glob descendant rules"]),
	);
});

test("the first AST apply delivers rules for each actual preview path before the retry can apply", async () => {
	put("a/deep/AGENTS.md", "First deep rules");
	put("b/deep/AGENTS.md", "Second deep rules");
	put("a/deep/x.ts", "export const x = 1;\n");
	put("b/deep/y.ts", "export const y = 1;\n");
	const agent = session(repo);
	expect(await agent.call("ast_edit", { paths: ["a", "b"] })).toBeUndefined();
	await agent.result("ast_edit", { applied: false, cwd: join(repo, "a"), files: ["deep/x.ts", "../b/deep/y.ts"] });

	const input = { reason: "apply both rewrites" };
	expect(await agent.call("resolve", input)).toEqual(
		blockedBy(["a/deep/AGENTS.md", "First deep rules"], ["b/deep/AGENTS.md", "Second deep rules"]),
	);
	await agent.result("resolve");
	expect(await agent.call("resolve", input)).toBeUndefined();
});

test("discarding the newest AST preview leaves only the older preview's rules to deliver", async () => {
	put("a/deep/AGENTS.md", "Older preview rules");
	put("b/deep/AGENTS.md", "Discarded preview rules");
	const agent = session(repo);
	await agent.result("ast_edit", { applied: false, files: ["a/deep/x.ts"] });
	await agent.result("ast_edit", { applied: false, files: ["b/deep/y.ts"] });

	expect(await agent.call("reject", { reason: "discard the newest preview" })).toBeUndefined();
	await agent.result("reject", { action: "discard", sourceToolName: "ast_edit" });
	expect(await agent.call("resolve", { reason: "apply the older preview" })).toEqual(
		blockedBy(["a/deep/AGENTS.md", "Older preview rules"]),
	);
	await agent.result("resolve", { action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { applied: true, files: ["a/deep/x.ts"] } });
	expect(await agent.call("resolve", { reason: "nothing remains to apply" })).toBeUndefined();
});

test("a Bash resolve command delivers pending AST rules without blocking unrelated shell calls", async () => {
	put("a/deep/AGENTS.md", "Deep rules");
	const agent = session(repo);
	await agent.result("ast_edit", { applied: false, files: ["a/deep/x.ts"] });

	expect(await agent.call("bash", { command: "printf 'resolve is pending'" })).toBeUndefined();
	const input = { command: "resolve 'apply the preview'" };
	expect(await agent.call("bash", input)).toEqual(blockedBy(["a/deep/AGENTS.md", "Deep rules"]));
	expect(await agent.call("bash", input)).toBeUndefined();
});

test("a Bash resolve reported by both child and parent consumes only one preview", async () => {
	put("a/deep/AGENTS.md", "Older preview rules");
	put("b/deep/AGENTS.md", "Newest preview rules");
	const agent = session(repo);
	await agent.result("ast_edit", { applied: false, files: ["a/deep/x.ts"] });
	await agent.result("ast_edit", { applied: false, files: ["b/deep/y.ts"] });
	const input = { command: "resolve 'apply latest'" };
	expect(await agent.call("bash", input)).toEqual(blockedBy(["b/deep/AGENTS.md", "Newest preview rules"]));
	expect(await agent.call("bash", input)).toBeUndefined();

	const resolution = { action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { applied: true, files: ["b/deep/y.ts"] } } as const;
	await agent.result("resolve", resolution, { toolCallId: "outer:cmd:0", parentToolCallId: "outer" });
	await agent.result("bash", { toolCommands: [{ tool: "resolve", mode: "execute", exitCode: 0, inner: resolution }] }, { toolCallId: "outer" });

	expect(await agent.call("resolve", { reason: "apply older" })).toEqual(blockedBy(["a/deep/AGENTS.md", "Older preview rules"]));
});
