import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { delegationRefusal } from "../../delegate-code/gate.ts";

export default function delegateCode(pi: ExtensionAPI): void {
	pi.on("tool_call", (event, ctx) => {
		const reason = delegationRefusal(ctx.agent.kind, event.toolName, event.input);
		if (reason === undefined) return;
		return { block: true, reason };
	});
}
