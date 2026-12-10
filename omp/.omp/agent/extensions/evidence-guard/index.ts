import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createModelJudge } from "../../model-judge/judge";
import { createEvidenceGuard, instructions, labels, type Decision } from "./guard";

const logDir = join(homedir(), ".omp", "agent", "evidence-guard");

async function appendDecision(decision: Decision) {
	await mkdir(logDir, { recursive: true, mode: 0o700 });
	await appendFile(join(logDir, "decisions.jsonl"), `${JSON.stringify(decision)}\n`, { mode: 0o600 });
}

export default function registerEvidenceGuard(pi: ExtensionAPI): void {
	const replaced = new Set<number>();
	pi.registerAssistantTextRenderer(({ message }) => replaced.has(message.timestamp) ? "" : undefined);
	pi.on("session_stop", createEvidenceGuard(ctx => createModelJudge(ctx, instructions, labels), appendDecision, (timestamp, ctx) => {
		replaced.add(timestamp);
		ctx.ui?.rerenderMessage(timestamp);
	}));
}
