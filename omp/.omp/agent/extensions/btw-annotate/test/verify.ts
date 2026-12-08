import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type {
	AgentViewChangedEvent,
	AnnotationTextResult,
	ExtensionHandler,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { BtwHistoryRecord, BtwHistoryTurn } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import register from "../index";

type Open = ExtensionContext["annotations"]["open"];
type Notice = Parameters<ExtensionContext["ui"]["notify"]>;
type Scenario = {
	artifactsDir: string | null;
	draft?: string;
	pick?: (labels: string[]) => string | undefined | Promise<string | undefined>;
	open?: Open;
};

function harness(scenario: Scenario) {
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>();
	const shortcuts = new Map<string, Parameters<ExtensionAPI["registerShortcut"]>[1]["handler"]>();
	const notices: Notice[] = [];
	let draft = scenario.draft ?? "";
	let viewedAgentId: string | undefined;
	let viewChanged: ExtensionHandler<AgentViewChangedEvent> | undefined;
	register({
		registerCommand: (name, options) => commands.set(name, options.handler),
		registerShortcut: (key, options) => shortcuts.set(key, options.handler),
		sendUserMessage: () => assert.fail("Annotation feedback must not be sent"),
		on: (event: "agent_view_changed", handler: ExtensionHandler<AgentViewChangedEvent>) => {
			assert.equal(event, "agent_view_changed");
			viewChanged = handler;
		},
	} satisfies Pick<ExtensionAPI, "registerCommand" | "registerShortcut" | "sendUserMessage"> & {
		on(event: "agent_view_changed", handler: ExtensionHandler<AgentViewChangedEvent>): void;
	} as ExtensionAPI);
	const ctx = {
		sessionManager: { getArtifactsDir: () => scenario.artifactsDir },
		annotations: { open: scenario.open ?? (() => assert.fail("An annotation overlay should not open")) },
		ui: {
			select: async (_title, items) => {
				assert.ok(scenario.pick, "A topic picker should not open");
				return scenario.pick(items.map(String));
			},
			notify: (...notice) => notices.push(notice),
			getEditorText: () => draft,
			setEditorText: text => { draft = text; },
		},
	} satisfies {
		sessionManager: Pick<ExtensionContext["sessionManager"], "getArtifactsDir">;
		annotations: Pick<ExtensionContext["annotations"], "open">;
		ui: Pick<ExtensionContext["ui"], "select" | "notify" | "getEditorText" | "setEditorText">;
	};
	return {
		command: () => commands.get("btw-annotate")!("", ctx as never),
		shortcut: () => {
			const key = decodeKey("\x1bS", { kitty: false, backspaceIsCtrl: false });
			assert.equal(key?.id, "alt+shift+s", "omp decodes legacy Alt+Shift+S as the expected shortcut");
			const handler = shortcuts.get(key.id);
			assert.ok(handler, "legacy Alt+Shift+S reaches the registered annotation shortcut");
			return handler(ctx as never);
		},
		focus: async (agentId: string | undefined) => {
			const previousAgentId = viewedAgentId;
			viewedAgentId = agentId;
			await viewChanged?.({
				type: "agent_view_changed",
				agentId,
				previousAgentId,
				sessionId: agentId ?? "main",
			}, ctx as never);
		},
		draft: () => draft,
		notices,
	};
}

function turn(question: string, answer: string, status: BtwHistoryTurn["status"], at: number): BtwHistoryTurn {
	return { question, answer, status, createdAt: at, updatedAt: at };
}

async function saveTopic(directory: string, id: string, root: BtwHistoryTurn, title?: string, followUps?: BtwHistoryTurn[]) {
	const record: BtwHistoryRecord = { id, leafId: null, ...root, followUps };
	await writeFile(join(directory, `entry-${id}.json`), JSON.stringify(record));
	if (title !== undefined) await writeFile(join(directory, `entry-${id}.title`), title);
}

function feedback(text: string | undefined): AnnotationTextResult {
	return { kind: "text", delivered: "none", review: false, text, annotations: [] };
}

const noTopic = "No completed /btw answer to annotate";
const blocked = "Clear the composer and run /btw-annotate again; your notes are kept as an /annotate draft";

export default async function verifyBtwAnnotate(): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "omp-btw-annotate-"));
	try {
		const artifactsDir = join(root, "mixed");
		const history = join(artifactsDir, "btw-history");
		const scoped = join(history, "sessions", "child");
		const question = `How does the cache work?\n${"detail ".repeat(30)}`;
		await mkdir(scoped, { recursive: true });
		await Promise.all([
			saveTopic(history, "newest", turn("Old root question?", "Old root answer", "complete", 1), "Cache\x1b[31m\nreview\x07", [
				turn("Follow-up question?", " Newest follow-up answer\nsecond line ", "complete", 25),
			]),
			saveTopic(history, "fallback", turn(question, "Earlier nonblank answer", "complete", 10), undefined, [
				turn("Blank follow-up?", "\n  ", "complete", 20),
			]),
			saveTopic(history, "plain", turn("Why retry?", "Retry answer", "complete", 15)),
			saveTopic(history, "running", turn("Running?", "Interim answer", "running", 30)),
			saveTopic(history, "cancelled", turn("Cancelled?", "Partial answer", "cancelled", 31)),
			saveTopic(history, "blank", turn("Blank?", "\n  ", "complete", 32)),
			saveTopic(history, "cancelled-follow-up", turn("Complete root?", "Completed earlier", "complete", 22), undefined, [
				turn("Cancelled follow-up?", "Partial follow-up answer", "cancelled", 33),
			]),
			saveTopic(scoped, "child", turn("Subagent question?", "Subagent answer", "complete", 40)),
		]);

		const picker = harness({
			artifactsDir,
			pick: labels => {
				assert.deepEqual(labels.map(label => label.replace(/^\d+\. /, "").split(" detail")[0]), [
					"Cache review", "How does the cache work?", "Why retry?",
				], "only unscoped topics with a complete latest turn and copy text appear, newest update first");
				assert.ok(labels.every(label => !label.includes("\n") && label.length <= 80), "picker labels fit on one short line");
				assert.match(labels[1]!, /…$/, "a long question is truncated");
				return labels[1];
			},
			open: async request => {
				assert.deepEqual(request, {
					source: { kind: "text", text: "Earlier nonblank answer", label: "/btw answer" }, deliver: "none",
				}, "a blank complete follow-up falls back to the most recent nonblank answer");
				return feedback("Explain the cache fallback.");
			},
		});
		await picker.command();
		assert.deepEqual(picker.notices, []);
		assert.equal(picker.draft(), "/btw Explain the cache fallback.", "the selected answer's feedback is an unsent /btw draft");

		const multiline = ["Please refine this answer:", ...Array.from({ length: 12 }, (_, i) => `\n  ${i}: ${"context ".repeat(14).trim()}`)].join("\n");
		const shortcut = harness({
			artifactsDir,
			open: async request => {
				assert.deepEqual(request, {
					source: { kind: "text", text: " Newest follow-up answer\nsecond line ", label: "/btw answer" }, deliver: "none",
				}, "the shortcut bypasses the picker and uses the newest topic's follow-up answer verbatim");
				return feedback(multiline);
			},
		});
		await shortcut.shortcut();
		assert.deepEqual(shortcut.notices, []);
		assert.equal(shortcut.draft(), `/btw ${multiline}`, "the long multiline feedback is in the editor without a paste marker");
		const questions: string[] = [];
		const runtime = { draftDetached: true, ctx: { handleBtwCommand: async (text: string) => (questions.push(text), true) } };
		assert.equal(await executeBuiltinSlashCommand(shortcut.draft(), runtime as never), true);
		assert.deepEqual(questions, [multiline], "the host's /btw handler takes the full multiline draft as its question");

		const single = join(root, "single");
		const singleHistory = join(single, "btw-history");
		await mkdir(singleHistory, { recursive: true });
		await saveTopic(singleHistory, "one", turn("Why sort?", "Sort answer", "complete", 1));

		const switchView = "Switch to the main view to annotate /btw answers";
		const focused = harness({ artifactsDir: single });
		await focused.focus("child");
		await focused.shortcut();
		assert.deepEqual(focused.notices, [[switchView, "info"]]);
		assert.equal(focused.draft(), "", "the shortcut does not add the question to a subagent composer");

		const returned = harness({ artifactsDir: single, open: async () => feedback("Give an example.") });
		await returned.focus("child");
		await returned.focus(undefined);
		await returned.shortcut();
		assert.deepEqual(returned.notices, []);
		assert.equal(returned.draft(), "/btw Give an example.", "returning to the main view restores the shortcut");

		const focusDuringPicker = harness({
			artifactsDir,
			pick: async (labels): Promise<string | undefined> => {
				await focusDuringPicker.focus("child");
				return labels[0];
			},
		});
		await focusDuringPicker.command();
		assert.deepEqual(focusDuringPicker.notices, [[switchView, "info"]]);
		assert.equal(focusDuringPicker.draft(), "", "a change of view in the picker stops annotation before the overlay opens");

		const lateFocus = harness({
			artifactsDir: single,
			open: async (): Promise<AnnotationTextResult> => {
				await lateFocus.focus("child");
				return feedback("Give an example.");
			},
		});
		await lateFocus.shortcut();
		assert.deepEqual(lateFocus.notices, [[
			"Switch to the main view and run /btw-annotate again; your notes are kept as an /annotate draft",
			"info",
		]]);
		assert.equal(lateFocus.draft(), "", "a change of view while annotating cannot route the question to a subagent");

		const existing = "Keep this draft\nexactly as written. ";
		const occupied = harness({
			artifactsDir: single,
			draft: existing,
			open: async request => {
				assert.deepEqual(request.source, { kind: "text", text: "Sort answer", label: "/btw answer" });
				return feedback("Give an example.");
			},
		});
		await occupied.command();
		assert.deepEqual(occupied.notices, [[blocked, "info"]]);
		assert.equal(occupied.draft(), existing, "a pre-existing composer draft stays unchanged");

		const cancelledPicker = harness({ artifactsDir, draft: existing, pick: () => undefined });
		await cancelledPicker.command();
		assert.deepEqual(cancelledPicker.notices, []);
		assert.equal(cancelledPicker.draft(), existing, "a cancelled picker leaves the draft alone");

		for (const result of [undefined, feedback(undefined)]) {
			const noFeedback = harness({ artifactsDir: single, draft: existing, open: async () => result });
			await noFeedback.command();
			assert.equal(noFeedback.draft(), existing, "cancelled or empty annotation feedback does not change the draft");
			assert.deepEqual(noFeedback.notices, []);
		}

		const empty = harness({ artifactsDir: join(root, "missing") });
		await empty.command();
		assert.equal(empty.draft(), "");
		assert.deepEqual(empty.notices, [[noTopic, "info"]]);

		const failed = harness({ artifactsDir: single, open: async () => { throw new Error("Overlay unavailable"); } });
		await failed.command();
		assert.equal(failed.draft(), "");
		assert.deepEqual(failed.notices, [["Overlay unavailable", "error"]]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
	console.log("BTW annotation verification passed.");
}
