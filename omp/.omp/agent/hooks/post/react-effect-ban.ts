import { relative } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { effectScanner } from "../../react-effect-ban/lint.ts";
import { trackSession } from "../../session-baseline/tracker.ts";

// Enforces the React effect ban in ~/.omp/agent/AGENTS.md. After every edit or
// write the agent hears about effect code it added, and the session cannot
// finish while any remains, whichever tool wrote it.

const alternatives =
	"Replace each with an alternative: an existing hook that already does the job, a value computed during render, an event handler, a `key` to reset state, `useSyncExternalStore`, the project's data layer, or a ref callback that returns its cleanup. Import React hooks by name; never hold the React module as a value. Do not ask the user about it. Only if every alternative fails: remove the effect anyway, leave that piece unbuilt, and in your final reply say what it needs and why each alternative fails.";

export default function reactEffectBan(pi: ExtensionAPI): void {
	const session = trackSession(pi, effectScanner, "symbyte.react-effect-ban.baseline");

	const violations = async (cwd: string): Promise<string[]> =>
		(await session.added()).map(finding => {
			const where = `${relative(cwd, finding.path)}:${finding.line}:${finding.column}`;
			return finding.kind === "unparsable" ? `${where}  does not parse, so it cannot be checked for effects; fix the syntax` : `${where}  ${finding.excerpt}`;
		});

	pi.on("tool_result", async (event, ctx) => {
		if (event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
		const found = await violations(ctx.cwd);
		if (found.length === 0) return;
		return { additionalContext: `React effects are banned (~/.omp/agent/AGENTS.md), and this session added effect code:\n${found.join("\n")}\n${alternatives}` };
	});

	pi.on("session_stop", async (_event, ctx) => {
		const found = await violations(ctx.cwd);
		if (found.length === 0) return;
		return {
			decision: "block",
			reason: `You cannot finish while this session's code contains React effects it added (~/.omp/agent/AGENTS.md):\n${found.join("\n")}\n${alternatives}`,
		};
	});
}
