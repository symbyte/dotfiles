import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { TodoBackendChange } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { createBlockerBackend, type Judge, type JudgeResult, type JudgeVerdict } from "../guard";
import { blockerJudge } from "../index";

type Task = TodoBackendChange["previous"][number]["tasks"][number];
const license = "🔴 Blocker for Steven: Which license? Blocks: Publish the package";
const migration = "🔴 Blocker for Steven: When do we migrate? Blocks: Run the migration";
const ticketWait = "⏸ Waiting on ENG-6062: the per-group carrier choice merges. Blocks: Build the dismiss pop-up";
const replyWait = "⏸ Waiting on Daniel: his reply on the card text. Blocks: Write the card text";
const task = (content: string, status: Task["status"] = "pending"): Task => ({ content, status });
const phases = (...tasks: Task[]): TodoBackendChange["previous"] => [{ name: "Work", tasks }];
const verdict = (value: JudgeVerdict, model = "Opus 5.5"): JudgeResult => ({ kind: "verdict", verdict: value, model });
const failed = (reason: string, retryable = false): JudgeResult => ({ kind: "check_failed", reason, retry: retryable ? "same-model" : "none" });
const remove: TodoBackendChange = { op: "rm", previous: phases(task(license)), next: phases() };

function snapshot(tasks: Task[], op = "init", isError = false): SessionEntry {
	return { type: "message", message: { role: "toolResult", toolName: "todo", isError, details: { op, phases: phases(...tasks) } } } as SessionEntry;
}

function manual(...tasks: Task[]): SessionEntry {
	return { type: "custom", customType: "user_todo_edit", data: { phases: phases(...tasks) } } as SessionEntry;
}

function user(content: string, options: { synthetic?: boolean; attribution?: "agent" | "user" } = {}): SessionEntry {
	return { type: "message", message: { role: "user", content: [{ type: "text", text: content }], ...options } } as SessionEntry;
}

function ask(answer: string, timedOut = false, isError = false): SessionEntry {
	return { type: "message", message: { role: "toolResult", toolName: "ask", isError, details: { answers: [{ name: "license", question: "Which license?", answer }], timedOut } } } as SessionEntry;
}

function skill(args: string, attribution: "user" | "agent"): SessionEntry {
	return { type: "custom_message", customType: "skill-prompt", attribution, content: "Expanded skill body, not written by Steven", details: { args } } as SessionEntry;
}

const quotaMessage = `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit. Please try again later."},"request_id":"req_011Chda6GP9jDyZiu6nnWEq3"} retry-after-ms=4819000`;
const quotaError = {
	role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5",
	stopReason: "error", errorStatus: 429, errorMessage: quotaMessage,
} as AssistantMessage;

function fallbackTrial(respond: (provider: string) => AssistantMessage | Promise<AssistantMessage>, timing: { beforeFallback?: number; afterFallbackCredentials?: number } = {}) {
	const calls: { provider: string; id: string; effort: string | undefined }[] = [];
	const prompts: (Context["messages"][number]["content"] | undefined)[] = [];
	const requestSignals: (AbortSignal | undefined)[] = [];
	const credentialCalls: string[] = [];
	let sharedSignal: AbortSignal | undefined;
	let budgetForTrial: Parameters<Judge>[2];
	const context = {
		models: { resolve: (selector: string) => {
			const [provider, id] = selector.split("/");
			return { provider, id, api: provider === "anthropic" ? "anthropic-messages" : "openai-codex-responses" };
		} },
		modelRegistry: { getApiKey: async ({ provider }: { provider: string }) => {
			credentialCalls.push(provider);
			if (provider === "openai-codex" && timing.afterFallbackCredentials !== undefined) {
				budgetForTrial.deadlineAt = performance.now() + timing.afterFallbackCredentials;
			}
			return "test-key";
		} },
		sessionManager: { getSessionId: () => "verify" },
	} as ExtensionContext;
	const judge = blockerJudge(context, async (model, request, options) => {
		calls.push({ provider: model.provider, id: model.id, effort: options?.reasoning });
		prompts.push(request.messages[0]?.content);
		requestSignals.push(options?.signal);
		return structuredClone(await respond(model.provider));
	});
	const app = harness([snapshot([task(license)]), user("MIT")], (evidence, signal, budget) => {
		sharedSignal = signal;
		budgetForTrial = timing.beforeFallback === undefined ? budget : { ...budget, deadlineAt: performance.now() + timing.beforeFallback };
		return judge(evidence, signal, budgetForTrial);
	});
	return { ...app, modelCalls: calls, credentialCalls, prompts, requestSignals, get sharedSignal() { return sharedSignal; } };
}

