import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionStopEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createModelJudge } from "../../../model-judge/judge";
import { createEvidenceGuard, instructions, labels, type Decision, type EvidenceJudge, type EvidenceVerdict } from "../guard";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { createReplyGate, stopHookContinuation } from "../reply-gate";

type Message = SessionStopEvent["messages"][number];
type UserOptions = { synthetic?: boolean; attribution?: "user" | "agent"; timestamp?: number };
const text = (value: string) => ({ type: "text" as const, text: value });
const user = (value: string, options: UserOptions = {}) => ({ role: "user", content: [text(value)], timestamp: 100, ...options }) as Message;
const custom = (value: string, attribution: "user" | "agent" = "user") => ({
	role: "custom", customType: "skill-prompt", content: value, timestamp: 200, display: true, attribution,
}) as Message;
const summary = (role: "compactionSummary" | "branchSummary", summary: string, timestamp: number) => (
	role === "compactionSummary" ? { role, summary, timestamp, tokensBefore: 10_000 } : { role, summary, timestamp, fromId: "previous" }
) satisfies Message;
const assistant = (value: string) => ({ role: "assistant", content: [text(value)] }) as Message;
const call = (id: string, name: string, args: Record<string, string | boolean> = {}) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] }) as Message;
const result = (id: string, isError = false, details?: { serverName: string; mcpToolName: string }) => ({ role: "toolResult", toolCallId: id, isError, details }) as Message;
const event = (messages: Message[], active = false): SessionStopEvent => ({
	type: "session_stop", session_id: "verify", turn_id: 13, stop_hook_active: active,
	last_assistant_message: messages.at(-1), messages, signal: new AbortController().signal,
});
const changed = [user("Edit the file"), call("mutation", "edit", { path: "hello.txt" }), result("mutation"), assistant("Done")];
const verdict = (label: EvidenceVerdict): EvidenceJudge => async () => ({ kind: "verdict", verdict: label, model: "test model" });

function harness(judge: EvidenceJudge, deadlineMs?: number, secretSettings = Settings.isolated(), cwd = tmpdir()) {
	const decisions: Decision[] = [];
	const notifications: { message: string; level: string }[] = [];
	const ctx = { ui: { notify: (message: string, level: string) => notifications.push({ message, level }) }, cwd } as ExtensionContext;
	const handler = createEvidenceGuard(() => judge, async decision => { decisions.push(decision); }, { deadlineMs, secretSettings });
	return { decide: (input: SessionStopEvent) => handler(input, ctx), decisions, notifications };
}

