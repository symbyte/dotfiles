import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createPushGate, type ToolCall, type ToolResult } from "../../push-verify/gate";

export default function codentaPushVerify(pi: ExtensionAPI): void {
  const gate = createPushGate();
  pi.on("tool_call", (event: ToolCall, ctx: { cwd: string }) => gate.toolCall(event, ctx.cwd));
  pi.on("tool_result", (event: ToolResult) => gate.toolResult(event));
}