const solAccepted = { role: "assistant", content: [{ type: "text", text: "ANSWERED" }], stopReason: "stop" } as AssistantMessage;

function harness(branch: SessionEntry[], judge: Judge = async () => verdict("ANSWERED")) {
	const calls: Parameters<Judge>[0][] = [];
	const notices: Parameters<ExtensionContext["ui"]["notify"]>[] = [];
	const context = {
		sessionManager: { getBranch: () => branch },
		ui: { notify: (...args: Parameters<ExtensionContext["ui"]["notify"]>) => notices.push(args) },
	} satisfies { sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch">; ui: Pick<ExtensionContext["ui"], "notify"> };
	const { apply } = createBlockerBackend(() => (evidence, signal, budget) => {
		calls.push(evidence);
		return judge(evidence, signal, budget);
	}, join(tmpdir(), "blocker-guard-unused"));
	assert.ok(apply);
	return { apply: (change: TodoBackendChange) => apply(change, context as ExtensionContext), notices, calls };
}

async function expectPrefixRefusal(content: string, change: TodoBackendChange = { op: "append", previous: phases(), next: phases(task(content, "in_progress")) }) {
	const app = harness([snapshot(change.previous[0].tasks), user("Use MIT")]);
	const result = await app.apply(change);
	assert.deepEqual(app.calls, [], "The prefix check must run before the judge");
	assert.equal(result?.block, true, `Refuse the malformed task: ${content}`);
	assert.ok(result?.reason?.includes(`“${content}”`), "The refusal quotes the task");
	assert.ok(result?.reason?.includes("🔴 Blocker for Steven: <question>. Blocks: <exact text of the blocked task>"), "The refusal provides the rewrite format");
	assert.ok(result?.reason?.includes("⏸ Waiting on <who>: <what you wait for>. Blocks: <exact text of the blocked task>"), "The refusal provides the format for a wait on someone else");
	assert.ok(result?.reason?.includes("If it waits on nobody"), "The refusal explains how to write a task that waits on nobody");
}

const cases = {
	async prefixMissingEmoji() {
		await expectPrefixRefusal("Blocker for Steven: X");
	},
	async prefixIncorrect() {
		await expectPrefixRefusal("🔴 blocker: X");
		await expectPrefixRefusal("🔴 blocker for Steven: X");
	},
	async prefixProse() {
		const app = harness([]);
		const plain = [
			"Fix the build blocker in CI", "List the BLOCKERS.",
			"Accept external waits and mirror open blockers in blocker-guard",
			"Batch blocker lookup into the view query in next",
			"Design the evidence hook: session_stop gate plus a blocker-guard style model judge",
			"Recover the pre-edit Blockers bullets from the 2026-12-09 session transcript",
			"Review the subagent's Blockers-rule edit to the codenta-daily-status skill",
		];
		const result = await app.apply({ op: "init", previous: phases(), next: phases(...plain.map(content => task(content))) });
		assert.equal(result?.block, undefined, "A plain task may name blockers in its text");
	},
	async kindTags() {
		for (const content of [
			"Wait for Daniel's reply", "Waiting on ENG-6062 to merge", "Blocked on the deploy", "Ask Steven which license",
			"Question for Steven: which license?", "🔴 Blocker for Steven: Which license?",
			"⏸ Waiting on Daniel: his reply", "📌 Pin the release notes",
		]) await expectPrefixRefusal(content);
	},
	async prefixChanged() {
		const content = "Blocker for Steven: X";
		await expectPrefixRefusal(content, { op: "init", previous: phases(task("Check the build", "in_progress")), next: phases(task(content, "in_progress")) });
	},
	async prefixAllowsValidText() {
		const app = harness([]);
		const result = await app.apply({
			op: "init", previous: phases(),
			next: phases(task("Unblocked the deploy", "in_progress"), task("Audit the adblocker"), task("Check éblocker"), task(license)),
		});
		assert.notEqual(result?.block, true, "Allow the exact prefix and text without a whole word match");
		assert.deepEqual(app.calls, [], "Valid new tasks do not call the judge");
	},
	async prefixLegacyText() {
		const legacy = "Fix the build blocker in CI";
		const previous = phases(task("Check the runner", "in_progress"), task(legacy));
		const app = harness([snapshot(previous[0].tasks)]);
		for (const change of [
			{ op: "append", previous, next: phases(...previous[0].tasks, task("Update CI")) },
			{ op: "done", previous, next: phases(task("Check the runner", "completed"), task(legacy, "in_progress")) },
			{ op: "init", previous, next: [{ name: "Later", tasks: [task(legacy, "in_progress")] }] },
		] satisfies TodoBackendChange[]) {
			assert.notEqual((await app.apply(change))?.block, true, `Legacy text must not block ${change.op}`);
		}
		assert.deepEqual(app.calls, [], "Existing malformed text does not call the judge");
	},
	async prefixBeforeJudge() {
		const content = "Blocker for Steven: X";
		await expectPrefixRefusal(content, { ...remove, op: "init", next: phases(task(content, "in_progress")) });
	},
	async fallbackVerdict() {
		const app = fallbackTrial(provider => provider === "anthropic" ? quotaError : solAccepted);
		assert.notEqual((await app.apply(remove))?.block, true, "Sol's verdict permits closure after the confirmed Opus quota error");
		assert.deepEqual(app.modelCalls, [
			{ provider: "anthropic", id: "claude-opus-5-5", effort: "low" },
			{ provider: "openai-codex", id: "gpt-6.2-sol", effort: "low" },
		]);
		assert.ok(app.prompts[0], "Opus receives a prompt");
		assert.equal(app.prompts[1], app.prompts[0], "Sol gets the byte-identical judge prompt");
		assert.match(app.notices[0]?.[0] ?? "", /GPT-6\.2 Sol.*answered|answered.*GPT-6\.2 Sol/);
	},
	async fallbackRefusalVerdict() {
		const app = fallbackTrial(provider => provider === "anthropic" ? quotaError : {
			...solAccepted, content: [{ type: "text", text: "NOT_ANSWERED" }],
		});
		const result = await app.apply(remove);
		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /GPT-6\.2 Sol.*still unanswered/);
		assert.match(app.notices[0]?.[0] ?? "", /GPT-6\.2 Sol.*still unanswered/);
	},
	async fallbackQuotaMetadata() {
		const withRetryAfter = quotaMessage.replace("retry-after-ms=4819000", "retry-after-ms=1529000");
		const withRequestId = quotaMessage.replace("req_011Chda6GP9jDyZiu6nnWEq3", "req_011Chda6GP9jD503nnWEq3");
		for (const [name, errorMessage] of [
			["retry after 1529 seconds", withRetryAfter],
			["request ID containing 503", withRequestId],
			["both", withRetryAfter.replace("req_011Chda6GP9jDyZiu6nnWEq3", "req_011Chda6GP9jD503nnWEq3")],
		]) {
			const app = fallbackTrial(provider => provider === "anthropic" ? { ...quotaError, errorMessage } : solAccepted);
			assert.notEqual((await app.apply(remove))?.block, true, `Quota metadata must not block fallback: ${name}`);
			assert.deepEqual(app.modelCalls.map(call => call.provider), ["anthropic", "openai-codex"]);
		}
	},
	async fallbackOtherError() {
		for (const error of [
			{ ...quotaError, errorStatus: 529, errorId: undefined, errorMessage: "Service overloaded" },
			{ ...quotaError, errorId: undefined, errorMessage: "Too Many Requests" },
			{ ...quotaError, errorId: 659456, errorMessage: "429 status code (no body)" },
			{ ...quotaError, errorStatus: 503, errorMessage: `503 {"type":"error","error":{"type":"api_error","message":"Could not load quota information."}}` },
		]) {
			const app = fallbackTrial(provider => provider === "anthropic" ? error : solAccepted);
			const result = await app.apply(remove);
			assert.equal(result?.block, true);
			assert.ok(app.modelCalls.length > 0 && app.modelCalls.every(call => call.provider === "anthropic"), "A non-quota Opus failure must not call GPT");
			assert.match(result?.reason ?? "", /Opus 5\.5/, "A refusal names the Opus judge");
		}
	},
	async fallbackBudget() {
		const app = fallbackTrial(provider => provider === "anthropic" ? quotaError : solAccepted, { beforeFallback: 3_500 });
		const result = await app.apply(remove);
		assert.equal(result?.block, true);
		assert.deepEqual(app.modelCalls.map(call => call.provider), ["anthropic"], "No GPT request or Opus retry without enough time to fall back");
		assert.deepEqual(app.credentialCalls, ["anthropic"], "Do not resolve Sol credentials if the fallback cannot fit");
		assert.match(result?.reason ?? "", /not enough time.*GPT-6\.2 Sol/i);
	},
	async fallbackCredentialBudget() {
		const app = fallbackTrial(provider => provider === "anthropic" ? quotaError : solAccepted, { afterFallbackCredentials: 3_500 });
		const result = await app.apply(remove);
		assert.equal(result?.block, true, "Sol may not start after its credential lookup spends the budget");
		assert.deepEqual(app.credentialCalls, ["anthropic", "openai-codex"]);
		assert.deepEqual(app.modelCalls.map(call => call.provider), ["anthropic"]);
		assert.match(result?.reason ?? "", /not enough time.*GPT-6\.2 Sol/i);
	},
	async fallbackFailed() {
		const app = fallbackTrial(provider => provider === "anthropic" ? quotaError : { ...solAccepted, content: [], stopReason: "error", errorStatus: 503, errorMessage: "Fallback provider unavailable" });
		const result = await app.apply(remove);
		assert.equal(result?.block, true);
		assert.deepEqual(app.modelCalls.map(call => call.provider), ["anthropic", "openai-codex"], "A failed fallback must not retry the model chain");
		assert.match(result?.reason ?? "", /GPT-6\.2 Sol.*Fallback provider unavailable/);
	},
	async closures() {
		const closes = [
			{ name: "done completes the blocker", op: "done", next: phases(task(license, "completed")) },
			{ name: "drop abandons the blocker", op: "drop", next: phases(task(license, "abandoned")) },
			{ name: "rm removes the blocker", op: "rm", next: phases() },
			{ name: "init omits the blocker", op: "init", next: phases(task("Replacement")) },
		] as const;
		for (const status of ["pending", "in_progress"] as const) {
			const previous = phases(task(license, status));
			for (const { name, op, next } of closes) {
				const app = harness([snapshot(previous[0].tasks), user("Continue other work")], async () => verdict("NOT_ANSWERED"));
				const result = await app.apply({ op, previous, next });
				assert.equal(result?.block, true, `${name} (${status})`);
				assert.match(result?.reason ?? "", /Which license\?.*keep it open and ask Steven/i, name);
				assert.match(app.notices[0]?.[0] ?? "", /Which license\?/);
				assert.equal(app.notices[0]?.[1], "warning");
				assert.equal(app.calls.length, 1);
			}
			for (const value of ["ANSWERED", "DISMISSED"] as const) {
				const app = harness([snapshot(previous[0].tasks), user(value === "ANSWERED" ? "MIT" : "No license needed")], async () => verdict(value));
				assert.notEqual((await app.apply({ op: "done", previous, next: phases(task(license, "completed")) }))?.block, true, `${value} permits closure (${status})`);
				assert.match(app.notices[0]?.[0] ?? "", value === "ANSWERED" ? /answered/i : /dismissed/i);
				assert.equal(app.notices[0]?.[1], "info");
			}
		}
		const unrelated = harness([]);
		assert.notEqual((await unrelated.apply({ op: "done", previous: phases(task(license), task("Regular")), next: phases(task(license), task("Regular", "completed")) }))?.block, true);
		assert.deepEqual(unrelated.notices, []);
		assert.deepEqual(unrelated.calls, [], "An ordinary change does not call the judge");
		const moved = harness([]);
		assert.notEqual((await moved.apply({ op: "init", previous: phases(task(license, "in_progress")), next: [{ name: "Moved", tasks: [task(license)] }] }))?.block, true);
		assert.deepEqual(moved.calls, [], "Moving an open blocker leaves the guard idle");
	},
	async waitFormat() {
		const app = harness([]);
		const result = await app.apply({ op: "append", previous: phases(), next: phases(task(ticketWait), task(replyWait)) });
		assert.notEqual(result?.block, true, "A wait on someone else in the right form is accepted");
		assert.deepEqual(app.calls, [], "A new wait does not call the judge");
		await expectPrefixRefusal("⏸ Waiting on ENG-6062 to merge");
		await expectPrefixRefusal("⏸ waiting for Daniel: his reply");
	},
	async waitCloses() {
		const closes = [
			{ op: "done", next: phases(task(ticketWait, "completed")) },
			{ op: "drop", next: phases(task(ticketWait, "abandoned")) },
			{ op: "rm", next: phases() },
		] as const;
		for (const { op, next } of closes) {
			const app = harness([snapshot([task(ticketWait)])], async () => verdict("NOT_ANSWERED"));
			const result = await app.apply({ op, previous: phases(task(ticketWait)), next });
			assert.notEqual(result?.block, true, `${op} closes a wait on someone else without an answer from Steven`);
			assert.deepEqual(app.calls, [], `${op} of a wait does not call the judge`);
		}
	},
	async waitRelabel() {
		const relabeled = "⏸ Waiting on Legal: Which license?. Blocks: Publish";
		const app = harness([snapshot([task(license)]), user("Continue other work")], async () => verdict("NOT_ANSWERED"));
		const result = await app.apply({ op: "init", previous: phases(task(license)), next: phases(task(relabeled)) });
		assert.equal(result?.block, true, "Turning a question for Steven into a wait on someone else still needs his answer");
		assert.match(result?.reason ?? "", /Which license\?.*still unanswered/);
	},
	async mirror() {
		const dir = await mkdtemp(join(tmpdir(), "blocker-guard-mirror-"));
		try {
			const backend = createBlockerBackend(() => async () => verdict("ANSWERED"), dir);
			const context = { sessionManager: { getSessionId: () => "01a2-session" } } as ExtensionContext;
			const file = join(dir, "01a2-session.json");
			const before = new Date().toISOString();
			await backend.replace([
				{ name: "Work", tasks: [task(license), task(ticketWait, "in_progress"), task("Regular")] },
				{ name: "Later", tasks: [task(replyWait, "completed"), task(migration, "abandoned")] },
			], context);
			const first = JSON.parse(await readFile(file, "utf8"));
			const since = first.others[0]?.since;
			assert.deepEqual(first, { steven: [license], others: [{ on: "ENG-6062", item: ticketWait, since }] }, "Only open blockers and waits are mirrored, each in its kind");
			assert.ok(since >= before && since <= new Date().toISOString(), "A new wait records when it started");
			await Bun.sleep(5);
			await backend.replace(phases(task(ticketWait, "in_progress"), task(replyWait)), context);
			const second = JSON.parse(await readFile(file, "utf8"));
			assert.equal(second.others[0].since, since, "A wait keeps its start time while it stays open");
			assert.ok(second.others[1].since > since, "A wait added later gets its own start time");
			await backend.replace(phases(task(ticketWait, "completed"), task(replyWait, "completed")), context);
			assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { steven: [], others: [] }, "Closing the last wait empties the mirror");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
	async history() {
		const app = harness([
			user("MIT is fine before the question exists"), snapshot([task(license)]), user("Use MIT"),
			snapshot([task(license, "completed")], "done", true), user("GPL", { attribution: "agent" }), user("GPL", { synthetic: true }),
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Assistant suggests GPL" }] } } as SessionEntry,
			{ type: "message", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "Tool suggests GPL" }] } } as SessionEntry,
			snapshot([], "view"), user("Also update the README"),
		], async ({ messages }) => verdict(messages.join("|") === "Use MIT|Also update the README" ? "ANSWERED" : "NOT_ANSWERED"));
		assert.notEqual((await app.apply(remove))?.block, true, "Assistant text and non-ask tool output are excluded");
		assert.deepEqual(app.calls, [{ question: "Which license? Blocks: Publish the package", messages: ["Use MIT", "Also update the README"] }]);
		assert.equal(app.notices[0]?.[1], "info");
	},
	async reopened() {
		for (const status of [undefined, "completed", "abandoned"] as const) {
			const app = harness([
				snapshot([task(license)]), user("MIT was the answer to the old task"),
				status ? snapshot([task(license, status)], status === "completed" ? "done" : "drop") : manual(),
				manual(task(license)), user("Continue other work"),
			], async ({ messages }) => verdict(messages.some(text => text.includes("MIT")) ? "ANSWERED" : "NOT_ANSWERED"));
			assert.equal((await app.apply(remove))?.block, true, `A blocker reopened after ${status ?? "removal"} must not borrow its old answer`);
			assert.deepEqual(app.calls, [{ question: "Which license? Blocks: Publish the package", messages: ["Continue other work"] }]);
		}
	},
	async channels() {
		const app = harness([snapshot([task(license)]), ask("GPL from timeout", true), ask("GPL from failed tool", false, true), ask("   "), ask("Yes"), skill("agent argument", "agent"), skill("", "user"), skill("Choose MIT", "user")]);
		assert.notEqual((await app.apply(remove))?.block, true);
		assert.deepEqual(app.calls, [{ question: "Which license? Blocks: Publish the package", messages: ["Ask form question: Which license?\nSteven’s answer: Yes", "Choose MIT"] }], "Only submitted ask answers and user skill arguments count");
	},
	async batch() {
		const app = harness([snapshot([task(license)]), user("MIT"), snapshot([task(license), task(migration)], "append"), user("Not sure when yet")], async ({ question, messages }) => {
			if (question === "Which license? Blocks: Publish the package") return messages.includes("MIT") ? verdict("ANSWERED") : failed("The first reply was left out");
			return messages.includes("MIT") ? failed("The second blocker saw an old reply") : verdict("NOT_ANSWERED");
		});
		const both = await app.apply({ op: "drop", previous: phases(task(license), task(migration)), next: phases(task(license, "abandoned"), task(migration, "abandoned")) });
		assert.equal(both?.block, true);
		assert.match(both?.reason ?? "", /When do we migrate\?.*ask Steven/i);
		assert.equal(app.notices.length, 1, "A refused batch must not announce any allowed closes");
	},
	async missing() {
		const app = harness([user("MIT from a branch with no creation evidence")]);
		const result = await app.apply(remove);
		assert.deepEqual(app.calls, [], "No creation point: no judge call");
		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /check failed.*Which license\?/i);
	},
	async duplicate() {
		const app = harness([snapshot([task(license), task(license)]), user("MIT")]);
		const result = await app.apply({ op: "rm", previous: phases(task(license), task(license)), next: phases(task(license)) });
		assert.deepEqual(app.calls, [], "Duplicate blocker text: no judge call");
		assert.equal(result?.block, true, "Removing one of two matching blockers is still a close");
	},
	async unanswered() {
		const app = harness([snapshot([task(license)]), ask("A default answer", true)]);
		const result = await app.apply(remove);
		assert.deepEqual(app.calls, [], "No reply since creation: no judge call");
		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /still unanswered/i);
	},
	async failures() {
		const branch = [snapshot([task(license)]), user("MIT")];
		for (const judge of [async () => { throw new Error("Provider unavailable"); }, async () => failed("Provider unavailable")]) {
			const app = harness(branch, judge);
			const result = await app.apply(remove);
			assert.equal(result?.block, true);
			assert.match(result?.reason ?? "", /check failed.*Which license\?.*Provider unavailable/i);
			assert.equal(app.notices[0]?.[1], "warning");
		}
		let attempts = 0;
		const recovered = harness(branch, async () => ++attempts === 1 ? failed("Provider overloaded", true) : verdict("ANSWERED"));
		assert.notEqual((await recovered.apply(remove))?.block, true, "A successful retry permits closure");
		assert.equal(recovered.calls.length, 2);
		const exhausted = harness(branch, async () => failed("Rate limit", true));
		assert.match((await exhausted.apply(remove))?.reason ?? "", /check failed.*Rate limit/i);
		assert.equal(exhausted.calls.length, 2, "A failed retry cannot start another request");
	},
	async deadline() {
		const app = fallbackTrial(provider => provider === "anthropic" ? quotaError : Promise.withResolvers<AssistantMessage>().promise);
		const watchdog = Promise.withResolvers<"watchdog">();
		const timer = setTimeout(() => watchdog.resolve("watchdog"), 8_250);
		try {
			const result = await Promise.race([app.apply(remove), watchdog.promise]);
			assert.notEqual(result, "watchdog", "The guard must refuse before the eight-second watchdog");
			if (result === "watchdog") return;
			assert.equal(result?.block, true);
			assert.match(result?.reason ?? "", /check failed.*GPT-6\.2 Sol.*timed out/i);
			assert.equal(app.sharedSignal?.aborted, true, "The shared deadline cancels the judge");
			assert.deepEqual(app.modelCalls.map(call => call.provider), ["anthropic", "openai-codex"]);
			assert.equal(app.requestSignals[1]?.aborted, true, "The shared deadline cancels the Sol request");
			assert.equal(app.calls.length, 1);
		} finally {
			clearTimeout(timer);
		}
	},
	async opus() {
		const context = (apiKey: string | undefined) => ({
			models: { resolve: () => ({ provider: "anthropic", id: "claude-opus-5-5" }) },
			modelRegistry: { getApiKey: async () => apiKey }, sessionManager: { getSessionId: () => "verify" },
		}) as ExtensionContext;
		const reply = (text: string, stopReason: AssistantMessage["stopReason"] = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason }) as AssistantMessage;
		const evidence = { question: "Which license?", messages: ["MIT"] };
		const signal = new AbortController().signal;
		const budget = { deadlineAt: performance.now() + 7_000, reportModel: () => {} };
		for (const value of ["ANSWERED", "NOT_ANSWERED", "DISMISSED"] as const) {
			assert.deepEqual(await blockerJudge(context("test-key"), async () => reply(`\n${value} `))(evidence, signal, budget), verdict(value));
		}
		const truncated = await blockerJudge(context("test-key"), async () => reply("ANSWERED", "length"))(evidence, signal, budget);
		assert.equal(truncated.kind, "check_failed", "A label from a truncated response does not authorize closure");
		assert.equal((await blockerJudge(context("test-key"), async () => reply("Probably ANSWERED"))(evidence, signal, budget)).kind, "check_failed", "Only a bare verdict is valid");
		let sent = 0;
		const missing = await blockerJudge(context(undefined), async () => { sent++; return reply("ANSWERED"); })(evidence, signal, budget);
		assert.equal(sent, 0, "Missing credentials must not contact a provider");
		assert.equal(missing.kind, "check_failed");
		assert.match(missing.kind === "check_failed" ? missing.reason : "", /credential/i);
		const aborted = new AbortController();
		const late = await blockerJudge(context("test-key"), async () => { aborted.abort(); return reply("ANSWERED"); })(evidence, aborted.signal, budget);
		assert.equal(late.kind, "check_failed", "An answer arriving after abort cannot authorize closure");
		const retried = await blockerJudge(context("test-key"), async (model, _context, options) => {
			options?.onProviderRetry?.({ attempt: 1, maxAttempts: 2, reason: "Provider busy", delayMs: 0 }, model);
			return reply("ANSWERED");
		})(evidence, signal, budget);
		assert.equal(retried.kind, "check_failed", "An implicit provider retry cannot authorize closure");
		assert.match(retried.kind === "check_failed" ? retried.reason : "", /Provider busy/i);
	},
};

export default async function verifyBlockerGuard(): Promise<void> {
	const selection = process.env.BLOCKER_GUARD_VERIFY;
	assert.ok(!selection || Object.hasOwn(cases, selection), `Unknown verification case: ${selection}`);
	for (const [name, verify] of Object.entries(cases)) {
		if (!selection || name === selection) await verify();
	}
	console.error("Blocker guard verification passed.");
}
