import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { TodoBackendChange, TodoBackendDefinition } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { type } from "@oh-my-pi/omptype";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import { judgeWithRetry, type Judge as ModelJudge, type JudgeResult as ModelJudgeResult } from "../../model-judge/judge";

type Evidence = { question: string; messages: string[] };
export type JudgeVerdict = "ANSWERED" | "NOT_ANSWERED" | "DISMISSED";
export type JudgeResult = ModelJudgeResult<JudgeVerdict>;
export type Judge = ModelJudge<Evidence, JudgeVerdict>;

const kinds = [
	{ kind: "steven", tag: "🔴 Blocker for Steven:", form: "🔴 Blocker for Steven: <question>. Blocks: <exact text of the blocked task>", waitsOn: "Steven" },
	{ kind: "others", tag: "⏸ Waiting on", form: "⏸ Waiting on <who>: <what you wait for>. Blocks: <exact text of the blocked task>", waitsOn: "someone else" },
] as const;
type Kind = (typeof kinds)[number]["kind"] | "plain";
const prefix = kinds[0].tag;
const waitForm = /^⏸ Waiting on ([^:]+): \S/u;
const blocks = / Blocks: \S/u;
const tagLike = /^(?:\p{Extended_Pictographic}|(?:blocker|blocked|wait|waiting|ask steven|question for steven)(?![\p{L}\p{M}\p{N}\p{Pc}]))/iu;
const open = (status: string) => status === "pending" || status === "in_progress";
const checkDeadlineMs = 7_000;
const todoPhases = type({ name: "string", tasks: type({ content: "string", status: "'pending' | 'in_progress' | 'completed' | 'abandoned'" }).array() }).array();
const mirroredWaits = type({ others: type({ item: "string", since: "string" }).array() });
const askAnswers = type({ "timedOut?": "boolean", answers: type({ question: "string", answer: "string" }).array() });
const skillArgs = type({ args: "string" });
const timedOut = "The judge timed out";

function taskLabel(content: string) {
	return `“${sanitizeText(content).replace(/\s+/g, " ").trim()}”`;
}

function kindOf(content: string): Kind | undefined {
	const tagged = kinds.find(({ tag }) => content.startsWith(tag));
	if (tagged) return blocks.test(content) && (tagged.kind !== "others" || waitForm.test(content)) ? tagged.kind : undefined;
	return tagLike.test(content) ? undefined : "plain";
}

function newMalformedItem({ previous, next }: TodoBackendChange) {
	let previousText: Set<string> | undefined;
	for (const { tasks } of next) {
		for (const { content } of tasks) {
			if (kindOf(content) !== undefined) continue;
			if (!previousText) {
				previousText = new Set<string>();
				for (const phase of previous) {
					for (const task of phase.tasks) previousText.add(task.content);
				}
			}
			if (!previousText.has(content)) return content;
		}
	}
}

function openBlockerCounts(phases: TodoBackendChange["previous"]) {
	const counts = new Map<string, number>();
	for (const { tasks } of phases) {
		for (const { content, status } of tasks) {
			if (!content.startsWith(prefix) || !open(status)) continue;
			counts.set(content, (counts.get(content) ?? 0) + 1);
		}
	}
	return counts;
}

function todoSnapshot(entry: SessionEntry) {
	const message = entry.type === "message" ? entry.message : undefined;
	let details: unknown;
	if (entry.type === "custom" && entry.customType === "user_todo_edit") {
		details = entry.data;
	} else if (message?.role === "toolResult" && message.toolName === "todo" && !message.isError) {
		details = message.details;
		if (isRecord(details) && details.op === "view") return;
	}
	if (isRecord(details) && todoPhases.allows(details.phases)) return details.phases;
}

function creationBoundaries(branch: SessionEntry[], closing: string[]) {
	const boundaries = new Map<string, number>();
	const searching = new Set(closing);
	for (let index = branch.length - 1; index >= 0 && searching.size; index--) {
		const snapshot = todoSnapshot(branch[index]);
		if (!snapshot) continue;
		const counts = openBlockerCounts(snapshot);
		for (const content of searching) {
			const count = counts.get(content);
			if (count === 1) {
				boundaries.set(content, index);
			} else {
				if (count !== undefined) boundaries.delete(content);
				searching.delete(content);
			}
		}
	}
	return boundaries;
}

