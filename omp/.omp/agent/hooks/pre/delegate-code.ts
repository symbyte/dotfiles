import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { backgroundWriteRefusal, delegationRefusal, rollbackNotice, shouldEnforceDelegation } from "../../delegate-code/gate.ts";
import { captureGateBaselines, rollbackCode } from "../../delegate-code/working-tree.ts";
import { acquireCallSnapshot, type CallSnapshot } from "../../session-baseline/call-snapshot.ts";
import type { WorkingTree } from "../../session-baseline/working-tree.ts";

const watchedTools = ["bash", "eval", "lsp", "resolve"];

export default function delegateCode(pi: ExtensionAPI): void {
	const snapshots = new Map<string, { call: CallSnapshot; trees: readonly WorkingTree[] }>();
	const reset = () => {
		for (const { call } of snapshots.values()) call.release();
		snapshots.clear();
	};
	pi.on("session_start", reset);
	pi.on("session_switch", reset);
	pi.on("tool_call", async (event, ctx) => {
		if (!shouldEnforceDelegation(ctx, pi.logger)) return;
		const reason = delegationRefusal(ctx.agent.kind, event.toolName, event.input, ctx.cwd) ??
			backgroundWriteRefusal(event.toolName, event.input, ctx.cwd);
		if (reason !== undefined) return { block: true, reason };
		if (!watchedTools.includes(event.toolName)) return;
		const call = acquireCallSnapshot(ctx.cwd, ctx.agent.id, event.toolCallId);
		try {
			snapshots.set(event.toolCallId, { call, trees: await captureGateBaselines(await call.before) });
		} catch (error) {
			call.release();
			pi.logger.warn("Could not capture the delegation gate snapshot", { cwd: ctx.cwd, error: String(error) });
			return { block: true, reason: "Could not check the working tree before this call. Delegate code changes to an implementer." };
		}
	});
	pi.on("tool_result", async (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const snapshot = snapshots.get(event.toolCallId);
		if (snapshot === undefined) return;
		snapshots.delete(event.toolCallId);
		const { call, trees } = snapshot;
		const { restored, failures } = await rollbackCode(trees, call.after).finally(call.release);
		for (const path of restored) call.restored.add(path);
		const notices = [];
		if (restored.length > 0) notices.push(rollbackNotice(restored));
		if (failures.length > 0) {
			pi.logger.warn("The delegation gate could not restore or check all code files", { failures });
			notices.push(`The delegation gate could not restore or check: ${failures.map(({ path }) => JSON.stringify(path)).join(", ")}. Do not make more changes. Ask an implementer to inspect the working tree.`);
		}
		if (notices.length > 0) return { additionalContext: notices.join("\n") };
	});
}
