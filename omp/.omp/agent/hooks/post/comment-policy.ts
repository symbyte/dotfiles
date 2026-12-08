import { relative } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { commentScanner, type Comment } from "../../comment-policy/comments.ts";
import type { Located } from "../../session-baseline/baseline.ts";
import { reportSessionFindings } from "../../session-baseline/handoff-report.ts";
import { trackSession } from "../../session-baseline/tracker.ts";

const remedy =
	"Comments are banned (~/.omp/agent/RULES.md). Delete each one and put what it says into the code: a name, a type, an assertion, a test. History goes in the commit message, the PR description or the ticket. If the ban blocks work that needs a comment, stop and tell the user. Never modify, disable or work around this check.";

export default function commentPolicy(pi: ExtensionAPI): void {
	const session = trackSession(pi, commentScanner, "symbyte.comment-policy.baseline");

	const addedCommentsMessage = (added: readonly Located<Comment>[], cwd: string): string => {
		const locations = added.map(comment => `${relative(cwd, comment.path)}:${comment.line}  ${comment.excerpt}`).join("\n");
		return `${locations}\n${remedy}`;
	};

	reportSessionFindings(pi, { customType: "symbyte.comment-policy.report", added: session.added, message: addedCommentsMessage });

	pi.on("session_stop", async (_event, ctx) => {
		const added = await session.added();
		if (session.shouldBlock(added)) {
			return { decision: "block", reason: `You cannot finish while comments this session added remain:\n${addedCommentsMessage(added, ctx.cwd)}` };
		}
	});
}