function operatorText(entry: SessionEntry) {
	if (entry.type === "custom_message" && entry.customType === "skill-prompt" && entry.attribution === "user") {
		return skillArgs.allows(entry.details) ? entry.details.args.trim() : undefined;
	}
	if (entry.type !== "message") return;
	const { message } = entry;
	if (message.role === "toolResult" && message.toolName === "ask" && !message.isError && askAnswers.allows(message.details) && !message.details.timedOut) {
		return message.details.answers
			.filter(({ answer }) => answer.trim())
			.map(({ question, answer }) => `Ask form question: ${question}\nSteven’s answer: ${answer}`)
			.join("\n\n");
	}
	if (message.role !== "user" || message.synthetic || message.attribution === "agent") return;
	const { content } = message;
	return (Array.isArray(content) ? content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") : content).trim();
}

export function createBlockerBackend(createJudge: (ctx: ExtensionContext) => Judge, mirrorDir: string): TodoBackendDefinition {
	return {
		id: "blocker-guard",
		label: "Steven’s blocker guard",
		description: "Check Steven’s replies before the agent closes a blocker, and mirror open blockers and waits for ticket-watch",
		async replace(phases, ctx) {
			const file = join(mirrorDir, `${ctx.sessionManager.getSessionId()}.json`);
			const now = new Date().toISOString();
			const previous = await readFile(file, "utf8").then(text => JSON.parse(text), () => undefined);
			const started = new Map(mirroredWaits.allows(previous) ? previous.others.map(({ item, since }) => [item, since]) : []);
			const steven: string[] = [];
			const others: { on: string; item: string; since: string }[] = [];
			for (const { tasks } of phases) {
				for (const { content, status } of tasks) {
					if (!open(status)) continue;
					if (content.startsWith(prefix)) steven.push(content);
					const on = waitForm.exec(content)?.[1];
					if (on) others.push({ on: on.trim(), item: content, since: started.get(content) ?? now });
				}
			}
			await mkdir(mirrorDir, { recursive: true });
			await writeFile(`${file}.tmp`, `${JSON.stringify({ steven, others }, null, 2)}\n`);
			await rename(`${file}.tmp`, file);
		},
		async apply(change, ctx) {
			const malformed = newMalformedItem(change);
			if (malformed !== undefined) {
				const reason = `Rewrite ${taskLabel(malformed)}. ${kinds.map(({ waitsOn, form }) => `If it waits on ${waitsOn}, write ${form}.`).join(" ")} If it waits on nobody, write it as a plain task that starts with neither an emoji nor a wait word such as "Blocked" or "Waiting".`;
				ctx.ui?.notify(reason, "warning");
				return { block: true, reason };
			}

			const { previous, next } = change;
			const closing: string[] = [];
			const after = openBlockerCounts(next);
			for (const [blocker, count] of openBlockerCounts(previous)) {
				if ((after.get(blocker) ?? 0) < count) closing.push(blocker);
			}
			if (!closing.length) return;

			const refuse = (blocker: string, failure?: string, model?: string) => {
				const reason = failure
					? `The check failed for ${taskLabel(blocker)}${model ? ` (${model})` : ""}: ${sanitizeText(failure).replace(/\s+/g, " ").trim()}. Keep it open.`
					: `${model ? `${model}: ` : ""}${taskLabel(blocker)} is still unanswered. Keep it open and ask Steven.`;
				ctx.ui?.notify(reason, "warning");
				return { block: true, reason };
			};

			const deadlineAt = performance.now() + checkDeadlineMs;
			const signal = AbortSignal.timeout(checkDeadlineMs);
			const branch = ctx.sessionManager.getBranch();
			const boundaries = creationBoundaries(branch, closing);
			const checks: { evidence: Evidence; model?: string; finished?: boolean }[] = [];
			for (const blocker of closing) {
				const boundary = boundaries.get(blocker);
				if (boundary === undefined) return refuse(blocker, "No unambiguous creation snapshot on this branch");
				const messages: string[] = [];
				for (let index = boundary + 1; index < branch.length; index++) {
					const text = operatorText(branch[index]);
					if (text) messages.push(text);
				}
				if (!messages.length) return refuse(blocker);
				checks.push({ evidence: { question: blocker.slice(prefix.length).trim(), messages } });
			}

			const judge = createJudge(ctx);
			const deadline = Promise.withResolvers<undefined>();
			signal.addEventListener("abort", () => deadline.resolve(undefined), { once: true });
			const verdicts = await Promise.race([
				Promise.all(checks.map(async check => {
					const result = await judgeWithRetry(judge, check.evidence, signal, { deadlineAt, reportModel: model => { check.model = model; } });
					check.finished = true;
					return result;
				})),
				deadline.promise,
			]);
			if (!verdicts || signal.aborted || performance.now() >= deadlineAt) {
				const index = Math.max(0, checks.findIndex(check => !check.finished));
				return refuse(closing[index], timedOut, checks[index].model);
			}
			for (const [index, result] of verdicts.entries()) {
				if (result.kind === "check_failed") return refuse(closing[index], result.reason, result.model ?? checks[index].model);
				if (result.verdict === "NOT_ANSWERED") return refuse(closing[index], undefined, result.model);
			}
			for (const [index, result] of verdicts.entries()) {
				const action = result.kind === "verdict" && result.verdict === "ANSWERED" ? "answered" : "dismissed";
				ctx.ui?.notify(`Blocker close allowed: Steven ${action} ${taskLabel(closing[index])} (${result.model}).`, "info");
			}
		},
	};
}
