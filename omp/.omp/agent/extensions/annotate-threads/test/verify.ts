import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import type { AgentViewChangedEvent, AnnotationTextResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import register from "../index";

type Context = ExtensionCommandContext;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Shortcut = Parameters<ExtensionAPI["registerShortcut"]>[1];
type Message = { role: "user" | "assistant" | "toolResult"; content: { type: "text"; text: string }[] };
type EntryData = { type: "message"; message: Message } | { type: "model_usage" | "custom_message" | "compaction" | "branch_summary" };
type Event = AgentViewChangedEvent
	| { type: "session_tree"; oldLeafId: string | null; newLeafId: string | null }
	| { type: "message_end"; message: { role: "user" } };
type EventHandler = (event: Event, ctx: Context) => void | Promise<void>;
type Entry = EntryData & { id: string; parentId: string | null };
type Scenario = {
	open?: Context["annotations"]["open"];
	select?: (choices: string[]) => string | undefined;
	edit?: (draft: string) => string | undefined;
	confirm?: boolean;
	cancelNavigation?: boolean;
	recordUsage?: boolean;
	promptMetadata?: boolean;
	beforeReply?: () => Promise<void>;
};

const notes: AnnotationTextResult["annotations"] = [
	{ quote: "Use a shared cache", line: 1, note: "Who owns invalidation?" },
	{ note: "Explain how the plan rolls back." },
];

function text(entry: Entry | undefined) {
	return entry?.type === "message" ? entry.message.content[0]?.text ?? "" : "";
}

function session(anchorKind?: "tool call") {
	const entries = new Map<string, Entry>();
	let leaf: string | null = null;
	function appendEntry(data: EntryData) {
		const entry: Entry = { ...data, id: `entry-${entries.size + 1}`, parentId: leaf };
		entries.set(entry.id, entry);
		leaf = entry.id;
		return entry;
	}
	function append(role: Message["role"], content: string) {
		return appendEntry({ type: "message", message: { role, content: [{ type: "text", text: content }] } });
	}
	append("user", "What is the plan?");
	const anchor = append("assistant", "Use a shared cache\nKeep the database unchanged");
	const toolResult = anchorKind === "tool call" ? append("toolResult", "Recorded result") : undefined;
	append("assistant", "  \n");
	return {
		anchor,
		toolResult,
		append,
		appendEntry,
		getLeafId: () => leaf,
		getEntry: (id: string) => entries.get(id),
		getBranch(from = leaf) {
			const branch: Entry[] = [];
			for (let id = from; id;) {
				const entry = entries.get(id)!;
				branch.push(entry);
				id = entry.parentId;
			}
			return branch.reverse();
		},
		navigate(id: string) {
			const entry = entries.get(id);
			assert.ok(entry, `Entry ${id} must exist before navigation`);
			if (entry.type === "message" && entry.message.role === "user") leaf = entry.parentId;
			else leaf = toolResult && id === anchor.id ? toolResult.id : id;
		},
	};
}

function harness(artifacts: string, tree = session(), scenario: Scenario = {}) {
	const commands = new Map<string, Command>();
	const shortcuts = new Map<string, Shortcut>();
	const notices: Parameters<Context["ui"]["notify"]>[] = [];
	const drafts: string[] = [];
	const sent: string[] = [];
	const menus: string[][] = [];
	const handlers = new Map<Event["type"], EventHandler>();
	const emit = async (event: Event) => { await handlers.get(event.type)?.(event, ctx as Context); };
	async function navigate(id: string, options?: { summarize?: boolean }) {
		if (scenario.cancelNavigation) return { cancelled: true };
		const oldLeafId = tree.getLeafId();
		tree.navigate(id);
		if (options?.summarize) tree.appendEntry({ type: "branch_summary" });
		const newLeafId = tree.getLeafId();
		if (oldLeafId !== newLeafId) await emit({ type: "session_tree", oldLeafId, newLeafId });
		return { cancelled: false };
	}
	const api = {
		registerCommand: (name, command) => { commands.set(name, command); },
		registerShortcut: (key, shortcut) => { shortcuts.set(key, shortcut); },
		sendUserMessage: async prompt => {
			assert.ok(!Array.isArray(prompt), "annotation prompts are sent as text");
			if (scenario.promptMetadata) {
				tree.appendEntry({ type: "custom_message" });
				tree.appendEntry({ type: "compaction" });
			}
			const emitted = emit({ type: "message_end", message: { role: "user" } });
			tree.append("user", prompt);
			sent.push(prompt);
			await emitted;
			await scenario.beforeReply?.();
			tree.append("assistant", `Answer to: ${prompt.split("\n")[0]}`);
		},
		on: (event: Event["type"], handler: EventHandler) => { handlers.set(event, handler); },
	} satisfies Pick<ExtensionAPI, "registerCommand" | "registerShortcut" | "sendUserMessage"> & { on(event: Event["type"], handler: EventHandler): void };
	register(api as ExtensionAPI);
	const ctx = {
		agent: { kind: "main", id: "main", name: "main", depth: 0 },
		sessionManager: { getArtifactsDir: () => artifacts, getLeafId: tree.getLeafId, getEntry: tree.getEntry, getBranch: tree.getBranch, flush: async () => {} },
		waitForIdle: async () => {},
		navigateTree: navigate,
		annotations: { open: scenario.open ?? (() => assert.fail("An annotation overlay should not open")) },
		runEphemeralTurn: async (options: Parameters<NonNullable<Context["runEphemeralTurn"]>>[0]) => {
			const branch = tree.getBranch();
			if (options.tools === false && branch.some(entry => entry.type === "message" && entry.message.role === "toolResult")) {
				throw new Error("The provider rejected tool opt-out with tool results in history");
			}
			const replyText = `Draft from ${text(branch.at(-1))}`;
			if (scenario.recordUsage) tree.appendEntry({ type: "model_usage" });
			return { replyText };
		},
		ui: {
			notify: (...notice: Parameters<Context["ui"]["notify"]>) => notices.push(notice),
			select: async (_title: string, choices: string[]) => {
				menus.push(choices);
				return scenario.select?.(choices);
			},
			editor: async (_title: string, draft: string) => {
				drafts.push(draft);
				return scenario.edit?.(draft);
			},
			confirm: async () => scenario.confirm ?? false,
		},
	};
	return {
		command(args = "") {
			const command = commands.get("annotate-threads");
			assert.ok(command, "/annotate-threads must be available");
			return command.handler(args, ctx as Context);
		},
		pressShortcut(key: string) {
			const shortcut = shortcuts.get(key);
			assert.ok(shortcut, `${key} must start annotation threads`);
			return shortcut.handler(ctx as Context);
		},
		async focusSubagent() {
			await emit({ type: "agent_view_changed", agentId: "child", previousAgentId: undefined, sessionId: "child" });
		},
		navigate,
		sent, drafts, menus, notices,
	};
}

function feedback(annotations = notes): AnnotationTextResult {
	return { kind: "text", annotations, delivered: "none", review: false, text: "Overlay feedback must not go to the agent" };
}

export async function verifyAnnotationThreadShortcut(key: string): Promise<void> {
	const artifacts = await mkdtemp(join(tmpdir(), "omp-annotate-thread-shortcut-"));
	try {
		const tree = session();
		const opened: Parameters<Context["annotations"]["open"]>[0][] = [];
		const run = harness(artifacts, tree, {
			open: async options => {
				opened.push(options);
				return feedback();
			},
		});

		await run.pressShortcut(key);
		const branch = tree.getBranch();
		const prompt = branch.at(-2);
		assert.equal(prompt?.parentId, tree.anchor.id);
		assert.match(text(prompt), /^Annotation thread 1 of 2.+\n> Use a shared cache\nNote: Who owns invalidation\?/);
		assert.deepEqual(run.menus, []);

		await run.pressShortcut(key);
		assert.deepEqual(opened, [{ source: { kind: "last" }, deliver: "none" }]);
		assert.match(run.menus[0]?.[0] ?? "", /1.+open.+Use a shared cache/i);
		assert.match(run.menus[0]?.[1] ?? "", /2.+pending.+whole reply/i);
		assert.deepEqual(tree.getBranch(), branch, "opening the menu must not send another thread prompt");
		assert.deepEqual(run.notices, []);
	} finally {
		await rm(artifacts, { recursive: true, force: true });
	}
}

export default async function verifyAnnotateThreads(): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "omp-annotate-threads-"));
	const failures: string[] = [];
	async function check(name: string, scenario: () => Promise<void>) {
		try {
			await scenario();
		} catch (error) {
			failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	try {
		const artifacts = join(root, "run");
		const tree = session();
		const start = harness(artifacts, tree, {
			open: async options => {
				assert.deepEqual(options, { source: { kind: "last" }, deliver: "none" });
				return feedback();
			},
		});
		await start.command();
		const first = tree.getBranch().at(-2)!;
		assert.equal(first.parentId, tree.anchor.id);
		assert.match(text(first), /Annotation thread 1 of 2.+\n> Use a shared cache\nNote: Who owns invalidation\?/);
		assert.match(text(first), /read-only commands/i);
		assert.match(text(first), /do not change files/i);
		assert.doesNotMatch(text(first), /rolls back|Overlay feedback/);
		assert.deepEqual(start.notices, []);

		const resume = harness(artifacts, tree, { edit: () => undefined });
		const beforeCancel = tree.getBranch();
		await resume.command();
		assert.match(resume.menus[0]![0]!, /1.+open.+Use a shared cache/i);
		assert.match(resume.menus[0]![1]!, /2.+pending.+whole reply/i);
		assert.ok(!resume.menus[0]!.includes("Send conclusions"));
		await resume.command("done");
		assert.match(resume.drafts[0]!, /Answer to: Annotation thread 1 of 2/);
		assert.deepEqual(tree.getBranch(), beforeCancel, "cancelling the conclusion keeps the thread open");
		assert.deepEqual(resume.sent, []);
		await resume.command();
		assert.deepEqual(resume.menus[1], resume.menus[0]);

		const completeFirst = harness(artifacts, tree, { recordUsage: true, edit: () => "The cache owner handles invalidation." });
		await completeFirst.command("done");
		const second = tree.getBranch().at(-2)!;
		assert.equal(second.parentId, tree.anchor.id);
		assert.ok(!tree.getBranch().some(entry => entry.id === first.id));
		assert.match(text(second), /Annotation thread 2 of 2.+\n> \(the whole reply\)\nNote: Explain how the plan rolls back\./);
		assert.doesNotMatch(text(second), /invalidation/);

		const secondLeaf = tree.append("assistant", "Thread two follow-up");
		await harness(artifacts, tree, { select: choices => choices[0] }).command();
		assert.deepEqual(tree.getBranch().filter(entry => entry.type !== "model_usage"), beforeCancel, "a done thread resumes without resending its prompt");
		await harness(artifacts, tree, { select: choices => choices[1] }).command();
		assert.equal(tree.getBranch().at(-1)?.id, secondLeaf.id, "switching back keeps follow-up messages");

		await check("selecting the current thread gives next steps without moving the tree", async () => {
			const current = harness(artifacts, tree, { select: choices => choices[1] });
			const branch = tree.getBranch();
			await current.pressShortcut("alt+shift+a");
			assert.deepEqual(tree.getBranch(), branch, "selecting the current thread keeps its follow-up messages");
			assert.deepEqual(current.notices, [[
				"You are in thread 2 of 2. Reply here to continue, or run /annotate-threads done to conclude it.",
				"info",
			]]);
		});

		await check("the menu marks only the current branch's thread", async () => {
			const current = harness(artifacts, tree);
			await current.command();
			assert.match(current.menus[0]?.[0] ?? "", /^1\. \[done\] Use a shared cache$/);
			assert.match(current.menus[0]?.[1] ?? "", /^2\. \[open, current\] \(the whole reply\)$/);
		});

		const completeSecond = harness(artifacts, tree, {
			edit: draft => draft.startsWith("Draft from") ? "Rollback restores the previous version." : undefined,
		});
		await completeSecond.command("done");
		assert.match(completeSecond.drafts[0]!, /Thread two follow-up/);
		assert.deepEqual(completeSecond.sent, [], "cancelling the combined conclusion does not send it");
		assert.match(completeSecond.drafts[1]!, /## Thread 1: "Use a shared cache"\nNote: Who owns invalidation\?\nConclusion: The cache owner handles invalidation\./);
		assert.match(completeSecond.drafts[1]!, /## Thread 2: "\(the whole reply\)"\nNote: Explain how the plan rolls back\.\nConclusion: Rollback restores the previous version\./);
		assert.equal(tree.getBranch().at(-1)?.id, secondLeaf.id);

		const send = harness(artifacts, tree, {
			select: choices => choices.find(choice => choice === "Send conclusions"),
			edit: draft => `${draft}\n\nKeep the original plan scope.`,
		});
		await send.command();
		assert.match(send.menus[0]![0]!, /1.+done/i);
		assert.match(send.menus[0]![1]!, /2.+done/i);
		assert.equal(send.drafts[0], completeSecond.drafts[1]);
		const conclusion = tree.getBranch().at(-2)!;
		assert.equal(conclusion.parentId, tree.anchor.id);
		assert.ok(!tree.getBranch().some(entry => entry.id === first.id || entry.id === second.id));
		assert.equal(text(conclusion), `${send.drafts[0]}\n\nKeep the original plan scope.`);
		const cleared = harness(artifacts, tree, { open: async () => feedback([]) });
		await cleared.command("done");
		assert.match(cleared.notices[0]?.[0] ?? "", /no active/i);
		await cleared.command();
		assert.match(cleared.notices[1]?.[0] ?? "", /no notes/i);

		const refused = harness(join(root, "refused"));
		await refused.focusSubagent();
		await refused.command();
		assert.match(refused.notices[0]?.[0] ?? "", /main view/i);
		assert.deepEqual(refused.sent, []);

		const unswitched = session();
		const originalBranch = unswitched.getBranch();
		const abandonPath = join(root, "abandon");
		await harness(abandonPath, unswitched, { open: async () => feedback(), cancelNavigation: true }).command();
		assert.deepEqual(unswitched.getBranch(), originalBranch, "a cancelled tree move never sends a prompt to the old branch");
		await assert.rejects(access(join(abandonPath, "annotate-threads.json")), { code: "ENOENT" });
		await harness(abandonPath, unswitched, { open: async () => feedback() }).command();
		const branchBeforeAbandon = unswitched.getBranch();
		const abandon = harness(abandonPath, unswitched, { select: () => "Abandon threads", confirm: true });
		await abandon.command();
		assert.match(abandon.menus[0]![1]!, /2.+pending/i);
		assert.deepEqual(unswitched.getBranch(), branchBeforeAbandon);
		await abandon.command("done");
		assert.match(abandon.notices[0]?.[0] ?? "", /no active/i);

		const broken = join(root, "broken");
		await mkdir(broken);
		await writeFile(join(broken, "annotate-threads.json"), JSON.stringify({ anchorId: "entry-2", threads: [{ status: "done" }] }));
		const invalid = harness(broken);
		await invalid.command();
		assert.match(invalid.notices[0]?.[0] ?? "", /invalid|corrupt/i);
		assert.deepEqual(invalid.sent, []);

		await check("pre-prompt notices and compaction do not hide the thread or final prompt", async () => {
			const dir = join(root, "pre-prompt");
			const tree = session();
			const start = harness(dir, tree, { open: async () => feedback(notes.slice(0, 1)), promptMetadata: true });
			await start.command();
			const branch = tree.getBranch();
			assert.deepEqual(branch.slice(-4).map(entry => entry.type), ["custom_message", "compaction", "message", "message"]);
			const finish = harness(dir, tree, { edit: draft => draft, promptMetadata: true });
			await finish.command();
			assert.match(finish.menus[0]?.[0] ?? "", /\[open, current\]/);
			await finish.command("done");
			assert.match(text(tree.getBranch().at(-2)), /^Conclusions from 1 annotation threads/);
			assert.ok(!tree.getBranch().some(entry => entry.id === branch.at(-2)?.id || entry.type === "branch_summary"));
			await assert.rejects(access(join(dir, "annotate-threads.json")), { code: "ENOENT" });
		});

		await check("a reply with recorded tool results uses the end of its tool batch as the anchor", async () => {
			const dir = join(root, "tool-anchor");
			const tree = session("tool call");
			await harness(dir, tree, { open: async () => feedback() }).command();
			const first = tree.getBranch().at(-2);
			assert.equal(first?.parentId, tree.toolResult?.id);
			assert.match(text(first), /^Annotation thread 1 of 2/);
			const finish = harness(dir, tree, { edit: () => "Preserve the tool result." });
			await finish.command("done");
			const second = tree.getBranch().at(-2);
			assert.equal(second?.parentId, tree.toolResult?.id);
			assert.match(text(second), /^Annotation thread 2 of 2/);
			assert.ok(!tree.getBranch().some(entry => entry.id === first?.id || entry.type === "branch_summary"));
		});

		await check("a manual tree switch saves the branch just left", async () => {
			const dir = join(root, "manual-switch");
			const tree = session();
			await harness(dir, tree, { open: async () => feedback() }).command();
			const firstLeaf = tree.getLeafId()!;
			await harness(dir, tree, { select: choices => choices[1] }).command();
			const secondLeaf = tree.getLeafId()!;
			const manual = harness(dir, tree);
			await manual.navigate(firstLeaf);
			tree.append("user", "Show the current owner.");
			const latest = tree.append("assistant", "The shared cache team owns it.");
			await manual.navigate(secondLeaf);
			await harness(dir, tree, { select: choices => choices[0] }).command();
			assert.equal(tree.getLeafId(), latest.id, "the menu must not rewind to the older reply");
		});

		for (const [name, state] of [
			["missing anchor", { anchorId: "missing", threads: [{ status: "pending", ...notes[0] }] }],
			["missing first message", { anchorId: "entry-2", threads: [{ status: "open", firstId: "missing", leafId: "missing", ...notes[0] }] }],
		] as const) {
			await check(`a copied run with a ${name} is cleared`, async () => {
				const dir = join(root, name);
				const statePath = join(dir, "annotate-threads.json");
				await mkdir(dir);
				await writeFile(statePath, JSON.stringify(state));
				const copied = harness(dir);
				await copied.command("done");
				assert.match(copied.notices[0]?.[0] ?? "", /missing|no longer|not in this session/i);
				await assert.rejects(access(statePath), { code: "ENOENT" });
				assert.deepEqual(copied.sent, []);
			});
		}

		await check("invalid JSON can be abandoned only after confirmation", async () => {
			const dir = join(root, "invalid-json");
			const statePath = join(dir, "annotate-threads.json");
			await mkdir(dir);
			await writeFile(statePath, "{broken");
			const select = (choices: string[]) => choices.find(choice => choice === "Abandon threads");
			const cancel = harness(dir, session(), { select, confirm: false });
			await cancel.command();
			assert.ok(cancel.menus[0]?.includes("Abandon threads"));
			assert.equal(await readFile(statePath, "utf8"), "{broken");
			await harness(dir, session(), { select, confirm: true }).command();
			await assert.rejects(access(statePath), { code: "ENOENT" });
		});

		await check("the accepted thread is saved before the model replies", async () => {
			const dir = join(root, "first-accepted");
			const tree = session();
			const restarted = harness(dir, {
				...tree,
				getBranch: () => tree.getBranch(tree.anchor.id),
				getLeafId: () => tree.anchor.id,
			});
			await harness(dir, tree, {
				open: async () => feedback(),
				beforeReply: async () => { await restarted.command(); },
			}).command();
			assert.match(restarted.menus[0]?.[0] ?? "", /^1\. \[open\]/, "an exit during inference must not leave the thread pending");
		});

		await check("the accepted final prompt clears the run before the model replies", async () => {
			const dir = join(root, "final-accepted");
			const tree = session();
			await harness(dir, tree, { open: async () => feedback(notes.slice(0, 1)) }).command();
			const restarted = harness(dir, tree);
			const finish = harness(dir, tree, {
				edit: draft => draft,
				beforeReply: async () => { await restarted.command("done"); },
			});
			await finish.command("done");
			assert.match(text(tree.getBranch().at(-2)), /^Conclusions from 1 annotation threads/);
			assert.deepEqual(restarted.notices, [["No active annotation threads", "info"]]);
		});

		await check("a recorded prompt can recover a pending thread after an interruption", async () => {
			const dir = join(root, "interrupted");
			const tree = session();
			await harness(dir, tree, { open: async () => feedback() }).command();
			const first = tree.getBranch().at(-2)!;
			await writeFile(join(dir, "annotate-threads.json"), JSON.stringify({
				anchorId: tree.anchor.id, threads: notes.map(note => ({ ...note, status: "pending" })),
			}));
			const recovered = harness(dir, tree, { edit: () => "Use the existing thread." });
			await recovered.command("done");
			assert.match(text(tree.getBranch().at(-2)), /^Annotation thread 2 of 2/);
			assert.ok(!tree.getBranch().some(entry => entry.id === first.id));
		});
		assert.deepEqual(failures, []);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
	console.log("Annotation thread verification passed.");
}
