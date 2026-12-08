import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	type BtwHistoryRecord,
	BtwHistoryStore,
	getBtwCopyText,
	getBtwLatestTurn,
} from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";

type Topic = { record: BtwHistoryRecord; text: string; updatedAt: number };

function completedTopics(records: readonly BtwHistoryRecord[]): Topic[] {
	const topics: Topic[] = [];
	for (const record of records) {
		const latest = getBtwLatestTurn(record);
		if (latest.status !== "complete") continue;
		const text = getBtwCopyText(record);
		if (text) topics.push({ record, text, updatedAt: latest.updatedAt });
	}
	return topics.sort((a, b) => b.updatedAt - a.updatedAt);
}

async function annotate(
	ctx: ExtensionContext,
	chooseTopic: boolean,
	requireMainView: (ctx: ExtensionContext, notice?: string) => boolean,
): Promise<void> {
	try {
		const store = await BtwHistoryStore.open(ctx.sessionManager.getArtifactsDir() ?? undefined);
		if (!requireMainView(ctx)) return;
		const topics = completedTopics(store.getRecords());
		let topic = topics[0];
		if (!topic) {
			ctx.ui.notify("No completed /btw answer to annotate", "info");
			return;
		}
		if (chooseTopic && topics.length > 1) {
			const labels = topics.map(({ record }, index) => {
				const heading = sanitizeText(record.title ?? record.question).replace(/\s+/g, " ").trim();
				return truncate(`${index + 1}. ${heading}`, 80);
			});
			const selected = await ctx.ui.select("Select a /btw answer to annotate", labels);
			if (selected === undefined) return;
			topic = topics[labels.indexOf(selected)];
			if (!topic || !requireMainView(ctx)) return;
		}
		const result = await ctx.annotations.open({
			source: { kind: "text", text: topic.text, label: "/btw answer" },
			deliver: "none",
		});
		if (!result?.text) return;
		if (!requireMainView(
			ctx,
			"Switch to the main view and run /btw-annotate again; your notes are kept as an /annotate draft",
		)) return;
		if (ctx.ui.getEditorText()) {
			ctx.ui.notify(
				"Clear the composer and run /btw-annotate again; your notes are kept as an /annotate draft",
				"info",
			);
			return;
		}
		ctx.ui.setEditorText(`/btw ${result.text}`);
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
	}
}

export default function btwAnnotate(pi: ExtensionAPI): void {
	let subagentFocused = false;
	pi.on("agent_view_changed", ({ agentId }) => {
		subagentFocused = agentId !== undefined;
	});

	function requireMainView(ctx: ExtensionContext, notice = "Switch to the main view to annotate /btw answers"): boolean {
		if (!subagentFocused) return true;
		ctx.ui.notify(notice, "info");
		return false;
	}

	pi.registerCommand("btw-annotate", {
		description: "Annotate a completed /btw answer",
		handler: (_args, ctx) => annotate(ctx, true, requireMainView),
	});
	pi.registerShortcut("alt+shift+s", {
		description: "Annotate the newest completed /btw answer",
		handler: ctx => annotate(ctx, false, requireMainView),
	});
}
