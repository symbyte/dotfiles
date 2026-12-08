import assert from "node:assert/strict";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { TodoBackendChange } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { createBlockerBackend, type Judge, type JudgeResult, type JudgeVerdict } from "../guard";
import { opusJudge } from "../index";

type Task = TodoBackendChange["previous"][number]["tasks"][number];
const license = "🔴 Blocker for Steven: Which license?";
const migration = "🔴 Blocker for Steven: When do we migrate?";
const task = (content: string, status: Task["status"] = "pending"): Task => ({ content, status });
const phases = (...tasks: Task[]): TodoBackendChange["previous"] => [{ name: "Work", tasks }];
const verdict = (value: JudgeVerdict): JudgeResult => ({ kind: "verdict", verdict: value });
const failed = (reason: string, retryable = false): JudgeResult => ({ kind: "check_failed", reason, retryable });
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

function harness(branch: SessionEntry[], judge: Judge = async () => verdict("ANSWERED")) {
	const calls: Parameters<Judge>[0][] = [];
	const notices: Parameters<ExtensionContext["ui"]["notify"]>[] = [];
	const context = {
		sessionManager: { getBranch: () => branch },
		ui: { notify: (...args: Parameters<ExtensionContext["ui"]["notify"]>) => notices.push(args) },
	} satisfies { sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch">; ui: Pick<ExtensionContext["ui"], "notify"> };
	const { apply } = createBlockerBackend(() => (evidence, signal) => {
		calls.push(evidence);
		return judge(evidence, signal);
	});
	assert.ok(apply);
	return { apply: (change: TodoBackendChange) => apply(change, context as ExtensionContext), notices, calls };
}

const cases = {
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
	async history() {
		const app = harness([
			user("MIT is fine before the question exists"), snapshot([task(license)]), user("Use MIT"),
			snapshot([task(license, "completed")], "done", true), user("GPL", { attribution: "agent" }), user("GPL", { synthetic: true }),
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Assistant suggests GPL" }] } } as SessionEntry,
			{ type: "message", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "Tool suggests GPL" }] } } as SessionEntry,
			snapshot([], "view"), user("Also update the README"),
		], async ({ messages }) => verdict(messages.join("|") === "Use MIT|Also update the README" ? "ANSWERED" : "NOT_ANSWERED"));
		assert.notEqual((await app.apply(remove))?.block, true, "Assistant text and non-ask tool output are excluded");
		assert.deepEqual(app.calls, [{ question: "Which license?", messages: ["Use MIT", "Also update the README"] }]);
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
			assert.deepEqual(app.calls, [{ question: "Which license?", messages: ["Continue other work"] }]);
		}
	},
	async channels() {
		const app = harness([snapshot([task(license)]), ask("GPL from timeout", true), ask("GPL from failed tool", false, true), ask("   "), ask("Yes"), skill("agent argument", "agent"), skill("", "user"), skill("Choose MIT", "user")]);
		assert.notEqual((await app.apply(remove))?.block, true);
		assert.deepEqual(app.calls, [{ question: "Which license?", messages: ["Ask form question: Which license?\nSteven’s answer: Yes", "Choose MIT"] }], "Only submitted ask answers and user skill arguments count");
	},
	async batch() {
		const app = harness([snapshot([task(license)]), user("MIT"), snapshot([task(license), task(migration)], "append"), user("Not sure when yet")], async ({ question, messages }) => {
			if (question === "Which license?") return messages.includes("MIT") ? verdict("ANSWERED") : failed("The first reply was left out");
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
		let runningSignal: AbortSignal | undefined;
		const app = harness([snapshot([task(license)]), user("MIT")], async (_evidence, signal) => {
			runningSignal = signal;
			return Promise.withResolvers<JudgeResult>().promise;
		});
		const watchdog = Promise.withResolvers<"watchdog">();
		const timer = setTimeout(() => watchdog.resolve("watchdog"), 8_250);
		try {
			const result = await Promise.race([app.apply(remove), watchdog.promise]);
			assert.notEqual(result, "watchdog", "The guard must refuse before the eight-second watchdog");
			if (result === "watchdog") return;
			assert.equal(result?.block, true);
			assert.match(result?.reason ?? "", /check failed.*timed out/i);
			assert.equal(runningSignal?.aborted, true, "The provider request is cancelled at the deadline");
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
		for (const value of ["ANSWERED", "NOT_ANSWERED", "DISMISSED"] as const) {
			assert.deepEqual(await opusJudge(context("test-key"), async () => reply(`\n${value} `))(evidence, signal), verdict(value));
		}
		const truncated = await opusJudge(context("test-key"), async () => reply("ANSWERED", "length"))(evidence, signal);
		assert.equal(truncated.kind, "check_failed", "A label from a truncated response does not authorize closure");
		assert.equal((await opusJudge(context("test-key"), async () => reply("Probably ANSWERED"))(evidence, signal)).kind, "check_failed", "Only a bare verdict is valid");
		let sent = 0;
		const missing = await opusJudge(context(undefined), async () => { sent++; return reply("ANSWERED"); })(evidence, signal);
		assert.equal(sent, 0, "Missing credentials must not contact a provider");
		assert.equal(missing.kind, "check_failed");
		assert.match(missing.kind === "check_failed" ? missing.reason : "", /credential/i);
		const aborted = new AbortController();
		const late = await opusJudge(context("test-key"), async () => { aborted.abort(); return reply("ANSWERED"); })(evidence, aborted.signal);
		assert.equal(late.kind, "check_failed", "An answer arriving after abort cannot authorize closure");
		const retried = await opusJudge(context("test-key"), async (model, _context, options) => {
			options?.onProviderRetry?.({ attempt: 1, maxAttempts: 2, reason: "Provider busy", delayMs: 0 }, model);
			return reply("ANSWERED");
		})(evidence, signal);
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