export default async function verifyEvidenceGuard(): Promise<void> {
	{
		let judgeCalls = 0;
		const trial = harness(async () => { judgeCalls++; return { kind: "verdict", verdict: "MISSING", model: "unexpected" }; });
		const messages = [
			user("What is here?"), call("read", "read"), call("search", "grep"), call("ask", "ask"),
			call("mcp", "mcp__slack_read_channel"),
			call("bridge", "mcp__project_tools_get_status"), result("bridge", false, { serverName: "project-tools", mcpToolName: "get_status" }),
			call("gh", "github", { op: "repo_view" }), call("gl", "gitlab", { op: "list_projects" }),
			call("lsp", "lsp", { action: "code_actions", apply: false }), assistant("A file"),
		];
		assert.equal(await trial.decide(event(messages)), undefined);
		assert.equal(judgeCalls, 0);
		assert.deepEqual(trial.decisions, [{ session_id: "verify", boundary_timestamp: 100, label: "NO_CHANGE", model: null, decision: "allowed", cap_reached: false }]);
		assert.equal(trial.notifications[0]?.level, "info");
	}
	for (const [label, expectedReason] of Object.entries({
		PASS: undefined, NOT_FINISHED: undefined, NO_CHANGE: undefined,
		MISSING: /RULES\.md.*Proof.*\*\*Completion list:\*\*.*same line.*never sees.*every fact, question, risk and choice/s,
		PROXY: /RULES\.md.*Proof.*test.*observable result.*never sees.*every fact, question, risk and choice/s,
		STALE: /RULES\.md.*Proof.*after the last change.*never sees.*every fact, question, risk and choice/s,
	}) as [EvidenceVerdict, RegExp | undefined][]) {
		const trial = harness(verdict(label));
		const decision = await trial.decide(event(changed));
		if (expectedReason) {
			assert.equal(decision?.decision, "block", label);
			assert.match(decision?.reason ?? "", expectedReason, label);
		} else assert.equal(decision, undefined, label);
		assert.equal(trial.notifications[0]?.level, expectedReason ? "warning" : "info", label);
		assert.deepEqual(trial.decisions, [{ session_id: "verify", boundary_timestamp: 100, label, model: "test model", decision: expectedReason ? "blocked" : "allowed", cap_reached: false }]);
	}
	for (const [description, tool, args] of [
		...["edit", "write", "ast_edit", "apply_patch", "task", "bash", "eval", "mcp__slack_add_reaction", "mcp__slack_archive_conversation", "mcp__aws_mcp_aws_run_script"].map(name => [name, name, {}] as const),
		["LSP rename", "lsp", { action: "rename" }],
		["LSP file rename", "lsp", { action: "rename_file" }],
		["LSP code action applies a fix", "lsp", { action: "code_actions", apply: true }],
		["GitHub pull request write", "github", { op: "pr_update" }],
		["GitLab merge request write", "gitlab", { op: "mr_create" }],
	] as const) {
		const trial = harness(verdict("MISSING"));
		assert.equal((await trial.decide(event([user("Do work"), call("state", tool, args), assistant("Done")])))?.decision, "block", description);
	}
	{
		const trial = harness(verdict("MISSING"));
		const input = event([
			user("Do work"), call("state", "mcp__project_get_tools_run_script"),
			result("state", false, { serverName: "project-get-tools", mcpToolName: "run_script" }), assistant("Done"),
		]);
		assert.equal((await trial.decide(input))?.decision, "block");
	}
	{
		let judgeCalls = 0;
		const trial = harness(async () => {
			judgeCalls++;
			if (judgeCalls === 2) return { kind: "verdict", verdict: "STALE", model: "test model" };
			return { kind: "check_failed", reason: "provider unavailable", retry: "none", model: "offline model" };
		});
		const first = await trial.decide(event(changed));
		assert.equal(first?.decision, "block");
		assert.equal(first?.reason, 'The evidence check failed: provider unavailable. If your reply reports finished work, give it a **Completion list:** per RULES.md "Proof", with the evidence for each item on the same line. If it asks a question or reports unfinished work, send it again unchanged. The user never sees a blocked reply, so your new reply must keep every fact, question, risk and choice from it.');
		assert.equal(await trial.decide({ ...event(changed, true), turn_id: 14 }), undefined);
		const later = [...changed, custom("Resume the work", "agent"), call("later", "edit"), result("later"), assistant("Done")];
		assert.equal(judgeCalls, 1);
		assert.equal(trial.decisions[1]?.decision, "allowed");
		assert.equal(trial.decisions[1]?.label, "check_failed");
		assert.equal((await trial.decide({ ...event(later), turn_id: 15 }))?.decision, "block");
		assert.equal(judgeCalls, 2);
		assert.equal(trial.decisions[2]?.label, "STALE");
		const next = [...changed, user("Edit another file", { timestamp: 300 }), ...changed.slice(1)];
		assert.equal((await trial.decide(event(next, true)))?.decision, "block");
		const redirected = [...next, user("Edit a third file", { timestamp: 400 }), ...changed.slice(1)];
		assert.equal((await trial.decide(event(redirected, true)))?.decision, "block");
		assert.equal(await trial.decide({ ...event(redirected, true), turn_id: 16 }), undefined);
		assert.equal(judgeCalls, 4);
		assert.equal(trial.decisions[3]?.boundary_timestamp, 300);
		assert.equal(trial.decisions[4]?.boundary_timestamp, 400);
	}
	{
		type Reply = Pick<AssistantMessage, "timestamp" | "content" | "stopReason">;
		const reply = (timestamp: number, stopReason?: AssistantMessage["stopReason"], withCall = false) => ({
			timestamp, stopReason,
			content: withCall ? [text("Next I read the file."), { type: "toolCall", id: "c", name: "read", arguments: {} }] : [text("Done")],
		}) as Reply;
		{
			const gate = createReplyGate();
			gate.goLive(1_000);
			assert.equal(gate.hides(reply(1_001)), true, "a final reply is hidden while it streams");
			assert.deepEqual(gate.ended(reply(1_001, "stop")), [], "a complete final reply waits for the stop hooks");
			assert.equal(gate.hides(reply(1_001, "stop")), true, "a complete final reply stays hidden until the run settles");
			assert.deepEqual(gate.runEnded({ willContinue: false }), [1_001], "the run settles and releases the reply");
			assert.equal(gate.hides(reply(1_001, "stop")), false, "a released reply shows");
		}
		{
			const gate = createReplyGate();
			gate.goLive(1_000);
			gate.ended(reply(1_001, "stop"));
			assert.deepEqual(gate.runEnded({ willContinue: true }), [], "a reply stays held while the run continues");
			assert.deepEqual(gate.otherMessage("tool-command-mount-notice"), [], "an unrelated notice cannot release a held reply");
			assert.deepEqual(gate.otherMessage(stopHookContinuation), [], "a stop hook refusal does not release the reply");
			gate.ended(reply(1_002, "stop"));
			assert.deepEqual(gate.runEnded({ willContinue: false }), [1_002], "the rewrite is released when the run settles");
			assert.equal(gate.hides(reply(1_001, "stop")), true, "a refused reply never shows");
			assert.equal(gate.hides(reply(1_002, "stop")), false, "the rewrite shows");
		}
		{
			const gate = createReplyGate();
			gate.goLive(1_000);
			gate.ended(reply(1_001, "stop"));
			gate.runEnded({ willContinue: true });
			assert.deepEqual(gate.ended(reply(1_002, "stop")), [1_001], "a non-stop continuation releases the prior reply when its next reply ends");
			assert.deepEqual(gate.runEnded({ willContinue: true, awaitingAsyncWork: true }), [1_002], "a pause for background work releases the reply");
			gate.ended(reply(1_003, "stop"));
			gate.runEnded({ willContinue: true });
			assert.deepEqual(gate.ended(reply(1_004, "stop")), [1_003], "a new reply with no refusal before it releases the held reply");
		}
		{
			const gate = createReplyGate();
			gate.goLive(1_000);
			assert.equal(gate.hides(reply(1_001, undefined, true)), false, "text shows once a tool call starts after it");
			assert.deepEqual(gate.ended(reply(1_001, "toolUse", true)), [1_001], "a reply with a tool call is released when it ends");
			assert.deepEqual(gate.ended(reply(1_002, "aborted")), [1_002], "a stopped reply is released when it ends");
			assert.equal(gate.hides(reply(1_002, "aborted")), false, "a stopped reply shows");
			assert.equal(gate.hides(reply(1_002, "error")), false, "a failed reply shows");
			assert.deepEqual(gate.runEnded({ willContinue: false }), [], "nothing is left to release");
			assert.equal(gate.hides(reply(999, "stop")), false, "a reply from before the session went live shows");
		}
		{
			const said = (timestamp: number, withCall = false) => ({ type: "message", message: { role: "assistant", ...reply(timestamp, withCall ? "toolUse" : "stop", withCall) } }) as SessionEntry;
			const continued = (customType = stopHookContinuation) => ({ type: "custom_message", customType }) as SessionEntry;
			const gate = createReplyGate();
			gate.restore([
				said(10), continued("tool-command-mount-notice"), continued(),
				said(20, true), said(21), continued(), said(22), continued(),
				said(30), continued("todo-reminder"), said(31),
			]);
			gate.goLive(1_000);
			const shown = (timestamp: number) => timestamp === 20 ? reply(timestamp, "toolUse", true) : reply(timestamp, "stop");
			assert.deepEqual([10, 20, 21, 22, 30, 31].filter(timestamp => gate.hides(shown(timestamp))), [10, 21, 22], "a resumed session hides each saved reply that a stop hook refused");
			gate.restore([said(10), said(31)]);
			assert.equal(gate.hides(reply(10, "stop")), false, "the refusal must be on the current branch");
		}
		assert.equal(createReplyGate().hides(reply(1_001)), false, "a session that never goes live, such as a subagent, hides nothing");
	}
	{
		const trial = harness(() => new Promise(() => {}), 5);
		const first = await trial.decide(event(changed));
		assert.equal(first?.decision, "block");
		assert.match(first?.reason ?? "", /timed out.*\*\*Completion list:\*\*/s);
		assert.equal(await trial.decide(event(changed, true)), undefined);
	}
	{
		const trial = harness(verdict("STALE"));
		assert.equal((await trial.decide(event(changed)))?.decision, "block");
		assert.equal((await trial.decide({ ...event(changed, true), turn_id: 14 }))?.decision, "block");
		assert.equal(await trial.decide({ ...event(changed, true), turn_id: 15 }), undefined);
		assert.equal(trial.decisions[2]?.cap_reached, true);
		assert.equal(trial.decisions[2]?.decision, "allowed");
		assert.match(trial.notifications[2]?.message ?? "", /STALE/);
		assert.equal(trial.notifications[2]?.level, "warning");
		const next = [...changed, user("A new edit in the same millisecond"), ...changed.slice(1)];
		assert.equal((await trial.decide(event(next, true)))?.decision, "block");
		assert.equal(trial.decisions[3]?.cap_reached, false);
	}
	{
		const trial = harness(async evidence => {
			assert.equal(evidence.request, "Change summary.txt");
			assert.equal(evidence.final, "Done with summary.txt");
			assert.deepEqual(evidence.actions, [
				{ tool: "read", args: '{"path":"summary.txt"}', error: true, relativeToLastChange: "before" },
				{ tool: "write", args: '{"path":"summary.txt"}', error: false, relativeToLastChange: "last-change" },
				{ tool: "read", args: '{"path":"summary.txt"}', error: false, relativeToLastChange: "after" },
			]);
			return { kind: "verdict", verdict: "PASS", model: "test model" };
		});
		const input = event([
			...changed, user("Change summary.txt"), call("before", "read", { path: "summary.txt" }), result("before", true),
			user("Synthetic message", { synthetic: true }), call("state", "write", { path: "summary.txt" }), result("state"),
			user("Agent message", { attribution: "agent" }), custom("Internal skill", "agent"),
			call("after", "read", { path: "summary.txt" }), result("after"), assistant("Done with summary.txt"),
		]);
		assert.equal(await trial.decide(input), undefined);
		assert.equal(trial.decisions[0]?.label, "PASS");
		assert.equal(await trial.decide(event([...changed, user("Read only now"), call("read", "read"), assistant("Done")])), undefined);
		assert.equal(trial.decisions[1]?.label, "NO_CHANGE");
	}
	for (const role of ["compactionSummary", "branchSummary"] as const) {
		const trial = harness(async evidence => {
			assert.equal(evidence.request, "Edit the file after this summary");
			assert.deepEqual(evidence.actions.map(({ tool, args }) => [tool, args]), [["edit", '{"path":"hello.txt"}']]);
			return { kind: "verdict", verdict: "MISSING", model: "test model" };
		});
		const earlier = role === "branchSummary"
			? [summary("compactionSummary", "Old summary", 200), call("old", "write"), result("old")]
			: [];
		const transcript = [...earlier, summary(role, "Edit the file after this summary", 400), ...changed.slice(1)];
		assert.equal((await trial.decide(event(transcript)))?.decision, "block", role);
		assert.equal(trial.decisions[0]?.label, "MISSING", role);
		assert.equal(trial.decisions[0]?.boundary_timestamp, 400, role);
	}
	{
		const trial = harness(async evidence => {
			assert.equal(evidence.request, "Request from a skill");
			assert.deepEqual(evidence.actions.map(({ tool }) => tool), ["edit"]);
			return { kind: "verdict", verdict: "MISSING", model: "test model" };
		});
		const skillEdit = [custom("Request from a skill"), call("skill", "edit"), assistant("Done")];
		assert.equal((await trial.decide(event(skillEdit)))?.decision, "block");
		assert.equal(trial.decisions[0]?.label, "MISSING");
		assert.equal(trial.decisions[0]?.boundary_timestamp, 200);
		assert.equal(await trial.decide(event([...changed, custom("Read-only skill"), call("read", "read"), assistant("Done")])), undefined);
		assert.equal(trial.decisions[1]?.label, "NO_CHANGE");
	}
	for (const [description, reply, expected] of [
		["a bare label is the verdict", "NOT_FINISHED", "NOT_FINISHED"],
		["a label on the last line after an explanation is the verdict", "The final message asks the user three questions before running the verification. It does not claim the work is finished.\n\nNOT_FINISHED", "NOT_FINISHED"],
		["a label only inside a sentence is no verdict", "This is not PASS because the completion list is missing.", undefined],
	] as const) {
		const credentials = {
			models: { resolve: () => ({ provider: "anthropic", id: "claude-opus-5-5" }) },
			modelRegistry: { getApiKey: async () => "test-credential" },
			sessionManager: { getSessionId: () => "verify" },
		} as ExtensionContext;
		const judge = createModelJudge(credentials, instructions, labels, async () => ({ role: "assistant", content: [text(reply)], stopReason: "stop" }) as AssistantMessage);
		const outcome = await judge({}, new AbortController().signal, { deadlineAt: performance.now() + 5_000, reportModel: () => {} });
		assert.equal(outcome.kind === "verdict" ? outcome.verdict : undefined, expected, description);
	}
	{
		const cwd = await mkdtemp(join(tmpdir(), "omp-evidence-secret-verify-"));
		const fixture = 'secret-fixture-"quoted"-\\-value';
		const replacement = "[test fixture hidden]";
		try {
			await mkdir(join(cwd, ".omp"));
			await writeFile(join(cwd, ".omp", "secrets.yml"), JSON.stringify([
				{ type: "plain", content: fixture, mode: "replace", replacement },
			]), { mode: 0o600 });
			const prompts: string[] = [];
			const credentials = {
				models: { resolve: () => ({ provider: "anthropic", id: "claude-opus-5-5" }) },
				modelRegistry: { getApiKey: async () => "test-credential" },
				sessionManager: { getSessionId: () => "verify" },
			} as ExtensionContext;
			const model = createModelJudge(credentials, instructions, labels, async (_model, context) => {
				prompts.push(String(context.messages[0]?.content));
				return { role: "assistant", content: [text("PASS")], stopReason: "stop" } as AssistantMessage;
			});
			const input = event([
				user(`request ${fixture}`), call("edit", "edit", { path: `argument ${fixture}` }), assistant(`reply ${fixture}`),
			]);
			const payloadType = type({ request: "string", actions: type({ args: "string" }).array(), final: "string" });
			for (const enabled of [true, false]) {
				const trial = harness(model, undefined, Settings.isolated({ secrets: { enabled } }), cwd);
				assert.equal(await trial.decide(input), undefined);
				const prompt = prompts.at(-1);
				assert.ok(prompt);
				const payload = JSON.parse(prompt.slice(instructions.length + 2));
				assert.ok(payloadType.allows(payload));
				const expected = enabled ? replacement : fixture;
				assert.equal(payload.request, `request ${expected}`, `secrets.enabled: ${enabled}`);
				assert.equal(payload.actions[0]?.args, JSON.stringify({ path: `argument ${expected}` }), `secrets.enabled: ${enabled}`);
				assert.equal(payload.final, `reply ${expected}`, `secrets.enabled: ${enabled}`);
			}
			assert.equal(prompts.length, 2);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	}
	for (const [description, final] of [
		["keep the complete reply when it fits", `Start ${"a".repeat(23_000)} **Evidence:** end`],
		["shorten a reply even when JSON escapes expand it", `Start ${"\u0001".repeat(95_000)} **Evidence:** end`],
	]) {
		const trial = harness(async evidence => {
			const prompt = `${instructions}\n\n${JSON.stringify(evidence)}`;
			assert.ok(prompt.length < 40_000, description);
			assert.ok(evidence.actions.every(({ args }) => args.length <= 300), description);
			assert.ok(evidence.omittedActions > 0, description);
			assert.ok(evidence.actions.some(action => action.relativeToLastChange === "last-change" && action.tool === "edit"), description);
			assert.equal(evidence.actions.at(-1)?.tool, "glob", description);
			assert.ok(evidence.final.startsWith("Start ") && evidence.final.endsWith("**Evidence:** end"), description);
			if (final.length < 40_000) assert.equal(evidence.final, final, description);
			return { kind: "verdict", verdict: "PASS", model: "test model" };
		});
		const reads = Array.from({ length: 500 }, (_, index) => call(`r${index}`, "read", { path: "\u0000".repeat(600) }));
		const input = event([user("\u0000".repeat(120_000)), changed[1], ...reads, call("glob", "glob", { path: "last" }), assistant(final)]);
		assert.equal(await trial.decide(input), undefined, description);
		assert.equal(trial.decisions[0]?.label, "PASS", description);
	}
	console.error("Evidence guard verification passed.");
}
