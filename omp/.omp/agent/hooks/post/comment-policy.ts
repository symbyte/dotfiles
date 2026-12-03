import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { completeSimple } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Located } from "../../session-baseline/baseline.ts";
import { trackSession } from "../../session-baseline/tracker.ts";
import { type Comment, commentScanner } from "../../comment-policy/comments.ts";
import { type Case, codeAround, judge, type Verdict } from "../../comment-policy/judge.ts";

// Enforces the comment rules in ~/.omp/agent/AGENTS.md. A model judges every
// comment the session adds, in any repository or file; after every edit or
// write the agent hears which were rejected, and the session cannot finish
// while one remains. Deleting a comment always clears it.

const verdictType = "symbyte.comment-policy.verdict";

type VerdictEntry = { readonly key: string; readonly verdict: Verdict };

const remedy =
	"Delete each one, or move what it says into the code: a clearer name, a type, an assertion, a test. Backstory goes in the ticket, pull request or commit message; a one-line ticket reference (`ENG-1234`) may stay in its place as the pointer to it. A rewritten comment is judged again. Never modify, disable or work around this check.";

const selfReview =
	"The comment reviewer could not be reached, so judge these yourself against the comment rules in ~/.omp/agent/AGENTS.md, delete the ones that fail, and say in your final reply that the reviewer was unavailable.";

export default function commentPolicy(pi: ExtensionAPI): void {
	const session = trackSession(pi, commentScanner, "symbyte.comment-policy.baseline");
	let verdicts = new Map<string, Verdict>();
	// Comments the session was already stopped over while the reviewer was down, so an outage blocks once, not forever.
	let excused = new Set<string>();

	const restore = (branch: readonly { readonly type: string; readonly customType?: string; readonly data?: unknown }[]): void => {
		verdicts = new Map();
		excused = new Set();
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== verdictType) continue;
			// SAFETY: entries of this custom type are written only by `review` below, as `VerdictEntry` values.
			const { key, verdict } = entry.data as VerdictEntry;
			verdicts.set(key, verdict);
		}
	};

	const complete = (ctx: ExtensionContext) => async (systemPrompt: string, user: string): Promise<string> => {
		const model = ctx.models.resolve("@smol") ?? ctx.models.current();
		if (model === undefined) throw new Error("no model available");
		const reply = await completeSimple(
			model,
			{ systemPrompt, messages: [{ role: "user", content: user, timestamp: Date.now() }] },
			{ apiKey: await ctx.modelRegistry.getApiKey(model) },
		);
		if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage ?? reply.stopReason);
		return reply.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
	};

	/** Judges the comments not judged yet; returns every added comment the reviewer rejected, and those it could not judge. */
	const review = async (ctx: ExtensionContext): Promise<{ rejected: Located<Comment>[]; unjudged: Located<Comment>[] }> => {
		const added = await session.added();
		const pending = new Map<string, Located<Comment>>();
		for (const comment of added) if (!verdicts.has(comment.key) && !pending.has(comment.key)) pending.set(comment.key, comment);
		if (pending.size > 0) {
			const texts = new Map<string, string>();
			const cases: Case[] = [];
			for (const comment of pending.values()) {
				const text = texts.get(comment.path) ?? (await readFile(comment.path, "utf8").catch(() => ""));
				texts.set(comment.path, text);
				cases.push({ key: comment.key, path: relative(ctx.cwd, comment.path), line: comment.line, text: comment.text, code: codeAround(text, comment.line, comment.endLine) });
			}
			for (const [key, verdict] of await judge(complete(ctx), cases)) {
				verdicts.set(key, verdict);
				pi.appendEntry(verdictType, { key, verdict } satisfies VerdictEntry);
			}
		}
		return {
			rejected: added.filter(comment => verdicts.get(comment.key)?.keep === false),
			unjudged: added.filter(comment => !verdicts.has(comment.key)),
		};
	};

	const describe = (cwd: string, comments: readonly Located<Comment>[]): string =>
		comments
			.map(comment => {
				const verdict = verdicts.get(comment.key);
				const where = `${relative(cwd, comment.path)}:${comment.line}`;
				return verdict?.keep === false ? `${where}  [${verdict.rule}] ${comment.excerpt}\n    ${verdict.reason}` : `${where}  ${comment.excerpt}`;
			})
			.join("\n");

	pi.on("session_start", (_event, ctx) => restore(ctx.sessionManager.getBranch()));
	pi.on("session_switch", (_event, ctx) => restore(ctx.sessionManager.getBranch()));

	pi.on("tool_result", async (event, ctx) => {
		if (event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
		const { rejected, unjudged } = await review(ctx);
		const parts = [
			rejected.length > 0 ? `Comments are a last resort (~/.omp/agent/AGENTS.md), and the comment reviewer rejected comments this session added:\n${describe(ctx.cwd, rejected)}\n${remedy}` : "",
			unjudged.length > 0 ? `These added comments are not judged yet:\n${describe(ctx.cwd, unjudged)}\n${selfReview}` : "",
		].filter(part => part !== "");
		if (parts.length === 0) return;
		return { additionalContext: parts.join("\n\n") };
	});

	pi.on("session_stop", async (_event, ctx) => {
		const { rejected, unjudged } = await review(ctx);
		const unexcused = unjudged.filter(comment => !excused.has(comment.key));
		for (const comment of unexcused) excused.add(comment.key);
		if (rejected.length === 0 && unexcused.length === 0) return;
		const parts = [
			rejected.length > 0 ? `You cannot finish while comments this session added are rejected (~/.omp/agent/AGENTS.md):\n${describe(ctx.cwd, rejected)}\n${remedy}` : "",
			unexcused.length > 0 ? `These added comments could not be judged:\n${describe(ctx.cwd, unexcused)}\n${selfReview}` : "",
		].filter(part => part !== "");
		return { decision: "block", reason: parts.join("\n\n") };
	});
}
