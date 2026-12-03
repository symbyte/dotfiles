// Whether a comment narrates, holds history or could have been code is a
// judgment, so a model makes it; everything around the call (which comments,
// what it sees, how its answer is read) is fixed.

export type Rule = "ticket" | "narrates" | "codifiable";

export type Verdict = { readonly keep: true } | { readonly keep: false; readonly rule: Rule; readonly reason: string };

/** A comment to judge, with the code around it as the judge sees it. */
export type Case = {
	readonly key: string;
	readonly path: string;
	readonly line: number;
	readonly text: string;
	readonly code: string;
};

/** Sends a system prompt and a user message to a model and returns its text reply. */
export type Complete = (system: string, user: string) => Promise<string>;

const rules: readonly Rule[] = ["ticket", "narrates", "codifiable"];

export const system = `You review code comments. The rule: a comment is a last resort, allowed only for something a future editor needs and the code itself cannot express.

Reject a comment when any of these holds, and name the first that applies:
- ticket: it tells backstory that belongs in the ticket, pull request or commit message: why a change was made, what the code used to do, a bug or incident story, dates, who decided or asked, migration notes.
- narrates: it says what the code does or is about to do, restates a name, type or signature, labels a section, or describes the edit being made.
- codifiable: what it says could live in the code instead: a clearer name, a type, an assertion or validation, a named constant, a test, or an extracted function.

A ticket pointer is always allowed: a one-line reference to a ticket (an ID such as ENG-1234 or a link to the ticket, with at most a few words saying what it covers) is where the code points to its backstory. Never reject a comment for holding one, and never ask for one to be removed. When a comment tells backstory, the fix is to cut the backstory down to a one-line ticket pointer that keeps the ticket ID.

Keep a comment when it states something that breaks if the code is changed and the code cannot show it: an invariant the type system cannot express, a constraint from outside the code (a vendor quirk, a protocol, a performance cliff), a precondition or error contract callers rely on, or a deliberate choice a reader would otherwise "fix". Also keep text that is not really a comment (the scanner mistook part of a string or markup for one) and comments a tool generated.

Judge each comment on its own, from its text and the code around it. Be strict: when a comment mixes allowed and rejected content, reject it and say which part has to go.

Answer with only a JSON array, one object per comment, in the order given:
[{"id": <id>, "keep": true} or {"id": <id>, "keep": false, "rule": "ticket" | "narrates" | "codifiable", "reason": "<one sentence: what to delete or shorten, keeping any ticket pointer, or where the content belongs instead>"}]`;

/** Lines `first` to `last` (1-based) with up to 3 lines before and 8 after, numbered, the comment's lines marked `>`. */
export const codeAround = (text: string, first: number, last: number): string => {
	const lines = text.split("\n");
	const from = Math.max(1, first - 3);
	const to = Math.min(lines.length, last + 8);
	return lines
		.slice(from - 1, to)
		.map((line, index) => `${from + index >= first && from + index <= last ? ">" : " "}${String(from + index).padStart(5)} ${line}`)
		.join("\n");
};

const request = (cases: readonly Case[]): string =>
	cases.map((item, id) => `### id ${id}: ${item.path}:${item.line}\nComment:\n${item.text}\n\nCode around it:\n${item.code}`).join("\n\n");

/** The verdicts a reply gives, by case index; cases it skips or garbles are left out. */
export const readVerdicts = (reply: string, count: number): Map<number, Verdict> => {
	const verdicts = new Map<number, Verdict>();
	const start = reply.indexOf("[");
	const end = reply.lastIndexOf("]");
	if (start < 0 || end < start) return verdicts;
	let parsed: unknown;
	try {
		parsed = JSON.parse(reply.slice(start, end + 1));
	} catch {
		return verdicts;
	}
	if (!Array.isArray(parsed)) return verdicts;
	for (const entry of parsed) {
		if (typeof entry !== "object" || entry === null) continue;
		// SAFETY: a model's reply; every field read here is checked before use.
		const { id, keep, rule, reason } = entry as { readonly id?: unknown; readonly keep?: unknown; readonly rule?: unknown; readonly reason?: unknown };
		if (typeof id !== "number" || !Number.isInteger(id) || id < 0 || id >= count || verdicts.has(id)) continue;
		const named = rules.find(candidate => candidate === rule);
		if (keep === true) verdicts.set(id, { keep: true });
		else if (keep === false && named !== undefined && typeof reason === "string" && reason.trim() !== "") verdicts.set(id, { keep: false, rule: named, reason: reason.trim() });
	}
	return verdicts;
};

const batchSize = 25;

/** Verdicts by comment key. A key is missing when its batch's call failed or the reply skipped it. */
export const judge = async (complete: Complete, cases: readonly Case[]): Promise<Map<string, Verdict>> => {
	const batches = Array.from({ length: Math.ceil(cases.length / batchSize) }, (_, index) => cases.slice(index * batchSize, (index + 1) * batchSize));
	const replies = await Promise.allSettled(batches.map(batch => complete(system, request(batch))));
	const verdicts = new Map<string, Verdict>();
	replies.forEach((reply, index) => {
		if (reply.status === "rejected") return;
		for (const [id, verdict] of readVerdicts(reply.value, batches[index].length)) verdicts.set(batches[index][id].key, verdict);
	});
	return verdicts;
};
