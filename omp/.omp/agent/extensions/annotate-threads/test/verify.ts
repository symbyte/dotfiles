import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeybindingsManager, type ExtensionAPI, type ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { createAnnotationsAPI } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/api";
import { loadAnnotationDrafts } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/draft-store";
import type { AgentViewChangedEvent, AnnotationOpenRequest, AnnotationResult, AnnotationTextResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import register from "../index";

type Context = ExtensionCommandContext;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Shortcut = Parameters<ExtensionAPI["registerShortcut"]>[1];
type TextBlock = { type: "text"; text: string };
type ToolCall = { type: "toolCall"; id: string; name: string; arguments: { i: string; path: string } };
type Message = { role: "user" | "assistant" | "toolResult"; content: (TextBlock | ToolCall)[]; timestamp?: number; stopReason?: "stop" | "toolUse" | "aborted" | "error" };
type EntryData =
	| { type: "message"; message: Message }
	| { type: "custom_message"; display: boolean; content: string }
	| { type: "custom"; data: string }
	| { type: "model_usage" | "compaction" | "branch_summary" };
type Event = AgentViewChangedEvent
	| { type: "session_tree"; oldLeafId: string | null; newLeafId: string | null }
	| { type: "message_start" | "message_end"; message: Message }
	| { type: "message_update"; message: Message; assistantMessageEvent: { type: "text_delta"; delta: string } };
type EventHandler = (event: Event, ctx: Context) => void | Promise<void>;
type Entry = EntryData & { id: string; parentId: string | null };
type HistoryView = {
	screen(): string | undefined;
	press(key: string): void;
	resize(columns: number, rows: number): void;
	waitFor(expected: RegExp | "closed"): Promise<string>;
};
type StreamView = Pick<HistoryView, "screen" | "press"> & {
	update(text: string, delta?: string): Promise<void>;
};
type Scenario = {
	mode?: Context["mode"];
	open?: Context["annotations"]["open"];
	realAnnotations?: boolean;
	annotationKeys?: string[];
	select?: (choices: string[]) => string | undefined;
	edit?: (draft: string, title: string) => string | undefined;
	draft?: (prompt: string) => string | Promise<string>;
	keybindings?: ConstructorParameters<typeof KeybindingsManager>[0];
	confirm?: boolean;
	cancelNavigation?: boolean;
	recordUsage?: boolean;
	promptMetadata?: boolean;
	beforeReply?: () => Promise<void>;
	view?: (view: HistoryView) => void | Promise<void>;
	respond?: (prompt: string) => Message[];
	stream?: (event: { type: "message_start" | "message_end"; message: Message }, view: StreamView) => Promise<void>;
	rows?: number;
	afterReply?: () => void;
};

const notes: AnnotationTextResult["annotations"] = [
	{ quote: "Use a shared cache", line: 1, note: "Who owns invalidation?" },
	{ note: "Explain how the plan rolls back." },
];

async function replyIn(view: HistoryView, question: string) {
	view.press("r");
	assert.match(view.screen() ?? "", /Reply to thread \d+/, "r shows the reply field in the same view");
	for (const key of question) view.press(key);
	view.press("\r");
	return view.waitFor(/r reply · d conclude · Esc close/);
}

async function saveConclusion(view: HistoryView, next: RegExp) {
	await view.waitFor(/Conclusion for thread \d+ · Enter save/);
	view.press("\r");
	return view.waitFor(next);
}

function text(entry: Entry | undefined) {
	const block = entry?.type === "message" ? entry.message.content[0] : undefined;
	return block?.type === "text" ? block.text : "";
}

function session(anchorKind?: "tool call") {
	const entries = new Map<string, Entry>();
	let leaf: string | null = null;
	function appendEntry<T extends EntryData>(data: T) {
		const entry = { ...data, id: `entry-${entries.size + 1}`, parentId: leaf };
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
	const replyTitles: string[] = [];
	const sidePrompts: string[] = [];
	const menus: string[][] = [];
	const moves: string[] = [];
	const views: { leafId: string | null; screen: string; overlay: boolean | undefined }[] = [];
	const annotationScreens: string[] = [];
	const viewErrors: unknown[] = [];
	let viewCount = 0;
	let composerText = "Keep this main composer draft.";
	const handlers = new Map<Event["type"], EventHandler>();
	let visible: HistoryView | undefined;
	const emit = async (event: Event) => { await handlers.get(event.type)?.(event, ctx as Context); };
	async function navigate(id: string, options?: { summarize?: boolean }) {
		if (scenario.cancelNavigation) return { cancelled: true };
		moves.push(id);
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
				tree.appendEntry({ type: "custom_message", display: false, content: "Pre-prompt notice" });
				tree.appendEntry({ type: "compaction" });
			}
			const user: Message = { role: "user", content: [{ type: "text", text: prompt }] };
			const admitted = emit({ type: "message_end", message: user });
			tree.appendEntry({ type: "message", message: user });
			sent.push(prompt);
			await admitted;
			await scenario.beforeReply?.();
			const answers = scenario.respond?.(prompt) ?? [{ role: "assistant", content: [{ type: "text", text: `Answer to: ${prompt.split("\n")[0]}` }] }];
			for (const [index, answer] of answers.entries()) {
				const message = { ...answer, timestamp: index + 1 };
				const driver: StreamView = {
					screen: () => visible?.screen(),
					press: key => visible?.press(key),
					update: (text, delta = text) => emit({
						type: "message_update", message: { ...message, content: [{ type: "text", text }] },
						assistantMessageEvent: { type: "text_delta", delta },
					}),
				};
				const start = { type: "message_start", message } as const;
				await emit(start);
				await scenario.stream?.(start, driver);
				tree.appendEntry({ type: "message", message });
				const end = { type: "message_end", message } as const;
				await emit(end);
				await scenario.stream?.(end, driver);
			}
			scenario.afterReply?.();
		},
		on: (event: Event["type"], handler: EventHandler) => { handlers.set(event, handler); },
	} satisfies Pick<ExtensionAPI, "registerCommand" | "registerShortcut" | "sendUserMessage"> & { on(event: Event["type"], handler: EventHandler): void };
	register(api as ExtensionAPI);
	const ctx = {
		mode: scenario.mode ?? "tui",
		hasUI: true,
		agent: { kind: "main", id: "main", name: "main", depth: 0 },
		sessionManager: {
			getArtifactsDir: () => artifacts,
			getSessionId: () => "thread-test",
			getLeafId: tree.getLeafId,
			getEntry: tree.getEntry,
			getBranch: tree.getBranch,
			ensureOnDisk: async () => {},
			flush: async () => {},
		},
		isIdle: () => true,
		abort: () => assert.fail("The operator did not interrupt the thread"),
		waitForIdle: async () => {},
		navigateTree: navigate,
		annotations: {
			open(request: AnnotationOpenRequest): Promise<AnnotationResult | undefined> {
				if (scenario.realAnnotations) {
					return createAnnotationsAPI(() => ctx as Context, () => assert.fail("The annotation must not send")).open(request);
				}
				return (scenario.open ?? (() => assert.fail("An annotation overlay should not open")))(request);
			},
		},
		runEphemeralTurn: async (options: Parameters<NonNullable<Context["runEphemeralTurn"]>>[0]) => {
			const branch = tree.getBranch();
			if (options.tools === false && branch.some(entry => entry.type === "message" && entry.message.role === "toolResult")) {
				throw new Error("The provider rejected tool opt-out with tool results in history");
			}
			sidePrompts.push(options.promptText);
			const replyText = scenario.draft ? await scenario.draft(options.promptText) : `Draft from ${options.promptText}`;
			if (scenario.recordUsage) tree.appendEntry({ type: "model_usage" });
			return { replyText };
		},
		ui: {
			notify: (...notice: Parameters<Context["ui"]["notify"]>) => notices.push(notice),
			custom: async (
				factory: (...args: Parameters<Parameters<Context["ui"]["custom"]>[0]>) =>
					UiNode | { render(width: number): string[]; handleInput(data: string): void; dispose?(): void },
				options?: Parameters<Context["ui"]["custom"]>[1],
			) => {
				const result = Promise.withResolvers<unknown>();
				let closed = false;
				let ready = false;
				let screen = "";
				let columns = 100;
				let rows = scenario.rows ?? 80;
				let driving: Promise<void> | undefined;
				let onFrame: (() => void) | undefined;
				const frame: HistoryView = {
					screen: () => closed ? undefined : screen,
					press(key) { if (!closed && !("kind" in view)) view.handleInput(key); render(); },
					resize(width, height) { columns = width; rows = height; render(); },
					async waitFor(expected) {
						const matches = () => expected === "closed" ? closed : !closed && expected.test(screen);
						if (matches()) return screen;
						const { promise, resolve, reject } = Promise.withResolvers<string>();
						const timer = setTimeout(() => reject(new Error(`No view frame matched ${expected}:\n${frame.screen()}`)), 1000);
						onFrame = () => { if (matches()) resolve(screen); };
						try {
							return await promise;
						} finally {
							clearTimeout(timer);
							onFrame = undefined;
						}
					},
				};
				function render() {
					if (closed || "kind" in view) return;
					screen = view.render(columns).map(row => Bun.stripANSI(row).trimEnd()).join("\n");
					onFrame?.();
					if (ready || screen.includes("running · Esc close view")) return;
					ready = true;
					views.push({ leafId: tree.getLeafId(), screen, overlay: options?.overlay });
					if (!drive) frame.press("\x1b");
					else driving = Promise.resolve().then(async () => {
						try {
							await drive(frame);
						} catch (error) {
							viewErrors.push(error);
						} finally {
							frame.press("\x1b");
							frame.press("\x1b");
						}
					});
				}
				const ui = { size: () => ({ columns, rows }), requestRender: render, suspend: async <T>(run: () => T) => run() };
				const theme = currentTheme();
				const view = factory(ui, theme, new KeybindingsManager(scenario.keybindings), value => {
					closed = true;
					if (!("kind" in view)) view.dispose?.();
					onFrame?.();
					visible = undefined;
					result.resolve(value);
				});
				if ("kind" in view) {
					try {
						if (scenario.realAnnotations || scenario.annotationKeys) {
							annotationScreens.push(paintNode(staticEnvironment(theme), view, columns, rows).rows.map(row => Bun.stripANSI(row)).join("\n"));
						}
						for (const raw of scenario.annotationKeys ?? []) {
							const key = decodeKey(raw, { backspaceIsCtrl: false });
							assert.ok(key);
							assert.ok(view.handlers.onKey?.(key));
						}
						const feedback = await scenario.open?.({ source: { kind: "last" }, deliver: "none" });
						if (feedback?.kind === "text") return { action: "paste", annotations: feedback.annotations };
						return undefined;
					} finally {
						view.dispose();
					}
				}
				const drive = viewCount++ === 0 ? scenario.view : undefined;
				visible = frame;
				render();
				const value = await result.promise;
				await driving;
				return value;
			},
			select: async (_title: string, choices: string[]) => {
				menus.push(choices);
				return scenario.select?.(choices);
			},
			getEditorText: () => composerText,
			setEditorText: (text: string) => { composerText = text; },
			input: async (title: string) => {
				replyTitles.push(title);
				return undefined;
			},
			editor: async (title: string, draft: string) => {
				drafts.push(draft);
				return scenario.edit?.(draft, title);
			},
			confirm: async () => scenario.confirm ?? false,
		},
	};
	return {
		async command(args = "") {
			const command = commands.get("annotate-threads");
			assert.ok(command, "/annotate-threads must be available");
			await command.handler(args, ctx as Context);
			if (viewErrors.length) throw viewErrors[0];
		},
		pressShortcut(key: string) {
			const shortcut = shortcuts.get(key);
			assert.ok(shortcut, `${key} must start annotation threads`);
			return shortcut.handler(ctx as Context);
		},
		async focusSubagent() {
			await emit({ type: "agent_view_changed", agentId: "child", previousAgentId: undefined, sessionId: "child" });
		},
		async composer(question: string, answer: string) {
			for (const { message } of [tree.append("user", question), tree.append("assistant", answer)]) {
				await emit({ type: "message_end", message });
			}
		},
		plainAnnotation: () => ctx.annotations.open({ source: { kind: "last" }, deliver: "none" }),
		annotationDrafts: () => loadAnnotationDrafts(ctx.sessionManager),
		navigate,
		viewCount: () => viewCount,
		composerText: () => composerText,
		sent, drafts, menus, notices, moves, views, annotationScreens, replyTitles, sidePrompts,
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

function toolTurn(prompt: string, stopReason: Message["stopReason"] = "stop"): Message[] {
	return [
		{ role: "assistant", stopReason: "toolUse", content: [
			{ type: "text", text: "I will check the rollback steps." },
			{ type: "toolCall", id: "verify-read", name: "read", arguments: { i: "Reading rollback steps", path: "runbook.md" } },
		] },
		{ role: "toolResult", content: [{ type: "text", text: "Tool output that should not be shown" }] },
		{ role: "assistant", stopReason, content: [
			{ type: "text", text: `Final **decision** for ${prompt.split("\n")[0]}` },
			{ type: "text", text: "Use the previous version." },
		] },
	];
}

async function readState(dir: string) {
	return JSON.parse(await readFile(join(dir, "annotate-threads.json"), "utf8"));
}

async function savedConclusions(dir: string) {
	const tree = session();
	const threads = notes.map((note, index) => {
		tree.navigate(tree.anchor.id);
		const first = tree.append("user", note.note);
		const last = tree.append("assistant", "Thread reply");
		const conclusion = index === 0 ? "The **cache owner** handles invalidation." : "Restore the previous version.";
		return { ...note, status: "done", firstId: first.id, leafId: last.id, conclusion };
	});
	await mkdir(dir);
	await writeFile(join(dir, "annotate-threads.json"), JSON.stringify({ anchorId: tree.anchor.id, threads }));
	return tree;
}

const combinedMessage = [
	"Conclusions from 2 annotation threads about your reply above. Each thread ran on its own branch, so you have not seen them. Act on these conclusions.",
	'## Thread 1: "Use a shared cache"\nNote: Who owns invalidation?\nConclusion: The **cache owner** handles invalidation.',
	'## Thread 2: "(the whole reply)"\nNote: Explain how the plan rolls back.\nConclusion: Restore the previous version.',
].join("\n\n");

const selectConclusions = (choices: string[]) => choices.find(choice => choice === "Send conclusions");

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
		await check("only the thread-start overlay identifies annotation threads", async () => {
			const run = harness(join(root, "annotation-labels"), session(), { realAnnotations: true });
			await run.plainAnnotation();
			await run.command();
			const [plain, threads] = run.annotationScreens;
			assert.match(plain ?? "", /^.*Annotate Text.*\n.*Latest assistant reply/);
			assert.doesNotMatch(plain ?? "", /Annotate Threads/);
			assert.match(threads ?? "", /^.*Annotate Text.*\n.*Annotate Threads.*Latest assistant reply/);
			assert.match(threads ?? "", /Use a shared cache/);
		});

		await check("a saved thread-start draft keeps its note but not the thread-only label", async () => {
			const run = harness(join(root, "annotation-draft-label"), session(), {
				annotationKeys: ["a", ..."Clarify the cache owner", "\r"],
			});
			await run.command();
			const [draft] = await run.annotationDrafts();
			assert.equal(draft?.state.annotations[0]?.annotation.note, "Clarify the cache owner");
			assert.equal(draft?.source.kind === "text" && draft.source.source.label, "Latest assistant reply");
			assert.deepEqual(run.sent, []);
		});

		await check("the first turn logs the note and only the final assistant message", async () => {
			const dir = join(root, "initial-log");
			const run = harness(dir, session(), { open: async () => feedback(), respond: toolTurn });
			await run.command();
			const screen = run.views[0]?.screen ?? "";
			assert.match(screen, /^Thread 1 of 2 · open\nQuote: Use a shared cache\nNote: Who owns invalidation\?/);
			assert.match(screen, /Agent\nFinal decision for Annotation thread 1 of 2 about your reply above\.\nUse the previous version\./);
			assert.doesNotMatch(screen, /\nYou\n|Discuss only this note|read-only commands|I will check|Reading rollback steps|Tool output/);
			assert.deepEqual((await readState(dir)).threads[0].log, [{
				kind: "note", question: "Who owns invalidation?",
				answer: "Final **decision** for Annotation thread 1 of 2 about your reply above.\nUse the previous version.",
				status: "complete",
			}]);
		});

		await check("the quote displays Markdown without its markers and wraps to the view", async () => {
			const annotations = [{
				quote: "**Use a shared cache** to reduce repeated reads, then use `restore` to recover the previous version after a failed deployment.",
				note: "Who owns invalidation?",
			}];
			const run = harness(join(root, "markdown-quote"), session(), { open: async () => feedback(annotations) });
			await run.command();
			const rows = (run.views[0]?.screen ?? "").split("\n");
			const quote = rows.slice(1, rows.indexOf("Note: Who owns invalidation?"));
			assert.equal(quote.join(" "), "Quote: Use a shared cache to reduce repeated reads, then use restore to recover the previous version after a failed deployment.");
			assert.ok(quote.length > 1);
		});

		await check("r replies from the saved branch and updates the same log, not the composer history", async () => {
			const dir = join(root, "thread-reply");
			const tree = session();
			const question = "How do we check the rollback?";
			const start = harness(dir, tree, { open: async () => feedback() });
			await start.command();
			await start.composer("Branch-only question", "Branch-only answer");
			const threadLeaf = tree.getLeafId();
			await start.navigate(tree.anchor.id);
			let final: string | undefined;
			const reply = harness(dir, tree, {
				select: choices => choices[0],
				async view(view) { final = await replyIn(view, question); },
				respond: () => toolTurn(question),
			});
			await reply.command();
			assert.deepEqual(reply.replyTitles, [], "the main composer input must not open");
			assert.deepEqual(reply.drafts, [], "the main composer editor must not open");
			assert.equal(reply.composerText(), "Keep this main composer draft.");
			assert.equal(reply.viewCount(), 1, "the reply must not recreate the custom component");
			await check("an r reply sends the agent the thread context and the question", async () => {
				assert.deepEqual(reply.sent, [[
					"Reply in annotation thread 1 of 2 about your reply at the start of this thread.",
					"> Use a shared cache",
					"Note: Who owns invalidation?",
					"Answer only about this note. Ignore other work on this branch. Do not change files.",
					"",
					question,
				].join("\n")]);
			});
			assert.deepEqual(reply.moves, [threadLeaf]);
			assert.equal(tree.getBranch().find(entry => text(entry) === reply.sent[0])?.parentId, threadLeaf);
			const screen = final ?? "";
			await check("the reply view separates the user question from the agent label", async () => {
				assert.match(screen, /You\nHow do we check the rollback\?\n\nAgent\nFinal decision for How do we check the rollback\?\nUse the previous version\./);
			});
			assert.doesNotMatch(screen, /Branch-only|I will check|Reading rollback steps|Tool output|Reply in annotation thread|Ignore other work/);
			const state = await readState(dir);
			assert.equal(state.threads[0].leafId, tree.getLeafId());
			assert.deepEqual(state.threads[0].log.map(({ question }: { question: string }) => question), [
				"Who owns invalidation?", "How do we check the rollback?",
			]);
			const finish = harness(dir, tree, {
				async view(view) {
					await view.waitFor(/Conclusion for thread 1 · Enter save/);
					view.press("\x1b");
				},
			});
			await finish.command("done");
			assert.match(finish.sidePrompts[0] ?? "", /Use a shared cache[\s\S]*Who owns invalidation\?[\s\S]*You: How do we check the rollback\?\nAgent \(complete\):[\s\S]*Use the previous version\./);
			assert.match(finish.sidePrompts[0] ?? "", /only on (?:the|this) thread log/i);
			assert.doesNotMatch(finish.sidePrompts[0] ?? "", /Branch-only|I will check|Reading rollback steps|Tool output|Discuss only this note|Reply in annotation thread|Ignore other work/);
		});

		await check("a annotates the latest thread answer and sends the notes as one reply in the same thread", async () => {
			const dir = join(root, "thread-annotation");
			const answer = "Answer to: Annotation thread 1 of 2 about your reply above.";
			const block = `> ${answer}\nWhich cache do you mean?\n\nExplain the eviction rule.`;
			const opened: Parameters<Context["annotations"]["open"]>[0][] = [];
			let final: string | undefined;
			const run = harness(dir, session(), {
				open: async options => {
					opened.push(options);
					if (opened.length === 1) return feedback();
					return {
						kind: "text", delivered: "none", review: false, text: block,
						annotations: [{ quote: answer, line: 1, note: "Which cache do you mean?" }, { note: "Explain the eviction rule." }],
					};
				},
				async view(view) {
					await view.waitFor(/a annotate · r reply · d conclude · Esc close/);
					view.press("a");
					final = await view.waitFor(/Agent\nAnswer to: Reply in annotation thread 1[\s\S]*a annotate · r reply/);
				},
			});
			await run.command();
			assert.deepEqual(opened[1], { source: { kind: "text", text: answer, label: "Thread 1 answer" }, deliver: "none" });
			assert.equal(run.sent.length, 2, "the notes go to the agent as one message");
			assert.equal(run.sent[1], [
				"Reply in annotation thread 1 of 2 about your reply at the start of this thread.",
				"> Use a shared cache",
				"Note: Who owns invalidation?",
				"Answer only about this note. Ignore other work on this branch. Do not change files.",
				"",
				block,
			].join("\n"));
			assert.match(final ?? "", /You\n[\s\S]*Which cache do you mean\?[\s\S]*Explain the eviction rule\.\n\nAgent\nAnswer to: Reply in annotation thread 1/);
			assert.deepEqual((await readState(dir)).threads[0].log.map(({ kind, question }: { kind: string; question: string }) => [kind, question]), [
				["note", "Who owns invalidation?"], ["reply", block],
			]);
		});

		await check("a sends nothing when the annotation is dismissed or has no notes", async () => {
			for (const [name, second] of [
				["dismissed", undefined],
				["no notes", { ...feedback([]), text: "" }],
			] as const) {
				const dir = join(root, `thread-annotation-${name.replace(" ", "-")}`);
				let opens = 0;
				let screen: string | undefined;
				const run = harness(dir, session(), {
					open: async () => ++opens === 1 ? feedback() : second,
					async view(view) {
						await view.waitFor(/a annotate · r reply/);
						view.press("a");
						screen = await view.waitFor(/a annotate · r reply · d conclude · Esc close/);
					},
				});
				await run.command();
				assert.equal(opens, 2, `${name}: a opens the annotation view`);
				assert.equal(run.sent.length, 1, `${name}: no reply is sent`);
				assert.doesNotMatch(screen ?? "", /\nYou\n/, `${name}: the thread shows no reply`);
				assert.equal((await readState(dir)).threads[0].log.length, 1, `${name}: the log is unchanged`);
			}
		});

		await check("a reply streams in the view, hides tools, and leaves only the final answer", async () => {
			const dir = join(root, "live-reply");
			const tree = session();
			await harness(dir, tree, { open: async () => feedback() }).command();
			const frames = new Map<string, string>();
			let final: string | undefined;
			const reply = harness(dir, tree, {
				keybindings: { "app.interrupt": "d" },
				select: choices => choices[0],
				async view(view) { final = await replyIn(view, "Show the rollback."); },
				respond: () => toolTurn("Show the rollback."),
				async stream({ type, message }, view) {
					if (type === "message_start" && message.stopReason === "toolUse") {
						await view.update("I will check");
						await view.update("I will check the", " the");
						frames.set("text", view.screen() ?? "");
						view.press("r");
						frames.set("after r", view.screen() ?? "");
						view.press("d");
						frames.set("after d", view.screen() ?? "");
					} else if (type === "message_end" && message.stopReason === "toolUse") {
						frames.set("tool", view.screen() ?? "");
					} else if (type === "message_start" && message.stopReason === "stop") {
						await view.update("The answer is");
						frames.set("continuation", view.screen() ?? "");
					}
				},
			});
			await reply.command();
			const streamed = frames.get("text") ?? "";
			assert.match(streamed, /You\nShow the rollback\.\n\nAgent · running\nI will check the\n/);
			assert.match(streamed, /running · Esc close view \(the turn keeps running\)/);
			assert.equal(frames.get("after r"), streamed);
			assert.equal(frames.get("after d"), streamed);
			assert.deepEqual(reply.sidePrompts, []);
			assert.deepEqual(reply.replyTitles, []);
			assert.equal(reply.viewCount(), 1, "streaming and the final answer use the original component");
			const tool = frames.get("tool") ?? "";
			assert.match(tool, /I will check the rollback steps\.\nworking…/);
			assert.doesNotMatch(tool, /\bread\b|verify-read|runbook\.md|Reading rollback steps|Tool output/);
			const continuation = frames.get("continuation") ?? "";
			assert.match(continuation, /Agent · running\n[\s\S]*The answer is/);
			assert.doesNotMatch(continuation, /working…/);
			assert.match(final ?? "", /You\nShow the rollback\.\n\nAgent\nFinal decision for Show the rollback\.\nUse the previous version\./);
			assert.match(final ?? "", /r reply · d conclude · Esc close/);
			assert.doesNotMatch(final ?? "", /I will check|The answer is|working…|Agent · running/);
		});

		await check("Esc closes a live reply without discarding the final recorded turn", async () => {
			const dir = join(root, "close-live-reply");
			const tree = session();
			await harness(dir, tree, { open: async () => feedback() }).command();
			let beforeClose: string | undefined;
			let afterClose: string | undefined;
			const reply = harness(dir, tree, {
				select: choices => choices[0],
				async view(view) {
					view.press("r");
					assert.match(view.screen() ?? "", /Reply to thread 1/);
					for (const key of "Keep this reply.") view.press(key);
					view.press("\r");
					await view.waitFor(/Agent · running\n/);
					await view.waitFor("closed");
				},
				respond: () => [{ role: "assistant", content: [{ type: "text", text: "Recorded after close." }] }],
				async stream({ type }, view) {
					if (type !== "message_start") return;
					await view.update("Still working");
					beforeClose = view.screen();
					view.press("\x1b");
					await view.update("Still working after close", " after close");
					afterClose = view.screen();
				},
			});
			await reply.command();
			assert.match(beforeClose ?? "", /Agent · running\nStill working/);
			assert.equal(afterClose, undefined);
			assert.equal(reply.viewCount(), 1, "the closed view must not reopen after the answer");
			assert.deepEqual((await readState(dir)).threads[0].log.at(-1), {
				kind: "reply", question: "Keep this reply.", answer: "Recorded after close.", status: "complete",
			});
		});

		await check("a pending thread streams and keeps its scroll position when scrolled up", async () => {
			const frames = new Map<string, string>();
			const paragraphs = (count: number) => Array.from({ length: count }, (_, index) => `Progress line ${index + 1}.`).join("\n\n");
			const pending = harness(join(root, "scroll-live-note"), session(), {
				open: async () => feedback(),
				rows: 12,
				respond: () => [{ role: "assistant", content: [{ type: "text", text: "Finished note." }] }],
				async stream({ type }, view) {
					if (type !== "message_start") return;
					await view.update(paragraphs(12));
					frames.set("tail", view.screen() ?? "");
					view.press("\x1b[H");
					frames.set("top", view.screen() ?? "");
					await view.update(paragraphs(20));
					frames.set("held", view.screen() ?? "");
					view.press("\x1b[F");
					frames.set("end", view.screen() ?? "");
				},
			});
			await pending.command();
			assert.match(frames.get("tail") ?? "", /Progress line 12\./);
			assert.match(frames.get("top") ?? "", /Agent · running\nProgress line 1\./);
			assert.equal(frames.get("held"), frames.get("top"));
			assert.match(frames.get("end") ?? "", /Progress line 20\./);
			assert.match(pending.views[0]?.screen ?? "", /Agent\nFinished note\./);
		});

		for (const [name, stopReason, status] of [
			["an interrupted turn", "aborted", "interrupted"],
			["a provider error", "error", "error"],
		] as const) {
			await check(`${name} keeps the partial final answer and marks its status`, async () => {
				const dir = join(root, `turn-${status}`);
				const run = harness(dir, session(), {
					open: async () => feedback(),
					respond: prompt => toolTurn(prompt, stopReason),
				});
				await run.command();
				const screen = run.views[0]?.screen ?? "";
				assert.match(screen, new RegExp(`Agent · ${status}\\nFinal decision`));
				assert.doesNotMatch(screen, /I will check|Reading rollback steps/);
				assert.equal((await readState(dir)).threads[0].log[0].status, status);
			});
		}

		await check("a failed send after a tool step records an error without intermediate text", async () => {
			const dir = join(root, "tool-failure");
			const run = harness(dir, session(), {
				open: async () => feedback(),
				respond: prompt => toolTurn(prompt).slice(0, 2),
				afterReply: () => { throw new Error("Provider disconnected"); },
				async view(view) {
					const screen = await view.waitFor(/Provider disconnected/);
					assert.match(screen, /Thread 1 of 2 · open[\s\S]*Agent · error/);
					assert.match(screen, /r reply · d conclude · Esc close/);
				},
			});
			await run.command();
			const screen = run.views[0]?.screen ?? "";
			assert.match(screen, /Agent · error/);
			assert.doesNotMatch(screen, /I will check|Reading rollback steps|Tool output/);
			assert.deepEqual((await readState(dir)).threads[0].log, [{
				kind: "note", question: "Who owns invalidation?", answer: "", status: "error",
			}]);
		});

		await check("blank Enter leaves the inline draft open, and Esc cancels only the draft", async () => {
			const run = harness(join(root, "cancel-inline-reply"), session(), {
				open: async () => feedback(),
				view(view) {
					const initial = view.screen();
					view.press("r");
					assert.match(view.screen() ?? "", /Reply to thread 1/);
					view.press("\r");
					assert.match(view.screen() ?? "", /Reply to thread 1/, "empty Enter must leave the field open");
					view.press(" ");
					view.press("\r");
					assert.match(view.screen() ?? "", /Reply to thread 1/, "whitespace must not submit or close");
					for (const key of "discard this reply") view.press(key);
					assert.match(view.screen() ?? "", /discard this reply/);
					view.press("\x1b");
					assert.equal(view.screen(), initial, "Esc restores the view without the draft");
					view.press("r");
					assert.match(view.screen() ?? "", /Reply to thread 1/);
					assert.doesNotMatch(view.screen() ?? "", /discard this reply/);
					view.press("\x1b");
					view.press("\x1b");
					assert.equal(view.screen(), undefined, "Esc outside the draft closes the view");
				},
			});
			await run.command();
			assert.deepEqual(run.replyTitles, []);
			assert.deepEqual(run.drafts, []);
			assert.equal(run.composerText(), "Keep this main composer draft.");
			assert.equal(run.sent.length, 1, "only the initial thread prompt is sent");
			assert.equal(run.viewCount(), 1);
		});

		await check("the inline editor keeps the draft while PageUp and PageDown scroll the log", async () => {
			const paragraphs = (count: number) => Array.from({ length: count }, (_, index) => `Log line ${index + 1}.`).join("\n\n");
			const run = harness(join(root, "scroll-with-draft"), session(), {
				rows: 14,
				open: async () => feedback(),
				respond: () => [{ role: "assistant", content: [{ type: "text", text: paragraphs(25) }] }],
				view(view) {
					view.press("r");
					for (const key of "retain reply") view.press(key);
					assert.match(view.screen() ?? "", /Log line 25\.[\s\S]*retain reply/);
					view.press("\x1b[5~");
					assert.doesNotMatch(view.screen() ?? "", /Log line 25\./);
					assert.match(view.screen() ?? "", /Log line 2\d?\.[\s\S]*retain reply/);
					view.press("\x1b[6~");
					assert.match(view.screen() ?? "", /Log line 25\.[\s\S]*retain reply/);
				},
			});
			await run.command();
		});

		await check("the inline editor supports cursor movement, paste and Shift+Enter", async () => {
			const run = harness(join(root, "multiline-reply"), session(), {
				open: async () => feedback(),
				async view(view) {
					view.press("r");
					for (const key of "Cach?") view.press(key);
					view.press("\x1b[D");
					view.press("e");
					view.press("\x1b[C");
					view.press("\x1b[13;2u");
					view.press("\x1b[200~Then restore the backup.\x1b[201~");
					assert.match(view.screen() ?? "", /Cache\?[^\n]*\n[^\n]*Then restore the backup\./);
					view.press("\r");
					await view.waitFor(/r reply · d conclude · Esc close/);
				},
			});
			await run.command();
			assert.match(run.sent[1] ?? "", /Cache\?\nThen restore the backup\.$/);
			assert.equal(run.viewCount(), 1);
		});

		await check("a reply to a legacy done thread reopens it and saves the previous conclusion", async () => {
			const dir = join(root, "legacy-done");
			const tree = session();
			tree.navigate(tree.anchor.id);
			const first = tree.append("user", "Legacy question not in the log");
			const leaf = tree.append("assistant", "Legacy answer not in the log");
			await mkdir(dir);
			await writeFile(join(dir, "annotate-threads.json"), JSON.stringify({
				anchorId: tree.anchor.id,
				threads: [{ ...notes[0], status: "done", firstId: first.id, leafId: leaf.id, conclusion: "Previous conclusion" }],
			}));
			let final: string | undefined;
			const reply = harness(dir, tree, {
				select: choices => choices[0],
				async view(view) {
					const done = view.screen();
					view.press("d");
					assert.equal(view.screen(), done, "d must not open a conclusion on a done thread");
					final = await replyIn(view, notes[0]!.note);
				},
				respond: () => [{ role: "assistant", content: [{ type: "text", text: "Answer to: Who owns invalidation?" }] }],
			});
			await reply.command();
			assert.match(reply.views[0]?.screen ?? "", /Thread 1 of 1 · done[\s\S]*No thread messages recorded yet\.[\s\S]*Previous conclusion[\s\S]*r reply to reopen · Esc close/);
			assert.doesNotMatch(reply.views[0]?.screen ?? "", /Legacy question|Legacy answer/);
			assert.match(final ?? "", /Thread 1 of 1 · open[\s\S]*You\nWho owns invalidation\?\n\nAgent\nAnswer to: Who owns invalidation\?/);
			assert.doesNotMatch(final ?? "", /Previous conclusion/);
			assert.deepEqual(reply.sidePrompts, []);
			assert.equal((await readState(dir)).threads[0].conclusion, "Previous conclusion");
			const finish = harness(dir, tree, {
				draft: () => "Updated conclusion",
				async view(view) { await saveConclusion(view, /Enter send · e edit · Esc back/); },
			});
			await finish.command("done");
			assert.equal((await readState(dir)).threads[0].conclusion, "Updated conclusion");
		});

		const draftRows = Array.from({ length: 30 }, (_, index) => `Draft row ${String(index + 1).padStart(2, "0")}.`);
		const conclusionLabel = /Conclusion for thread 1 · Enter save/;
		const editorRows = (frame: string, label: RegExp) => {
			const rows = frame.split("\n");
			const labelIndex = rows.findIndex(row => label.test(row));
			assert.ok(labelIndex >= 0, `No editor label matched ${label}:\n${frame}`);
			return rows.slice(labelIndex + 1);
		};
		const draftText = (rows: string[]) => rows.map(row => row.trim().replace(/^> /, "").replace(/▏$/, ""));

		await check("a 12-line draft fits in one frame, and review edits can fill the body", async () => {
			const draft = draftRows.slice(0, 12);
			const reviewDraft = [`Conclusion: ${draft[0]}`, ...draft.slice(1)];
			const run = harness(join(root, "fit-conclusion-editor"), session(), {
				rows: 40,
				open: async () => feedback(notes.slice(0, 1)),
				draft: () => draft.join("\n"),
				async view(view) {
					view.press("d");
					const frame = await view.waitFor(conclusionLabel);
					assert.deepEqual(draftText(editorRows(frame, conclusionLabel)), draft);
					view.press("\r");
					await view.waitFor(/Enter send · e edit · Esc back/);
					view.press("e");
					try {
						const editLabel = /Edit conclusions · Enter save/;
						const full = editorRows(view.screen() ?? "", editLabel);
						assert.deepEqual(draftText(full.slice(-12)), reviewDraft);
						view.resize(100, 14);
						const compact = view.screen() ?? "";
						assert.match(compact, /^Send conclusions\nEdit conclusions · Enter save/);
						assert.deepEqual(draftText(editorRows(compact, editLabel)), reviewDraft);
					} finally {
						view.press("\x1b");
					}
				},
			});
			await run.command();
		});

		await check("a tall conclusion leaves three log rows and pages by the resized editor height", async () => {
			const run = harness(join(root, "cap-conclusion-editor"), session(), {
				rows: 14,
				open: async () => feedback(),
				draft: () => draftRows.join("\n"),
				respond: () => [{ role: "assistant", content: [{ type: "text", text: "Log first.\nLog second.\nLog third." }] }],
				async view(view) {
					view.press("d");
					const frame = await view.waitFor(conclusionLabel);
					assert.match(frame, /^Thread 1 of 2 · open\nLog first\.\nLog second\.\nLog third\.\nConclusion for thread 1/);
					const bottom = editorRows(frame, conclusionLabel);
					assert.deepEqual(draftText(bottom), draftRows.slice(-9));
					assert.match(bottom.at(-1) ?? "", /Draft row 30\.▏$/);
					view.press("\x1b[5~");
					assert.match(editorRows(view.screen() ?? "", conclusionLabel).join("\n"), /Draft row 22\.▏/);
					view.press("\x1b[6~");
					assert.deepEqual(editorRows(view.screen() ?? "", conclusionLabel), bottom);
					view.resize(100, 20);
					assert.deepEqual(draftText(editorRows(view.screen() ?? "", conclusionLabel)), draftRows.slice(-15));
					view.press("\x1b[5~");
					assert.match(editorRows(view.screen() ?? "", conclusionLabel).join("\n"), /Draft row 16\.▏/);
				},
			});
			await run.command();
		});

		await check("a short reply leaves the log visible and grows as text wraps or the window narrows", async () => {
			const replyLabel = /Reply to thread 1 · Enter send/;
			const run = harness(join(root, "grow-reply-editor"), session(), {
				rows: 14,
				open: async () => feedback(),
				view(view) {
					view.press("r");
					for (const key of "Short reply.") view.press(key);
					const short = view.screen() ?? "";
					assert.match(short, /Agent\nAnswer to: Annotation thread 1 of 2/);
					assert.deepEqual(draftText(editorRows(short, replyLabel)), ["Short reply.", "", ""]);
					const long = " word".repeat(70);
					view.press(`\x1b[200~${long}\x1b[201~`);
					const grown = draftText(editorRows(view.screen() ?? "", replyLabel));
					assert.equal(grown.length, 4);
					assert.equal(grown.join(" "), `Short reply.${long}`);
					view.resize(44, 14);
					const narrow = (view.screen() ?? "").split("\n");
					assert.equal(narrow[0], "Thread 1 of 2 · open");
					assert.match(narrow.slice(1, 4).join("\n"), /Agent[\s\S]*Answer to:/);
					assert.match(narrow[4] ?? "", /^Reply to thread 1 · Enter send/);
					assert.match(narrow[5] ?? "", /Esc cancel/);
					assert.equal(narrow.slice(6).length, 8);
					assert.match(narrow.at(-1) ?? "", /word▏$/);
					view.resize(100, 14);
					const wide = view.screen() ?? "";
					assert.deepEqual(draftText(editorRows(wide, replyLabel)), grown);
					view.press("\x1b[5~");
					assert.equal(view.screen(), wide, "the reply fits again and PageUp does not move its cursor");
				},
			});
			await run.command();
		});

		await check("d drafts and saves inside the same view, then starts the next pending thread", async () => {
			const dir = join(root, "inline-conclusion");
			const tree = session();
			await harness(dir, tree, { open: async () => feedback() }).command();
			const branchLeaf = tree.getLeafId();
			const command = harness(dir, tree, { mode: "rpc" });
			await command.command("done");
			const draft = Promise.withResolvers<string>();
			const run = harness(dir, tree, {
				select: choices => choices[0],
				draft: () => draft.promise,
				recordUsage: true,
				async view(view) {
					view.press("d");
					try {
						assert.match(view.screen() ?? "", /^Thread 1 of 2 · open[\s\S]*\nDrafting conclusion…\n/);
					} finally {
						draft.resolve("The cache owner handles invalidation.");
					}
					const field = await view.waitFor(/Conclusion for thread 1 · Enter save · Shift\+Enter new line · Esc cancel/);
					assert.match(field, /^Thread 1 of 2 · open[\s\S]*\n> The cache owner handles invalidation\./);
					view.press("\x1b[13;2u");
					view.press("\x1b[200~Review the rollback.  \x1b[201~");
					view.press("\r");
					await view.waitFor(/^Thread 2 of 2 · open[\s\S]*Answer to: Annotation thread 2 of 2/);
				},
			});
			await run.command();
			assert.deepEqual(run.sidePrompts, command.sidePrompts, "both paths draft from the same thread log");
			assert.deepEqual(run.drafts, [], "the main composer editor stays closed");
			assert.deepEqual(run.replyTitles, [], "the main composer input stays closed");
			assert.equal(run.composerText(), "Keep this main composer draft.");
			assert.equal(run.viewCount(), 1);
			const { threads } = await readState(dir);
			const [first, second] = threads;
			assert.equal(first.status, "done");
			assert.equal(first.conclusion, "The cache owner handles invalidation.\nReview the rollback.  ");
			assert.equal(tree.getEntry(first.leafId)?.type, "model_usage");
			assert.equal(tree.getEntry(first.leafId)?.parentId, branchLeaf);
			assert.equal(second.status, "open");
			assert.equal(tree.getEntry(second.firstId)?.parentId, tree.anchor.id);
		});

		await check("d stays text in a reply, and Esc cancels an empty conclusion without closing the view", async () => {
			const dir = join(root, "cancel-inline-conclusion");
			const run = harness(dir, session(), {
				open: async () => feedback(),
				draft: () => "Draft",
				async view(view) {
					const initial = view.screen();
					view.press("r");
					view.press("d");
					assert.match(view.screen() ?? "", /Reply to thread 1[\s\S]*\n> d/);
					view.press("\x1b");
					assert.equal(view.screen(), initial);
					view.press("d");
					await view.waitFor(/Conclusion for thread 1[\s\S]*\n> Draft/);
					for (const _ of "Draft") view.press("\x7f");
					view.press("\r");
					assert.match(view.screen() ?? "", /Conclusion for thread 1 · Enter save/);
					assert.doesNotMatch(view.screen() ?? "", /\n> Draft/);
					view.press("\x1b");
					assert.equal(view.screen(), initial);
				},
			});
			await run.command();
			assert.equal(run.sidePrompts.length, 1);
			assert.deepEqual(run.drafts, []);
			assert.equal(run.sent.length, 1, "only the initial thread prompt is sent");
			assert.equal((await readState(dir)).threads[0].status, "open");
		});

		await check("a draft failure appears on one line and leaves the thread open", async () => {
			const dir = join(root, "inline-conclusion-error");
			const run = harness(dir, session(), {
				open: async () => feedback(),
				draft: () => { throw new Error("Provider disconnected.\nTry again."); },
				async view(view) {
					view.press("d");
					const screen = await view.waitFor(/Provider disconnected\. Try again\./);
					assert.match(screen, /^Thread 1 of 2 · open/);
					assert.doesNotMatch(screen, /Drafting conclusion|Conclusion for thread/);
					assert.match(screen, /r reply · d conclude · Esc close/);
				},
			});
			await run.command();
			assert.deepEqual(run.drafts, []);
			assert.equal((await readState(dir)).threads[0].status, "open");
		});

		await check("the inline conclusion refuses to save after the branch changes", async () => {
			const dir = join(root, "inline-conclusion-guard");
			const tree = session();
			const run = harness(dir, tree, {
				open: async () => feedback(),
				draft: () => "Do not save this stale conclusion.",
				async view(view) {
					view.press("d");
					await view.waitFor(/Conclusion for thread 1/);
					tree.append("assistant", "A different thread tip.");
					view.press("\r");
					const screen = await view.waitFor(/The thread changed while its conclusion was open/);
					assert.match(screen, /^Thread 1 of 2 · open/);
				},
			});
			await run.command();
			const first = (await readState(dir)).threads[0];
			assert.equal(first.status, "open");
			assert.equal(first.conclusion, undefined);
			assert.equal(run.sent.length, 1, "the pending thread must not start");
		});

		await check("cancelled navigation to the next pending thread leaves that thread visible", async () => {
			const dir = join(root, "pending-navigation-cancel");
			const tree = session();
			await harness(dir, tree, { open: async () => feedback() }).command();
			const run = harness(dir, tree, {
				draft: () => "The cache owner handles invalidation.",
				cancelNavigation: true,
				async view(view) {
					const screen = await saveConclusion(view, /Annotation thread navigation cancelled/);
					assert.match(screen, /^Thread 2 of 2 · pending[\s\S]*Explain how the plan rolls back\./);
				},
			});
			await run.command("done");
			assert.deepEqual(run.sent, []);
			assert.equal((await readState(dir)).threads[1].status, "pending");
		});

		await check("cancelled navigation to a saved reply leaves its thread visible", async () => {
			const dir = join(root, "reply-navigation-cancel");
			const tree = session();
			await harness(dir, tree, { open: async () => feedback() }).command();
			const run = harness(dir, tree, {
				select: choices => choices[0],
				cancelNavigation: true,
				async view(view) {
					tree.navigate(tree.anchor.id);
					await replyIn(view, "Did we check the rollback?");
					assert.match(view.screen() ?? "", /^Thread 1 of 2 · open[\s\S]*Annotation thread navigation cancelled/);
				},
			});
			await run.command();
			assert.deepEqual(run.sent, []);
			assert.equal(tree.getLeafId(), tree.anchor.id);
		});

		await check("the last conclusion enters review in the same view and Esc goes back to the done thread", async () => {
			const dir = join(root, "inline-conclusion-final");
			const run = harness(dir, session(), {
				open: async () => feedback(notes.slice(0, 1)),
				draft: () => "The cache owner handles invalidation.",
				async view(view) {
					view.press("d");
					await view.waitFor(/Conclusion for thread 1/);
					view.press("\r");
					const preview = await view.waitFor(/Enter send · e edit · Esc back/);
					assert.match(preview, /Conclusions from 1 annotation threads[\s\S]*Conclusion: The cache owner handles invalidation\./);
					view.press("\x1b");
					assert.match(view.screen() ?? "", /^Thread 1 of 1 · done[\s\S]*The cache owner handles invalidation\./);
					view.press("\r");
					assert.match(view.screen() ?? "", /^Thread 1 of 1 · done/, "only Esc closes the thread view");
				},
			});
			await run.command();
			assert.deepEqual(run.drafts, [], "the combined preview must not open the editor");
			assert.equal(run.viewCount(), 1);
			assert.equal((await readState(dir)).threads[0].status, "done");
			assert.equal(run.sent.length, 1, "cancelling the combined review must not send it");
		});

		await check("the menu opens review; Enter sends its exact text from the anchor, clears the run and closes the view", async () => {
			const dir = join(root, "preview-send");
			const tree = await savedConclusions(dir);
			const run = harness(dir, tree, {
				select: selectConclusions,
				async view(view) {
					assert.match(view.screen() ?? "", /^Send conclusions\nConclusions from 2 annotation threads/);
					assert.match(view.screen() ?? "", /Enter send · e edit · Esc back/);
					view.press("\r");
					await view.waitFor("closed");
					await assert.rejects(access(join(dir, "annotate-threads.json")), { code: "ENOENT" });
				},
			});
			await run.command();
			assert.deepEqual(run.sent, [combinedMessage]);
			assert.equal(tree.getBranch().at(-2)?.parentId, tree.anchor.id);
			assert.deepEqual(run.drafts, []);
			await assert.rejects(access(join(dir, "annotate-threads.json")), { code: "ENOENT" });
		});

		await check("e edits the combined message inline; Enter saves without sending and Shift+Enter inserts a line", async () => {
			const dir = join(root, "preview-edit");
			const tree = await savedConclusions(dir);
			const edited = `${combinedMessage}\n  Preserve this indentation.`;
			const run = harness(dir, tree, {
				select: selectConclusions,
				view(view) {
					view.press("e");
					assert.match(view.screen() ?? "", /Edit conclusions · Enter save · Shift\+Enter new line · Esc cancel/);
					view.press("\x1b[13;2u");
					view.press("\x1b[200~  Preserve this indentation.\x1b[201~");
					view.press("\r");
					assert.match(view.screen() ?? "", /Preserve this indentation\./);
					assert.deepEqual(run.sent, [], "saving an edit does not send it");
					view.press("\r");
				},
			});
			await run.command();
			assert.deepEqual(run.drafts, [], "the main composer editor stays closed");
			assert.equal(run.viewCount(), 1);
			assert.deepEqual(run.sent, [edited]);
		});

		await check("cancelling an edit returns to the unchanged preview; Enter sends the original text", async () => {
			const dir = join(root, "preview-edit-cancel");
			const tree = await savedConclusions(dir);
			const run = harness(dir, tree, {
				select: selectConclusions,
				view(view) {
					const preview = view.screen();
					view.press("e");
					view.press("x");
					assert.match(view.screen() ?? "", /Edit conclusions/);
					view.press("\x1b");
					assert.equal(view.screen(), preview);
					assert.deepEqual(run.sent, []);
					view.press("\r");
				},
			});
			await run.command();
			assert.deepEqual(run.drafts, []);
			assert.deepEqual(run.sent, [combinedMessage]);
		});

		await check("Esc sends nothing and leaves Send conclusions in the run menu", async () => {
			const dir = join(root, "preview-cancel");
			const tree = await savedConclusions(dir);
			const leaf = tree.getLeafId();
			const run = harness(dir, tree, {
				select: selectConclusions,
				async view(view) {
					view.press("\x1b");
					assert.match(view.screen() ?? "", /^Thread 2 of 2 · done[\s\S]*Restore the previous version\./);
					view.press("\x1b");
					await view.waitFor("closed");
				},
			});
			await run.command();
			assert.match(run.views[0]?.screen ?? "", /Esc back/);
			assert.deepEqual(run.sent, []);
			assert.deepEqual(run.drafts, []);
			assert.equal(tree.getLeafId(), leaf);
			const resumed = harness(dir, tree);
			await resumed.command();
			assert.ok(resumed.menus[0]?.includes("Send conclusions"));
		});

		await check("cancelled navigation to send the review keeps it open and keeps the run", async () => {
			const dir = join(root, "preview-navigation-cancel");
			const tree = await savedConclusions(dir);
			const leaf = tree.getLeafId();
			const run = harness(dir, tree, {
				select: selectConclusions,
				cancelNavigation: true,
				async view(view) {
					view.press("\r");
					const screen = await view.waitFor(/Annotation thread navigation cancelled/);
					assert.match(screen, /Enter send · e edit · Esc back/);
				},
			});
			await run.command();
			assert.deepEqual(run.sent, []);
			assert.equal(tree.getLeafId(), leaf);
			assert.deepEqual((await readState(dir)).threads.map(({ status }: { status: string }) => status), ["done", "done"]);
		});

		await check("the done command drafts inline without opening the main composer editor", async () => {
			const dir = join(root, "done-inline");
			const tree = session();
			await harness(dir, tree, { open: async () => feedback(notes.slice(0, 1)) }).command();
			const run = harness(dir, tree, {
				draft: () => "Use the cache owner.",
				async view(view) {
					const field = await view.waitFor(/Conclusion for thread 1[\s\S]*\n> Use the cache owner\./);
					assert.match(field, /^Thread 1 of 1 · open/);
					view.press("\r");
					await view.waitFor(/Enter send · e edit · Esc back/);
				},
			});
			await run.command("done");
			assert.equal(run.viewCount(), 1);
			assert.deepEqual(run.drafts, []);
			assert.equal(run.composerText(), "Keep this main composer draft.");
			assert.equal((await readState(dir)).threads[0].conclusion, "Use the cache owner.");
		});

		await check("the preview renders every quote, note and conclusion and scrolls with the thread view keys", async () => {
			const dir = join(root, "preview-scroll");
			const tree = await savedConclusions(dir);
			const run = harness(dir, tree, {
				rows: 10,
				select: selectConclusions,
				view(view) {
					const top = view.screen() ?? "";
					assert.match(top, /Conclusions from 2 annotation threads/);
					assert.match(top, /Enter send · e edit · Esc back/);
					assert.match(top, /↑\/↓  PageUp\/PageDown  Home\/End/);
					assert.match(top, /Thread 1: "Use a shared cache"[\s\S]*Note: Who owns invalidation\?/);
					assert.doesNotMatch(top, /Restore the previous version\./);
					view.press("\x1b[B");
					assert.notEqual(view.screen(), top);
					view.press("\x1b[A");
					assert.equal(view.screen(), top);
					view.press("\x1b[6~");
					const bottom = view.screen() ?? "";
					assert.match(bottom, /Thread 2: "\(the whole reply\)"[\s\S]*Note: Explain how the plan rolls back\.[\s\S]*Conclusion: Restore the previous version\./);
					assert.match(bottom, /Enter send · e edit · Esc back/);
					view.press("\x1b[5~");
					assert.equal(view.screen(), top);
					view.press("\x1b[F");
					assert.equal(view.screen(), bottom);
					view.press("\x1b[H");
					assert.equal(view.screen(), top);
				},
			});
			await run.command();
			assert.match(run.views[0]?.screen ?? "", /Conclusion: The cache owner handles invalidation\./);
		});

		await check("without a TUI, the select menu offers Send, Edit and Cancel and sends the saved edit", async () => {
			const dir = join(root, "preview-rpc");
			const tree = await savedConclusions(dir);
			const edited = "Restore first, then verify.";
			const run = harness(dir, tree, {
				mode: "rpc",
				select: choices => selectConclusions(choices) ?? (
					run.menus.length === 2 ? "Edit" : "Send"
				),
				edit: () => edited,
			});
			await run.command();
			assert.deepEqual(run.menus.slice(1), [["Send", "Edit", "Cancel"], ["Send", "Edit", "Cancel"]]);
			assert.deepEqual(run.drafts, [combinedMessage]);
			assert.deepEqual(run.views, []);
			assert.deepEqual(run.sent, [edited]);
		});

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

		const resume = harness(artifacts, tree, {
			async view(view) {
				await view.waitFor(/Conclusion for thread 1 · Enter save/);
				view.press("\x1b");
			},
		});
		const beforeCancel = tree.getBranch();
		await resume.command();
		assert.match(resume.menus[0]![0]!, /1.+open.+Use a shared cache/i);
		assert.match(resume.menus[0]![1]!, /2.+pending.+whole reply/i);
		assert.ok(!resume.menus[0]!.includes("Send conclusions"));
		await resume.command("done");
		await check("cancelling the first conclusion still drafts from the log", async () => {
			assert.match(resume.sidePrompts[0]!, /Answer to: Annotation thread 1 of 2/);
		});
		assert.deepEqual(tree.getBranch(), beforeCancel, "cancelling the conclusion keeps the thread open");
		assert.deepEqual(resume.sent, []);
		await resume.command();
		assert.deepEqual(resume.menus[1], resume.menus[0]);

		let nextThread: string | undefined;
		const completeFirst = harness(artifacts, tree, {
			recordUsage: true,
			draft: () => "The cache owner handles invalidation.",
			async view(view) { nextThread = await saveConclusion(view, /^Thread 2 of 2 · open[\s\S]*Answer to: Annotation thread 2 of 2/); },
		});
		await completeFirst.command("done");
		const second = tree.getBranch().at(-2)!;
		assert.equal(second.parentId, tree.anchor.id);
		assert.ok(!tree.getBranch().some(entry => entry.id === first.id));
		assert.match(text(second), /Annotation thread 2 of 2.+\n> \(the whole reply\)\nNote: Explain how the plan rolls back\./);
		assert.doesNotMatch(text(second), /invalidation/);
		await check("concluding a thread starts the next one in the same view", async () => {
			assert.match(nextThread ?? "", /Thread 2 of 2 · open[\s\S]*Answer to: Annotation thread 2 of 2/);
			assert.equal(completeFirst.viewCount(), 1);
		});

		tree.append("user", "Can you **restore** the previous version?");
		tree.appendEntry({
			type: "message",
			message: { role: "assistant", content: [
				{ type: "text", text: "I will check the rollback steps." },
				{ type: "toolCall", id: "verify-read", name: "read", arguments: { i: "Reading rollback steps", path: "runbook.md" } },
				{ type: "text", text: "The steps include a **restore** command." },
			] },
		});
		tree.append("toolResult", "Tool output that should not be shown");
		tree.appendEntry({ type: "custom_message", display: false, content: "Hidden custom message" });
		tree.appendEntry({ type: "custom", data: "Hidden state data" });
		tree.appendEntry({ type: "custom_message", display: true, content: "Visible thread notice" });
		const secondLeaf = tree.append("assistant", "Thread two follow-up");
		const switchToDone = harness(artifacts, tree, { select: choices => choices[0] });
		await switchToDone.command();
		assert.deepEqual(tree.getBranch().filter(entry => entry.type !== "model_usage"), beforeCancel, "a done thread resumes without resending its prompt");
		const switchToOpen = harness(artifacts, tree, { select: choices => choices[1] });
		await switchToOpen.command();
		assert.equal(tree.getBranch().at(-1)?.id, secondLeaf.id, "switching back keeps follow-up messages");

		await check("selecting the current thread shows its log without branch-only conversation", async () => {
			const current = harness(artifacts, tree, { select: choices => choices[1] });
			const branch = tree.getBranch();
			await current.pressShortcut("alt+shift+g");
			assert.deepEqual(tree.getBranch(), branch, "selecting the current thread keeps its follow-up messages");
			assert.deepEqual(current.moves, []);
			assert.deepEqual(current.notices, []);
			assert.equal(current.views.length, 1, "selecting the current thread opens its history");
			const view = current.views[0]!;
			assert.equal(view.leafId, secondLeaf.id);
			assert.equal(view.overlay, true);
			assert.match(view.screen, /^Thread 2 of 2 · open\nQuote: \(the whole reply\)\nNote: Explain how the plan rolls back\.\n/);
			assert.match(view.screen, /Agent\nAnswer to: Annotation thread 2 of 2/);
			assert.doesNotMatch(view.screen, /\nYou\n|Can you restore|I will check|Reading rollback steps|steps include a restore|Tool output|Hidden custom message|Hidden state data|Visible thread notice|Thread two follow-up|What is the plan\?|Who owns invalidation\?/);
			assert.match(view.screen, /r reply · d conclude · Esc close/);
		});

		await check("selecting another started thread navigates before showing its history", async () => {
			assert.deepEqual(switchToOpen.moves, [secondLeaf.id]);
			assert.equal(switchToOpen.views.length, 1, "switching to an open thread opens its history");
			assert.equal(switchToOpen.views[0]!.leafId, secondLeaf.id);
			assert.match(switchToOpen.views[0]!.screen, /Answer to: Annotation thread 2 of 2/);
			assert.doesNotMatch(switchToOpen.views[0]!.screen, /Thread two follow-up/);
			assert.doesNotMatch(switchToOpen.views[0]!.screen, /Who owns invalidation\?|The cache owner handles invalidation\./);
		});

		await check("a done thread shows its saved conclusion after the discussion", async () => {
			assert.equal(switchToDone.views.length, 1, "switching to a done thread opens its history");
			assert.equal(switchToDone.views[0]!.leafId, switchToDone.moves[0]);
			const screen = switchToDone.views[0]!.screen;
			assert.match(screen, /^Thread 1 of 2 · done\nQuote: Use a shared cache\nNote: Who owns invalidation\?\n/);
			assert.match(screen, /Answer to: Annotation thread 1 of 2[\s\S]*The cache owner handles invalidation\./);
			assert.match(screen, /r reply to reopen · Esc close/);
			assert.doesNotMatch(screen, /Thread two follow-up|Can you restore the previous version\?/);
		});

		await check("the menu marks only the current branch's thread", async () => {
			const current = harness(artifacts, tree);
			await current.command();
			assert.match(current.menus[0]?.[0] ?? "", /^1\. \[done\] Use a shared cache$/);
			assert.match(current.menus[0]?.[1] ?? "", /^2\. \[open, current\] \(the whole reply\)$/);
		});

		let preview: string | undefined;
		const completeSecond = harness(artifacts, tree, {
			draft: () => "Rollback restores the previous version.",
			async view(view) {
				preview = await saveConclusion(view, /Enter send · e edit · Esc back/);
				view.press("\x1b");
			},
		});
		await completeSecond.command("done");
		await check("the conclusion draft uses the selected thread log and not the branch", async () => {
			assert.match(completeSecond.sidePrompts[0]!, /Answer to: Annotation thread 2 of 2/);
			assert.doesNotMatch(completeSecond.sidePrompts[0]!, /Thread two follow-up/);
		});
		assert.deepEqual(completeSecond.sent, [], "cancelling the combined conclusion does not send it");
		await check("the combined preview shows both completed threads", async () => {
			assert.match(preview ?? "", /Thread 1: "Use a shared cache"\s+Note: Who owns invalidation\?\s+Conclusion: The cache owner handles invalidation\./);
			assert.match(preview ?? "", /Thread 2: "\(the whole reply\)"\s+Note: Explain how the plan rolls back\.\s+Conclusion: Rollback restores the previous version\./);
		});
		assert.equal(tree.getBranch().at(-1)?.id, secondLeaf.id);

		const send = harness(artifacts, tree, {
			select: selectConclusions,
			view(view) {
				assert.equal(view.screen(), preview, "the menu opens the same review as the last conclusion");
				view.press("e");
				view.press("\x1b[200~\n\nKeep the original plan scope.\x1b[201~");
				view.press("\r");
				view.press("\r");
			},
		});
		await send.command();
		assert.match(send.menus[0]![0]!, /1.+done/i);
		assert.match(send.menus[0]![1]!, /2.+done/i);
		assert.deepEqual(send.drafts, []);
		const conclusion = tree.getBranch().at(-2)!;
		assert.equal(conclusion.parentId, tree.anchor.id);
		assert.ok(!tree.getBranch().some(entry => entry.id === first.id || entry.id === second.id));
		assert.equal(text(conclusion), `${combinedMessage.replace("The **cache owner**", "The cache owner").replace("Restore the previous version.", "Rollback restores the previous version.")}\n\nKeep the original plan scope.`);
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
			const finish = harness(dir, tree, {
				select: choices => choices[0],
				promptMetadata: true,
				async view(view) {
					view.press("d");
					await saveConclusion(view, /Enter send · e edit · Esc back/);
					view.press("\r");
				},
			});
			await finish.command();
			assert.match(finish.menus[0]?.[0] ?? "", /\[open, current\]/);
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
			const finish = harness(dir, tree, {
				draft: () => "Preserve the tool result.",
				async view(view) { await saveConclusion(view, /^Thread 2 of 2 · open/); },
			});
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
			const pending = harness(dir, tree, { select: choices => choices[1] });
			await pending.command();
			assert.match(pending.sent[0] ?? "", /^Annotation thread 2 of 2/);
			assert.match(pending.views[0]?.screen ?? "", /Thread 2 of 2 · open[\s\S]*Answer to: Annotation thread 2 of 2/);
			const secondLeaf = tree.getLeafId()!;
			const manual = harness(dir, tree);
			await manual.navigate(firstLeaf);
			tree.append("user", "Show the current owner.");
			const latest = tree.append("assistant", "The shared cache team owns it.");
			await manual.navigate(secondLeaf);
			await harness(dir, tree, { select: choices => choices[0] }).command();
			assert.equal(tree.getLeafId(), latest.id, "the menu must not rewind to the older reply");
		});

		await check("a legacy user-only thread can be read without visiting its branch", async () => {
			const dir = join(root, "user-leaf");
			const tree = session();
			tree.navigate(tree.anchor.id);
			const first = tree.append("user", "Question before an interruption");
			await mkdir(dir);
			await writeFile(join(dir, "annotate-threads.json"), JSON.stringify({
				anchorId: tree.anchor.id,
				threads: [{ ...notes[0], status: "open", firstId: first.id, leafId: first.id }],
			}));
			const current = harness(dir, tree, { select: choices => choices[0] });
			await current.command();
			assert.match(current.views[0]?.screen ?? "", /No thread messages recorded yet\./);
			assert.doesNotMatch(current.views[0]?.screen ?? "", /Question before an interruption/);
			await current.navigate(tree.anchor.id);
			const elsewhere = harness(dir, tree, { select: choices => choices[0] });
			await elsewhere.command();
			assert.equal(tree.getLeafId(), tree.anchor.id);
			assert.match(elsewhere.views[0]?.screen ?? "", /No thread messages recorded yet\./);
			assert.deepEqual(elsewhere.notices, []);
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
			let active: HistoryView | undefined;
			const finish = harness(dir, tree, {
				async view(view) {
					active = view;
					await saveConclusion(view, /Enter send · e edit · Esc back/);
					view.press("\r");
				},
				beforeReply: async () => {
					assert.equal(active?.screen(), undefined, "the main answer must not be behind the thread view");
					await restarted.command("done");
				},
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
			const recovered = harness(dir, tree, {
				draft: () => "Use the existing thread.",
				async view(view) { await saveConclusion(view, /^Thread 2 of 2 · open/); },
			});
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
