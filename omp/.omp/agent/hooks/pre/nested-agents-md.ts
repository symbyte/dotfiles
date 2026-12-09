import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { delegationRefusal, shouldEnforceDelegation } from "../../delegate-code/gate.ts";
import { rulesRefusal } from "../../nested-agents-md/rules.ts";
import { appliesPreview, astPreviews } from "../../session-baseline/ast-preview.ts";

export default function nestedAgentsMd(pi: ExtensionAPI): void {
	const delivered = new Set<string>();
	const previews = astPreviews();
	const reset = () => {
		delivered.clear();
		previews.clear();
	};
	pi.on("session_start", reset);
	pi.on("session_switch", reset);
	pi.on("tool_result", (event, ctx) => previews.observe(event, ctx.cwd, ctx.agent.id));
	pi.on("tool_call", async (event, ctx) => {
		if (delegationRefusal(ctx.agent.kind, event.toolName, event.input, ctx.cwd) !== undefined &&
			shouldEnforceDelegation(ctx, pi.logger)) return;
		const paths = appliesPreview(event.toolName, event.input) ? previews.pending(ctx.agent.id) : undefined;
		const reason = await rulesRefusal(event.toolName, event.input, ctx.cwd, ctx.agent.kind, delivered, paths);
		if (reason !== undefined) return { block: true, reason };
	});
}
