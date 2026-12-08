import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createRepoClaudeGuards } from "../../repo-claude-guards/guards.ts";

export default function repoClaudeGuards(pi: ExtensionAPI): void {
	const guards = createRepoClaudeGuards({ warn: message => pi.logger.warn(message) });
	pi.on("tool_call", (event, ctx) => guards.beforeToolCall(event.toolCallId, event.toolName, event.input, ctx.cwd, ctx.agent.id));
	pi.on("tool_result", (event, ctx) => guards.afterToolResult(event.toolCallId, event.toolName, event.details, ctx.cwd, ctx.agent.id, event.parentToolCallId));
}
