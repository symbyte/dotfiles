import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Delta } from "./delta";
import { installMarkdownDiffs } from "./markdown";
import { installToolDiffs, setWritePatch } from "./tools";

// omp 19.2 has no extension hook for built-in tool bodies or Markdown code blocks:
// registerTool renderers replace a whole card, assistant text renderers return
// Markdown. These adapters wrap terminal painters only; tools, provider messages,
// Tern's native view and the Git staging viewer stay intact.

type WriteSnapshot = { path: string; inputPath: string; oldText: string | undefined; cwd: string };

/** Resumed writes: results keep their patch in display metadata. */
function restoreWrites(ctx: ExtensionContext): void {
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "write") continue;
		const deltaDiff = (entry.message.details as { deltaDiff?: { patch?: unknown; cwd?: unknown } } | undefined)?.deltaDiff;
		if (typeof deltaDiff?.patch !== "string") continue;
		setWritePatch(entry.message.toolCallId, { patch: deltaDiff.patch, cwd: typeof deltaDiff.cwd === "string" ? deltaDiff.cwd : undefined });
	}
}

export default function deltaDiffs(pi: ExtensionAPI): void {
	pi.setLabel("Delta diffs");
	const writes = new Map<string, WriteSnapshot>();

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode === "tui") {
			Delta.cwd = ctx.cwd;
			const reportMissing = (kind: string, role?: string) => pi.logger.warn("Delta diff painter is not registered", { kind, role });
			installToolDiffs(reportMissing);
			installMarkdownDiffs(reportMissing);
		}
		restoreWrites(ctx);
	});
	pi.on("session_switch", (_event, ctx) => restoreWrites(ctx));

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "write") return;
		const { path, content } = event.input;
		if (typeof path !== "string" || typeof content !== "string" || /^[a-z][a-z\d+.-]*:\/\//i.test(path)) return;
		const absolute = resolve(ctx.cwd, path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path);
		let oldText: string | undefined;
		try {
			if (!(await stat(absolute)).isFile()) return;
			oldText = await readFile(absolute, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
		}
		writes.set(event.toolCallId, { path: absolute, inputPath: path, oldText, cwd: ctx.cwd });
		setWritePatch(event.toolCallId, { patch: Delta.snapshots(oldText, content, path), cwd: ctx.cwd });
	});

	pi.on("tool_result", async event => {
		const snapshot = writes.get(event.toolCallId);
		if (!snapshot) return;
		writes.delete(event.toolCallId);
		setWritePatch(event.toolCallId, undefined);
		if (event.isError) return;
		let newText: string;
		try {
			// Read the actual result, including any native formatter's changes.
			newText = await readFile(snapshot.path, "utf8");
		} catch {
			return;
		}
		const patch = Delta.snapshots(snapshot.oldText, newText, snapshot.inputPath);
		if (!patch) return;
		setWritePatch(event.toolCallId, { patch, cwd: snapshot.cwd });
		const details = event.details && typeof event.details === "object" ? event.details : {};
		return { details: { ...details, deltaDiff: { patch, cwd: snapshot.cwd } } };
	});

	pi.registerCommand("delta-refresh", {
		description: "Re-render chat diffs after changing Git/Delta configuration",
		handler: async (_args, ctx) => {
			Delta.cwd = ctx.cwd;
			Delta.clear();
			ctx.ui.notify("Delta diff cache cleared", "info");
		},
	});

	pi.on("session_shutdown", () => {
		for (const toolCallId of writes.keys()) setWritePatch(toolCallId, undefined);
		writes.clear();
	});
}
