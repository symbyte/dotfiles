import { commandOf, pushesIn, verificationOf, verifyCommand, type ToolInput } from "./command";
import { checkoutOf, gitPushTrees, recordVerification, snapshotOf, stackTrees, unverifiedTrees, type Checkout, type Snapshot } from "./repository";

export type ToolCall = ToolInput & { toolCallId: string };
export type ToolResult = ToolCall & { isError: boolean; details: unknown };
type PushBlock = { block: true; reason: string };
type Pending = { checkout: Checkout; snapshot: Snapshot; command: string };

function passed({ toolName, isError, details }: ToolResult, command: string): boolean {
  if (isError || !details || typeof details !== "object" || ("async" in details && details.async != null)) return false;
  if (toolName === "bash") {
    if ("exitCode" in details && details.exitCode !== undefined) return details.exitCode === 0;
    const trace = "trace" in details ? details.trace : undefined;
    return !!trace && typeof trace === "object" && "status" in trace && trace.status === 0;
  }
  if (!("cells" in details) || !Array.isArray(details.cells) || details.cells.length !== 1) return false;
  const [cell] = details.cells;
  if (cell?.status !== "complete" || cell.exitCode !== 0 || !Array.isArray(cell.statusEvents) || cell.statusEvents.length !== 1) return false;
  const [run] = cell.statusEvents;
  return run?.op === "run" && run.cmd === command && run.code === 0;
}

export function createPushGate() {
  const pending = new Map<string, Pending>();
  return {
    async toolCall(event: ToolCall, cwd: string): Promise<PushBlock | undefined> {
      const command = commandOf(event);
      if (!command) return;
      for (const push of pushesIn(command, cwd)) {
        const checkout = await checkoutOf(push.cwd);
        if (!checkout) continue;
        const trees = push.kind === "stack" ? await stackTrees(checkout) : await gitPushTrees(checkout, push.args, push.configuration);
        const unchecked = trees && await unverifiedTrees(checkout, trees);
        if (!unchecked || unchecked.length) {
          const unresolved = unchecked ? `No passing run covers ${unchecked.length === 1 ? "tree" : "trees"} ${unchecked.map(tree => tree.slice(0, 12)).join(", ")}.` : "Could not resolve the trees this push would send.";
          return {
            block: true,
            reason: `codenta-web requires \`${verifyCommand}\` to pass before every push. ${unresolved} Only a finished foreground run counts, for example eval \`sh("${verifyCommand}", timeout=2400)\` in ${checkout.top}; a backgrounded or piped run does not. Name this refusal under **Failed steps:** in your final reply.`,
          };
        }
      }
      const verification = verificationOf(command, cwd);
      if (!verification) return;
      const checkout = await checkoutOf(verification.cwd);
      const snapshot = checkout && await snapshotOf(checkout);
      if (checkout && snapshot) pending.set(event.toolCallId, { checkout, snapshot, command: verification.command });
    },
    async toolResult(event: ToolResult) {
      const start = pending.get(event.toolCallId);
      pending.delete(event.toolCallId);
      if (!start || !passed(event, start.command)) return;
      const end = await snapshotOf(start.checkout);
      if (end?.tree !== start.snapshot.tree) return;
      const optionalAtStart = new Set(start.snapshot.optionalPaths);
      await recordVerification(start.checkout, { tree: end.tree, optionalPaths: end.optionalPaths.filter(path => optionalAtStart.has(path)) });
    },
  };
}
