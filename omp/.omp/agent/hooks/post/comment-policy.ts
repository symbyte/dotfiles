import { relative } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { fileWritingTools, trackSession } from "../../session-baseline/tracker.ts";
import { commentScanner } from "../../comment-policy/comments.ts";

const remedy =
	"Comments are banned (~/.omp/agent/RULES.md). Delete each one and put what it says into the code: a name, a type, an assertion, a test. History goes in the commit message, the PR description or the ticket. If the ban blocks work that needs a comment, stop and tell the user. Never modify, disable or work around this check.";

export default function commentPolicy(pi: ExtensionAPI): void {
	const session = trackSession(pi, commentScanner, "symbyte.comment-policy.baseline");

	const addedCommentsMessage = async (cwd: string): Promise<string | undefined> => {
		const added = await session.added();
		if (added.length === 0) return;
		const locations = added.map(comment => `${relative(cwd, comment.path)}:${comment.line}  ${comment.excerpt}`).join("\n");
		return `${locations}\n${remedy}`;
	};

	pi.on("tool_result", async (event, ctx) => {
		if (!fileWritingTools.has(event.toolName)) return;
		const message = await addedCommentsMessage(ctx.cwd);
		if (message !== undefined) return { additionalContext: message };
	});

	pi.on("session_stop", async (_event, ctx) => {
		const message = await addedCommentsMessage(ctx.cwd);
		if (message !== undefined) {
			return { decision: "block", reason: `You cannot finish while comments this session added remain:\n${message}` };
		}
	});
}
