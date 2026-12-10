import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createModelJudge } from "../../model-judge/judge";
import { createEvidenceGuard, instructions, labels, type Decision } from "./guard";
import { createReplyGate } from "./reply-gate";

const logDir = join(homedir(), ".omp", "agent", "evidence-guard");

async function appendDecision(decision: Decision) {
	await mkdir(logDir, { recursive: true, mode: 0o700 });
	await appendFile(join(logDir, "decisions.jsonl"), `${JSON.stringify(decision)}\n`, { mode: 0o600 });
}

export default function registerEvidenceGuard(pi: ExtensionAPI): void {
	const gate = createReplyGate();
	const redraw = (timestamps: number[], ctx: ExtensionContext) => {
		for (const timestamp of timestamps) ctx.ui?.rerenderMessage(timestamp);
	};
	const goLive = (ctx: ExtensionContext) => {
		if (ctx.agent.kind === "main") gate.goLive(Date.now());
	};
	pi.registerAssistantTextRenderer(({ message }) => gate.hides(message) ? "" : undefined);
	pi.on("session_start", (_event, ctx) => goLive(ctx));
	pi.on("session_switch", (_event, ctx) => goLive(ctx));
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role === "assistant") redraw(gate.ended(message), ctx);
	});
	pi.on("agent_end", (_event, ctx) => redraw(gate.settle(), ctx));
	const guard = createEvidenceGuard(ctx => createModelJudge(ctx, instructions, labels), appendDecision);
	pi.on("session_stop", async (event, ctx) => {
		const result = await guard(event, ctx);
		if (result?.decision === "block" && event.last_assistant_message?.role === "assistant") gate.reject(event.last_assistant_message.timestamp);
		return result;
	});
}
