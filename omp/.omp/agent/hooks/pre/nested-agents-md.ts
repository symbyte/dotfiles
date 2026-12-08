import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { delegationRefusal } from "../../delegate-code/gate.ts";
import { rulesRefusal } from "../../nested-agents-md/rules.ts";

export default function nestedAgentsMd(pi: ExtensionAPI): void {
	let delivered = new Set<string>();
	const reset = () => { delivered = new Set<string>(); };
	pi.on("session_start", reset);
	pi.on("session_switch", reset);
	pi.on("tool_call", async (event, ctx) => {
		if (delegationRefusal(ctx.agent.kind, event.toolName, event.input) !== undefined) return;
		const reason = await rulesRefusal(event.toolName, event.input, ctx.cwd, ctx.agent.kind, delivered);
		if (reason !== undefined) return { block: true, reason };
	});
}
