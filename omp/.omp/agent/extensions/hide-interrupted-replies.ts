import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

const ttsrAbortReason = /^TTSR matched rules?: /;

export default function hideInterruptedReplies(pi: ExtensionAPI): void {
	const contextMode = lookup("ttsr.contextMode");
	if (!contextMode) throw new Error("hide-interrupted-replies: omp's ttsr.contextMode setting is not registered; recheck after the omp upgrade");

	pi.setLabel("Hide interrupted replies");

	const hidden = new Set<number>();

	pi.registerAssistantTextRenderer(({ message }) => hidden.has(message.timestamp) ? "" : undefined);

	pi.on("message_end", ({ message }, ctx) => {
		if (ctx.mode !== "tui" || ctx.agent.kind !== "main" || message.role !== "assistant") return;
		if (message.stopReason !== "aborted" || !ttsrAbortReason.test(message.errorMessage ?? "")) return;
		if (contextMode.get(pi.pi.settings) !== "discard") return;
		hidden.add(message.timestamp);
		ctx.ui.rerenderMessage(message.timestamp);
	});
}
