import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { getKeybindings, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { latestAssistantTextReviewSource } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/direct-source";
import { showTextReviewOverlay } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/fullscreen";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { type } from "@oh-my-pi/omptype";
import { signal } from "@oh-my-pi/pi-tui";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { widgetKeyMatches } from "@oh-my-pi/pi-tui/term/keymap";
import { paintNode, releasePaintCache, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { lastLayout } from "@oh-my-pi/pi-tui/term/painters/editor";
import { widgetContext } from "@oh-my-pi/pi-tui/term/widgets";
import { fieldWidget } from "@oh-my-pi/pi-tui/term/widgets/editor";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/render";
import { replaceTabs, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";

const annotationFields = { note: "string", "quote?": "string", "line?": "number.integer >= 1" } as const;
const turnSchema = type({
	kind: "'note' | 'reply'",
	question: "string",
	answer: "string",
	status: "'complete' | 'interrupted' | 'error'",
});
const startedFields = { ...annotationFields, firstId: "string", leafId: "string", "log?": turnSchema.array() } as const;
const threadSchema = type({ ...annotationFields, status: "'pending'" })
	.or({ ...startedFields, status: "'open'", "conclusion?": "string" })
	.or({ ...startedFields, status: "'done'", conclusion: "string" });
const runSchema = type({ anchorId: "string", threads: threadSchema.array() });
type ThreadTurn = typeof turnSchema.infer;
type TurnResult = Pick<ThreadTurn, "answer" | "status">;
type SavedRun = typeof runSchema.infer;
type Run = { anchorId: string; threads: Thread[] };
type SavedThread = SavedRun["threads"][number];
type Thread = Extract<SavedThread, { status: "pending" }> | (Exclude<SavedThread, { status: "pending" }> & { log: ThreadTurn[] });
type StartedThread = Exclude<Thread, { status: "pending" }>;
type RunFile = { kind: "absent" } | { kind: "invalid" } | { kind: "present"; run: Run };
type RecordPrompt = (ctx: ExtensionContext) => Promise<void>;
type SendPrompt = (text: string, record?: RecordPrompt, history?: ThreadHistory) => Promise<TurnResult | undefined>;
type MessageEntry = Extract<SessionEntry, { type: "message" }>;
type UserMessageEntry = MessageEntry & { message: Extract<MessageEntry["message"], { role: "user" }> };
type AssistantMessage = Extract<MessageEntry["message"], { role: "assistant" }>;
type ThreadSend = {
	artifacts: string;
	stage: "waiting" | "recording" | "ended";
	record?: RecordPrompt;
	history?: ThreadHistory;
	assistant?: AssistantMessage;
};
type RunningTurn = Pick<ThreadTurn, "kind" | "question"> & {
	previous: string[];
	current?: AssistantMessage;
	timestamp?: number;
	working: boolean;
};
type HistoryNotice = { text: string; color: "dim" | "error" };
type ThreadHistory = {
	index: number;
	thread: () => Thread;
	running?: RunningTurn;
	notice?: HistoryNotice;
	refresh?: () => void;
	close?: () => void;
};
type HistoryLayout = {
	width: number;
	height: number;
	index: number;
	thread: Thread;
	running: boolean;
	editorHeight: number;
	instructions: string;
	notice?: HistoryNotice;
	review?: string;
	header: string[];
	body: string[];
	footer: string[];
	pageSize: number;
};
type EditConclusion = (draft: string) => Promise<string | undefined>;
type ConclusionResult =
	| { kind: "cancelled" | "review" | "unfinished" }
	| { kind: "next"; index: number }
	| { kind: "warning"; message: string };
type HistoryEntry = { kind: "thread" | "conclude" } | { kind: "review"; message: string };
type InlineConclusion = { review: string } | { notice: string };

const stateFile = "annotate-threads.json";
const wholeReply = "(the whole reply)";
const sendConclusionsLabel = "Send conclusions";
const abandonLabel = "Abandon threads";
const scrollHint = "↑/↓  PageUp/PageDown  Home/End";
const minimumEditorRows = 3;
const minimumThreadBodyRows = 3;

function cleanViewText(text: string) {
	return replaceTabs(sanitizeText(text));
}

function markdownRows(text: string, width: number, theme: NonNullable<Parameters<typeof renderMarkdownFrame>[2]>["theme"]) {
	return renderMarkdownFrame(cleanViewText(text), width, { theme, hyperlinks: false }).rows;
}

function scrollPosition(key: string, top: number | undefined, max: number, pageSize: number) {
	if (key === "home") return 0;
	if (key === "end") return undefined;
	const offset = key === "up" ? -1 : key === "down" ? 1
		: key === "pageUp" ? -pageSize : key === "pageDown" ? pageSize : undefined;
	if (offset === undefined) return top;
	const next = Math.max(0, Math.min(top ?? max, max) + offset);
	return next < max ? next : undefined;
}

async function showThreadHistory(
	ctx: ExtensionContext, history: ThreadHistory, total: number, entry: HistoryEntry,
	reply: (question: string) => void,
	conclude: (edit: EditConclusion, signal: AbortSignal) => Promise<InlineConclusion | undefined>,
	send: (message: string) => Promise<void>,
) {
	if (ctx.mode !== "tui") return;
	let action: Promise<void> | undefined;
	try {
		await ctx.ui.custom<void>(createView, { overlay: true, fullscreen: true });
	} finally {
		history.running = undefined;
		history.refresh = undefined;
		history.close = undefined;
		await action;
	}

	function createView(...[ui, theme, keybindings, done]: Parameters<Parameters<typeof ctx.ui.custom<void>>[0]>) {
		history.refresh = ui.requestRender;
		history.close = () => {
			history.close = undefined;
			history.refresh = undefined;
			done(undefined);
		};
		const markdown = (text: string, width: number) => markdownRows(text, width, theme);
		function layout(width: number, height: number, thread: Thread, editorHeight: number, instructions: string, editorFooter?: string[]): HistoryLayout {
			const index = history.index;
			const turn = history.running;
			const running = turn !== undefined;
			const { notice } = history;
			const footer = editorFooter ?? (progress ? [theme.fg("dim", truncate(instructions, width))] : wrap(instructions, width));
			const title = review === undefined ? `Thread ${index + 1} of ${total} · ${thread.status}` : sendConclusionsLabel;
			const header = [theme.style("strong", theme.fg("accent", truncate(title, width)))];
			if (notice) footer.unshift(theme.fg(notice.color, truncate(cleanViewText(notice.text.replace(/\s+/g, " ")).trim(), width)));
			if (review !== undefined) {
				footer.length = Math.min(footer.length, Math.max(0, height - editorHeight - (editorHeight ? 1 : 0)));
				if (!editorHeight && height - footer.length >= 3) footer.push(theme.fg("dim", truncate(scrollHint, width)));
				if (height - editorHeight <= footer.length) header.length = 0;
				return { width, height, index, thread, running, editorHeight, instructions, notice, review, header,
					body: markdown(review, width), footer, pageSize: Math.max(0, height - header.length - footer.length - editorHeight) };
			}
			const annotation = [
				...markdown(`Quote: ${thread.quote ?? wholeReply}`, width),
				...wrap(cleanViewText(`Note: ${thread.note}`), width),
			];
			footer.length = Math.min(footer.length, Math.max(0, height - editorHeight - (editorHeight ? 1 : 2)));
			const available = height - footer.length - editorHeight - 2;
			const pinAnnotation = annotation.length * 2 <= available
				&& (!editorHeight || available - annotation.length >= minimumThreadBodyRows);
			const body: string[] = pinAnnotation ? [] : annotation;
			if (pinAnnotation) header.push(...annotation, "");
			else body.push("");
			const log = thread.status === "pending" ? undefined : thread.log;
			if (!log?.length && !running) body.push("No thread messages recorded yet.", "");
			for (const turn of log ?? []) {
				if (turn.kind === "reply") body.push(theme.style("strong", "You"), ...markdown(turn.question, width), "");
				const label = turn.status === "complete" ? "Agent" : `Agent · ${turn.status}`;
				body.push(theme.style("strong", label), ...markdown(turn.answer, width), "");
			}
			if (thread.status === "done") {
				body.push(theme.style("strong", "Conclusion"));
				for (const row of markdown(thread.conclusion, width)) body.push(row);
				if (running) body.push("");
			} else if (!running && body.at(-1) === "") {
				body.pop();
			}
			if (turn?.kind === "reply") body.push(theme.style("strong", "You"), ...markdown(turn.question, width), "");
			if (running) body.push(theme.style("strong", "Agent · running"));
			if (!editorHeight && height - header.length - footer.length >= 4) {
				footer.unshift("");
				footer.push(theme.fg("dim", truncate(scrollHint, width)));
			}
			return { width, height, index, thread, running, editorHeight, instructions, notice, header, body, footer,
				pageSize: Math.max(0, height - header.length - footer.length - editorHeight) };
		}

		function liveRows(turn: RunningTurn, width: number) {
			const rows: string[] = [];
			for (const text of turn.previous) rows.push(...markdown(text, width), "");
			const text = turn.current ? assistantText(turn.current) : "";
			if (text) rows.push(...markdown(text, width));
			if (turn.working) rows.push(theme.fg("dim", "working…"));
			return rows;
		}

		let cached: HistoryLayout | undefined;
		let review = entry.kind === "review" ? entry.message : undefined;
		let scrollTop: number | undefined = review === undefined ? undefined : 0;
		let maxScroll = 0;
		let editor: ReturnType<typeof openEditor> | undefined;
		let draftAbort: AbortController | undefined;
		let progress: "drafting" | "saving" | "sending" | undefined;
		function openEditor(text: string, label: string, finish: (text?: string) => void) {
			const draft = signal({ text, cursor: text.length });
			const node = jsx("editor", {
				prompt: "> ",
				text: () => draft().text,
				cursor: () => draft().cursor,
				maxLines: Number.POSITIVE_INFINITY,
				term: { caretGlyph: "▏", caretOverflow: 1 },
				onEdit: ({ from, to, text, cursor }) => {
					const current = draft().text;
					draft.set({ text: current.slice(0, from) + text + current.slice(to), cursor });
				},
			});
			const env = staticEnvironment(theme);
			const nodes = [node];
			const focus = () => {};
			let input = widgetContext(nodes, { focus, pageRows: minimumEditorRows });
			let paintedWidth: number | undefined;
			return {
				label,
				finish,
				text: () => draft().text,
				render(width: number, cap: number) {
					if (paintedWidth !== width) {
						releasePaintCache(node);
						paintedWidth = width;
					}
					const rows = cap > 0 ? paintNode(env, node, width, cap).rows : [];
					const height = Math.min(cap, Math.max(minimumEditorRows, rows.length));
					if (input.pageRows !== height) input = widgetContext(nodes, { focus, pageRows: height });
					return { rows, height };
				},
				overflows: () => lastLayout(node).length > input.pageRows,
				key: (key: NonNullable<ReturnType<typeof decodeKey>>) => fieldWidget.key?.(node, key, input),
				paste: (data: string) => {
					const event = decodeInput(data)[0];
					if (event?.type === "paste") fieldWidget.paste?.(node, event.paste, input);
				},
				dispose: () => node.dispose(),
			};
		}
		function closeEditor(text?: string) {
			if (!editor) return;
			const field = editor;
			editor = undefined;
			field.dispose();
			field.finish(text);
		}
		function startConclusion() {
			if (action || editor || history.running || history.thread().status !== "open" || !ctx.isIdle()) return;
			const abort = new AbortController();
			draftAbort = abort;
			history.notice = undefined;
			progress = "drafting";
			action = (async () => {
				try {
					const result = await conclude(draft => {
						if (abort.signal.aborted) return Promise.resolve(undefined);
						const review = Promise.withResolvers<string | undefined>();
						progress = undefined;
						editor = openEditor(draft, `Conclusion for thread ${history.index + 1} · Enter save · Shift+Enter new line · Esc cancel`, text => {
							if (text !== undefined) progress = "saving";
							review.resolve(text);
						});
						ui.requestRender();
						return review.promise;
					}, abort.signal);
					if (result && "review" in result) {
						review = result.review;
						scrollTop = 0;
					} else if (result) {
						history.notice = { text: result.notice, color: "dim" };
					}
				} catch (error) {
					if (!abort.signal.aborted) report(ctx, errorText(error), "error", history);
				} finally {
					progress = undefined;
					draftAbort = undefined;
					action = undefined;
					history.refresh?.();
				}
			})();
			ui.requestRender();
		}
		function startSend(message: string) {
			history.notice = undefined;
			progress = "sending";
			action = send(message).catch(error => {
				report(ctx, errorText(error), "error", history);
			}).finally(() => {
				progress = undefined;
				action = undefined;
				history.refresh?.();
			});
		}
		function startAnnotation() {
			const index = history.index;
			const thread = history.thread();
			const answer = thread.status === "pending" ? undefined : thread.log.findLast(turn => turn.answer.trim())?.answer;
			if (!answer) {
				history.notice = { text: "This thread has no agent answer to annotate", color: "dim" };
				return;
			}
			history.notice = undefined;
			action = (async () => {
				try {
					const result = await ctx.annotations.open({ source: { kind: "text", text: answer, label: `Thread ${index + 1} answer` }, deliver: "none" });
					if (result?.kind !== "text" || !result.annotations.length || !result.text.trim() || history.index !== index || !history.close) return;
					scrollTop = undefined;
					reply(result.text.trim());
				} catch (error) {
					report(ctx, errorText(error), "error", history);
				} finally {
					action = undefined;
					history.refresh?.();
				}
			})();
		}

		if (entry.kind === "conclude") queueMicrotask(() => {
			if (history.close) startConclusion();
		});
		return {
			render(width: number) {
				if (width <= 0) return [];
				const height = ui.size().rows;
				const thread = history.thread();
				const running = history.running !== undefined;
				const instructions = editor?.label
					?? (progress === "drafting" ? "Drafting conclusion…"
						: progress === "saving" ? "Saving conclusion…"
						: progress === "sending" ? "Sending conclusions…"
						: review !== undefined ? "Enter send · e edit · Esc back"
						: running ? "running · Esc close view (the turn keeps running)"
						: thread.status === "done" ? "a annotate or r reply to reopen · Esc close"
						: thread.status === "pending" ? "Esc close"
						: "a annotate · r reply · d conclude · Esc close");
				if (cached && cached.index !== history.index) scrollTop = undefined;
				const editorFooter = editor && wrap(instructions, width);
				const reserved = editorFooter ? 1 + editorFooter.length + Number(!!history.notice)
					+ (review === undefined ? minimumThreadBodyRows : 0) : 0;
				const editorCap = Math.min(Math.max(0, height - 2), Math.max(minimumEditorRows, height - reserved));
				const input = editor?.render(width, editorCap);
				const editorHeight = input?.height ?? 0;
				if (cached?.width !== width || cached.height !== height || cached.thread !== thread || cached.running !== running
					|| cached.index !== history.index || cached.editorHeight !== editorHeight
					|| cached.instructions !== instructions || cached.notice !== history.notice || cached.review !== review) {
					cached = layout(width, height, thread, editorHeight, instructions, editorFooter);
				}
				const { header, body, footer, pageSize } = cached;
				const live = history.running ? liveRows(history.running, width) : undefined;
				maxScroll = Math.max(0, body.length + (live?.length ?? 0) - pageSize);
				const start = Math.min(scrollTop ?? maxScroll, maxScroll);
				const rows = [...header];
				for (let at = start; at < start + pageSize; at++) rows.push(body[at] ?? live?.[at - body.length] ?? "");
				rows.push(...footer);
				if (input) {
					rows.push(...input.rows);
					for (let at = input.rows.length; at < input.height; at++) rows.push("");
				}
				return rows;
			},
			handleInput(data: string) {
				if (editor && data.startsWith("\x1b[200~")) {
					editor.paste(data);
					return;
				}
				const key = decodeKey(data, { backspaceIsCtrl: false });
				if (!key || key.kind === "release") return;
				if (editor && ((key.id !== "pageUp" && key.id !== "pageDown") || editor.overflows())) {
					if (widgetKeyMatches(key, "select.cancel")) closeEditor();
					else if (getKeybindings().matches(key, "tui.input.submit")) {
						const text = editor.text();
						if (text.trim()) closeEditor(text);
					} else editor.key(key);
					return;
				}
				if (review !== undefined) {
					if (progress !== "sending") {
						switch (key.id) {
							case "enter": startSend(review); return;
							case "e":
								editor = openEditor(review, "Edit conclusions · Enter save · Shift+Enter new line · Esc cancel", text => {
									if (text === undefined) return;
									review = text;
									scrollTop = 0;
								});
								return;
							case "escape":
								review = undefined;
								history.notice = undefined;
								scrollTop = undefined;
								return;
						}
					}
					scrollTop = scrollPosition(key.id, scrollTop, maxScroll, cached?.pageSize ?? 1);
					return;
				}
				if (history.running && key.id !== "escape" && key.id !== "r" && key.id !== "d" && keybindings.matches(key, "app.interrupt")) {
					ctx.abort();
					return;
				}
				switch (key.id) {
					case "escape": if (progress !== "saving") history.close?.(); break;
					case "enter": break;
					case "r":
						if (!action && !history.running && history.thread().status !== "pending") {
							editor = openEditor("", `Reply to thread ${history.index + 1} · Enter send · Shift+Enter new line · Esc cancel`, text => {
								if (text === undefined) return;
								scrollTop = undefined;
								reply(text.trim());
							});
						}
						break;
					case "a":
						if (!action && !history.running && history.thread().status !== "pending") startAnnotation();
						break;
					case "d": startConclusion(); break;
					default: scrollTop = scrollPosition(key.id, scrollTop, maxScroll, cached?.pageSize ?? 1);
				}
			},
			dispose() {
				draftAbort?.abort();
				closeEditor();
			},
		};
	}
}

function errorText(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

function report(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error", history?: ThreadHistory) {
	if (history?.close) history.notice = { text, color: level === "error" ? "error" : "dim" };
	else ctx.ui.notify(text, level);
}

function assistantText(message: AssistantMessage) {
	return message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
}

function usesTools(message: AssistantMessage) {
	return message.stopReason === "toolUse" || message.content.some(block => block.type === "toolCall");
}

async function loadRun(path: string): Promise<RunFile> {
	let json: string;
	try {
		json = await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "absent" };
		throw error;
	}
	let data: unknown;
	try {
		data = JSON.parse(json);
	} catch {
		return { kind: "invalid" };
	}
	if (!runSchema.allows(data) || !data.anchorId || !data.threads.length || data.threads.some(thread =>
		!thread.note.trim() ||
		(thread.status !== "pending" && (!thread.firstId || !thread.leafId)) ||
		(thread.status !== "pending" && thread.conclusion !== undefined && !thread.conclusion.trim())
	)) {
		return { kind: "invalid" };
	}
	return {
		kind: "present",
		run: { ...data, threads: data.threads.map(thread => thread.status === "pending" ? thread : { ...thread, log: thread.log ?? [] }) },
	};
}

async function saveRun(path: string, run: Run) {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${crypto.randomUUID()}.tmp`;
	try {
		await writeFile(temporary, JSON.stringify(run), { mode: 0o600 });
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
}

function threadPrompt(thread: Thread, index: number, total: number) {
	return [
		`Annotation thread ${index + 1} of ${total} about your reply above.`,
		`> ${thread.quote ?? wholeReply}`,
		`Note: ${thread.note}`,
		"",
		"Discuss only this note. The other notes have their own threads.",
		"You may read files and run read-only commands to clarify this note. Do not change files; changes wait until every thread is done.",
		"Do not perform the work the note asks for.",
		"Resolve what is unclear and say what should be done.",
	].join("\n");
}

function threadReplyPrompt(thread: StartedThread, index: number, total: number, question: string) {
	return [
		`Reply in annotation thread ${index + 1} of ${total} about your reply at the start of this thread.`,
		`> ${thread.quote ?? wholeReply}`,
		`Note: ${thread.note}`,
		"Answer only about this note. Ignore other work on this branch. Do not change files.",
		"",
		question,
	].join("\n");
}

function isUserMessageEntry(entry: SessionEntry | undefined): entry is UserMessageEntry {
	return entry?.type === "message" && entry.message.role === "user";
}

function promptBelow(anchorId: string, branch: readonly SessionEntry[]): UserMessageEntry | undefined {
	const at = branch.findIndex(entry => entry.id === anchorId);
	if (at === -1) return;
	for (let i = at + 1; i < branch.length; i++) {
		const entry = branch[i];
		if (isUserMessageEntry(entry)) return entry;
	}
}

async function rememberThread(path: string, run: Run, branch: readonly SessionEntry[]) {
	const first = promptBelow(run.anchorId, branch);
	const leaf = branch.at(-1);
	if (!first || !leaf) return -1;
	for (const [index, thread] of run.threads.entries()) {
		if (thread.status === "pending" || thread.firstId !== first.id) continue;
		if (thread.leafId !== leaf.id) {
			run.threads[index] = { ...thread, leafId: leaf.id };
			await saveRun(path, run);
		}
		return index;
	}
	if (!run.threads.some(thread => thread.status === "pending")) return -1;
	let text = "";
	if (Array.isArray(first.message.content)) {
		for (const block of first.message.content) if (block.type === "text") text += block.text;
	} else {
		text = first.message.content;
	}
	for (const [index, thread] of run.threads.entries()) {
		if (thread.status === "pending" && text === threadPrompt(thread, index, run.threads.length)) {
			run.threads[index] = { ...thread, status: "open", firstId: first.id, leafId: leaf.id, log: [] };
			await saveRun(path, run);
			return index;
		}
	}
	return -1;
}

export default function annotateThreads(pi: ExtensionAPI) {
	let subagentFocused = false;
	let busy = false;
	let threadSend: ThreadSend | undefined;
	pi.on("agent_view_changed", ({ agentId }) => { subagentFocused = agentId !== undefined; });
	const currentSend = (ctx: ExtensionContext) =>
		threadSend && ctx.agent.kind === "main" && ctx.sessionManager.getArtifactsDir() === threadSend.artifacts ? threadSend : undefined;
	pi.on("message_start", ({ message }, ctx) => {
		const active = currentSend(ctx);
		const history = active?.history;
		const turn = history?.running;
		if (active?.stage !== "recording" || !history || !turn || message.role !== "assistant") return;
		const previous = turn.current && assistantText(turn.current);
		if (previous) turn.previous.push(previous);
		turn.current = undefined;
		turn.timestamp = message.timestamp;
		turn.working = false;
		history.refresh?.();
	});
	pi.on("message_update", ({ message, assistantMessageEvent }, ctx) => {
		const active = currentSend(ctx);
		const history = active?.history;
		const turn = history?.running;
		if (active?.stage !== "recording" || !history || !turn || message.role !== "assistant" || turn.timestamp !== message.timestamp
			|| assistantMessageEvent.type !== "text_delta") return;
		turn.current = message;
		history.refresh?.();
	});
	pi.on("message_end", async ({ message }, ctx) => {
		const active = currentSend(ctx);
		if (!active) return;
		if (message.role === "user" && !message.synthetic && message.attribution !== "agent") {
			if (active.stage === "recording") active.stage = "ended";
			if (active.stage !== "waiting") return;
			active.stage = "recording";
			if (active.record) {
				await setImmediate();
				await active.record(ctx);
			}
		} else if (message.role === "assistant" && active.stage === "recording") {
			active.assistant = message;
			const history = active.history;
			const turn = history?.running;
			if (history && turn) {
				turn.timestamp = undefined;
				turn.current = message;
				turn.working = message.stopReason !== "aborted" && message.stopReason !== "error" && usesTools(message);
				history.refresh?.();
			}
		}
	});
	pi.on("session_tree", async ({ oldLeafId }, ctx) => {
		if (busy || !oldLeafId || ctx.agent.kind === "sub") return;
		const artifacts = ctx.sessionManager.getArtifactsDir();
		if (!artifacts) return;
		const path = join(artifacts, stateFile);
		const loaded = await loadRun(path);
		if (loaded.kind === "present") await rememberThread(path, loaded.run, ctx.sessionManager.getBranch(oldLeafId));
	});

	const command: Parameters<ExtensionAPI["registerCommand"]>[1] = {
		description: "Discuss notes on the latest reply in separate threads",
		getArgumentCompletions: prefix => "done".startsWith(prefix)
			? [{ value: "done", label: "done", description: "Conclude the thread on the current branch" }]
			: null,
		async handler(args, ctx) {
			if (subagentFocused || ctx.agent.kind === "sub") {
				ctx.ui.notify("Switch to the main view to use annotation threads", "info");
				return;
			}
			const action = args.trim();
			if (action && action !== "done") {
				ctx.ui.notify("Use /annotate-threads or /annotate-threads done", "info");
				return;
			}
			if (busy) {
				ctx.ui.notify("An annotation thread command is already running", "info");
				return;
			}
			const artifacts = ctx.sessionManager.getArtifactsDir();
			if (!artifacts) {
				ctx.ui.notify("Annotation threads require a saved session", "info");
				return;
			}
			const path = join(artifacts, stateFile);
			busy = true;
			try {
				const send: SendPrompt = async (prompt, record, history) => {
					const active: ThreadSend = { artifacts, stage: "waiting", record, history };
					threadSend = active;
					let failure: { error: unknown } | undefined;
					try {
						await pi.sendUserMessage(prompt);
					} catch (error) {
						failure = { error };
					} finally {
						threadSend = undefined;
					}
					if (failure) report(ctx, errorText(failure.error), "error", history);
					if (active.stage === "waiting") return;
					const assistant = active.assistant;
					const interrupted = assistant?.stopReason === "aborted"
						|| failure?.error instanceof Error && failure.error.name === "AbortError";
					const toolOnly = assistant && usesTools(assistant);
					const status = interrupted ? "interrupted"
						: failure || assistant?.stopReason === "error" ? "error"
						: !assistant || toolOnly ? "interrupted" : "complete";
					if (!failure && assistant?.stopReason === "error" && history?.close) {
						report(ctx, assistant.errorMessage || "The annotation thread turn failed", "error", history);
					}
					const answer = assistant && (!toolOnly || assistant.stopReason === "error" || assistant.stopReason === "aborted")
						? assistantText(assistant)
						: "";
					return { answer, status };
				};
				await runCommand(ctx, send, path, action, () => {
					if (!subagentFocused && artifacts === ctx.sessionManager.getArtifactsDir()) return true;
					ctx.ui.notify("Return to the original session's main view to continue annotation threads", "info");
					return false;
				});
			} catch (error) {
				ctx.ui.notify(errorText(error), "error");
			} finally {
				busy = false;
			}
		},
	};
	pi.registerCommand("annotate-threads", command);
	pi.registerShortcut("alt+shift+g", {
		description: "Start annotation threads or open the run menu",
		handler: ctx => command.handler("", ctx as ExtensionCommandContext),
	});
}

async function runCommand(ctx: ExtensionCommandContext, send: SendPrompt, path: string, action: string, inMainView: () => boolean) {
	function stayInMainView(history?: ThreadHistory) {
		if (inMainView()) return true;
		history?.close?.();
		return false;
	}

	async function navigate(target: string, history?: ThreadHistory) {
		const { cancelled } = await ctx.navigateTree(target, { summarize: false });
		if (!stayInMainView(history)) return false;
		if (cancelled) {
			report(ctx, "Annotation thread navigation cancelled", "info", history);
			return false;
		}
		return true;
	}

	async function sendAtAnchor(run: Run, prompt: string, afterSend: (firstId: string, leafId: string) => Promise<void>, history?: ThreadHistory) {
		if (ctx.sessionManager.getLeafId() !== run.anchorId && !await navigate(run.anchorId, history)) return;
		if (ctx.sessionManager.getLeafId() !== run.anchorId) {
			report(ctx, "Cannot send directly below the annotated reply", "warning", history);
			return;
		}
		let checkpoint: Promise<void> | undefined;
		const record: RecordPrompt = async current => {
			if (checkpoint) return checkpoint;
			if (current.sessionManager.getArtifactsDir() !== dirname(path)) return;
			const branch = current.sessionManager.getBranch();
			const first = promptBelow(run.anchorId, branch);
			const leaf = branch.at(-1);
			if (first && leaf) {
				checkpoint = current.sessionManager.flush().then(() => afterSend(first.id, leaf.id));
				await checkpoint;
			}
		};
		const result = await send(prompt, record, history);
		await record(ctx);
		if (!checkpoint) {
			if (!history?.notice) report(ctx, "The message was not added below the annotated reply", "warning", history);
			return;
		}
		return result;
	}

	async function selectThread(run: Run, index: number, entry: HistoryEntry = { kind: "thread" }) {
		await ctx.waitForIdle();
		if (!inMainView()) return;
		const previous = entry.kind === "thread" ? await rememberThread(path, run, ctx.sessionManager.getBranch()) : index;
		const selected = run.threads[index]!;
		if (selected.status !== "pending" && previous !== index) {
			const target = ctx.sessionManager.getEntry(selected.leafId);
			if (target && !isUserMessageEntry(target) && !await navigate(selected.leafId)) return;
		}
		const history: ThreadHistory = { index, thread: () => run.threads[history.index]! };
		let turn: Promise<void> | undefined;
		function startTurn(kind: RunningTurn["kind"], question: string, sendTurn: () => Promise<void>) {
			history.notice = undefined;
			if (ctx.mode === "tui") history.running = { kind, question, previous: [], working: false };
			history.refresh?.();
			turn = Promise.resolve().then(async () => {
				try {
					await sendTurn();
					stayInMainView(history);
				} catch (error) {
					report(ctx, errorText(error), "error", history);
				} finally {
					history.running = undefined;
					history.refresh?.();
				}
			});
		}
		function startPendingThread(index: number) {
			const selected = run.threads[index]!;
			if (selected.status !== "pending") return;
			startTurn("note", selected.note, async () => {
				const result = await sendAtAnchor(run, threadPrompt(selected, index, run.threads.length), async (firstId, leafId) => {
					run.threads[index] = { ...selected, status: "open", firstId, leafId, log: [] };
					await saveRun(path, run);
				}, history);
				const started = run.threads[index]!;
				if (result && started.status !== "pending") {
					await appendTurn(run, index, started, { ...result, kind: "note", question: selected.note });
				}
			});
		}

		function sendReply(question: string) {
			const index = history.index;
			const thread = run.threads[index]!;
			if (thread.status === "pending") return;
			startTurn("reply", question, async () => {
				await ctx.waitForIdle();
				if (!stayInMainView(history)) return;
				if (ctx.sessionManager.getLeafId() !== thread.leafId) {
					const target = ctx.sessionManager.getEntry(thread.leafId);
					if (!target || isUserMessageEntry(target)) {
						report(ctx, `Cannot resume thread ${index + 1} at its saved reply. Use /tree to restore its branch.`, "warning", history);
						return;
					}
					if (!await navigate(thread.leafId, history)) return;
					if (ctx.sessionManager.getLeafId() !== thread.leafId) {
						report(ctx, "Cannot send directly below the saved thread reply", "warning", history);
						return;
					}
				}
				const result = await send(threadReplyPrompt(thread, index, run.threads.length, question), undefined, history);
				if (result) await appendTurn(run, index, thread, { ...result, kind: "reply", question });
			});
		}

		async function concludeInline(edit: EditConclusion, signal: AbortSignal) {
			const result = await concludeThread(run, history.index, edit, signal, () => stayInMainView(history));
			if (result.kind === "warning") return { notice: result.message };
			if (result.kind === "unfinished") return { notice: "Use /annotate-threads to select an unfinished thread" };
			if (result.kind === "review") return { review: conclusionsMessage(run) };
			if (result.kind === "next") {
				await ctx.waitForIdle();
				if (signal.aborted || !stayInMainView(history)) return;
				history.index = result.index;
				startPendingThread(result.index);
			}
		}

		startPendingThread(index);
		try {
			await showThreadHistory(ctx, history, run.threads.length, entry, sendReply, concludeInline, message => submitConclusions(run, message, history));
		} finally {
			await turn;
		}
	}

	async function appendTurn(run: Run, index: number, thread: StartedThread, turn: ThreadTurn) {
		if (ctx.sessionManager.getArtifactsDir() !== dirname(path)) return;
		const leafId = ctx.sessionManager.getLeafId();
		if (!leafId) return;
		await ctx.sessionManager.flush();
		run.threads[index] = { ...thread, status: "open", leafId, log: [...thread.log, turn] };
		await saveRun(path, run);
	}

	async function concludeThread(run: Run, index: number, edit: EditConclusion, signal?: AbortSignal, canContinue = inMainView): Promise<ConclusionResult> {
		const thread = run.threads[index];
		const branch = ctx.sessionManager.getBranch();
		const tip = branch.findLast(entry => entry.type !== "model_usage");
		if (!thread || thread.status === "pending" || !tip || promptBelow(run.anchorId, branch)?.id !== thread.firstId) {
			return { kind: "warning", message: "Select an annotation thread before concluding it" };
		}
		if (!ctx.runEphemeralTurn) throw new Error("This host cannot draft annotation thread conclusions");
		const { replyText } = await ctx.runEphemeralTurn({
			promptText: [
				"In a few lines, state what this annotation thread decided and what must be done. Base the conclusion only on this thread log, not the surrounding conversation. Keep any unresolved points explicit. Do not start the work.",
				`Quote: ${thread.quote ?? wholeReply}\nNote: ${thread.note}`,
				"Thread log:",
				...thread.log.map(turn => {
					const answer = `Agent (${turn.status}): ${turn.answer}`;
					return turn.kind === "reply" ? `You: ${turn.question}\n${answer}` : answer;
				}),
			].join("\n\n"),
			signal,
		});
		if (signal?.aborted || !canContinue()) return { kind: "cancelled" };
		const conclusion = await edit(replyText);
		if (!conclusion?.trim() || signal?.aborted || !canContinue()) return { kind: "cancelled" };
		const current = ctx.sessionManager.getBranch();
		const leaf = current.at(-1);
		if (!leaf || current.findLast(entry => entry.type !== "model_usage")?.id !== tip.id) {
			return { kind: "warning", message: "The thread changed while its conclusion was open. Run /annotate-threads done again." };
		}
		const done = { ...thread, status: "done", leafId: leaf.id, conclusion } as const;
		const threads = run.threads.slice();
		threads[index] = done;
		await saveRun(path, { ...run, threads });
		run.threads[index] = done;
		const next = run.threads.findIndex(item => item.status === "pending");
		if (next !== -1) return { kind: "next", index: next };
		return { kind: run.threads.every(item => item.status === "done") ? "review" : "unfinished" };
	}

	function conclusionsMessage(run: Run) {
		const sections: string[] = [];
		for (const [index, thread] of run.threads.entries()) {
			if (thread.status !== "done") throw new Error("Finish all annotation threads before sending conclusions");
			sections.push(`## Thread ${index + 1}: "${thread.quote ?? wholeReply}"\nNote: ${thread.note}\nConclusion: ${thread.conclusion}`);
		}
		const heading = `Conclusions from ${run.threads.length} annotation threads about your reply above. Each thread ran on its own branch, so you have not seen them. Act on these conclusions.`;
		return [heading, ...sections].join("\n\n");
	}

	async function submitConclusions(run: Run, message: string, history?: ThreadHistory) {
		if (!message.trim()) return;
		await ctx.waitForIdle();
		if (!stayInMainView(history)) return;
		await sendAtAnchor(run, message, async () => {
			await rm(path);
			history?.close?.();
		}, history);
	}

	async function sendConclusionsOutsideTui(run: Run) {
		let message = conclusionsMessage(run);
		while (inMainView()) {
			const choice = await ctx.ui.select(`${sendConclusionsLabel}\n\n${cleanViewText(message)}`, ["Send", "Edit", "Cancel"]);
			if (!inMainView()) return;
			if (choice === "Send") {
				await submitConclusions(run, message);
				return;
			}
			if (choice !== "Edit") return;
			message = await ctx.ui.editor("Edit conclusions", message) ?? message;
		}
	}

	async function abandon() {
		if (await ctx.ui.confirm("Abandon annotation threads?", "The branches will stay in the session tree.") && inMainView()) await rm(path);
	}

	await ctx.waitForIdle();
	if (!inMainView()) return;
	const loaded = await loadRun(path);
	if (loaded.kind === "invalid") {
		ctx.ui.notify(`Invalid annotation thread state: ${path}`, "warning");
		if (await ctx.ui.select("Invalid annotation thread state", [abandonLabel]) === abandonLabel && inMainView()) await abandon();
		return;
	}
	if (loaded.kind === "absent") {
		if (action === "done") {
			ctx.ui.notify("No active annotation threads", "info");
			return;
		}
		const source = latestAssistantTextReviewSource(ctx.sessionManager.getBranch(), ctx.sessionManager.getSessionId());
		if (source?.provenance?.kind !== "latest-assistant") {
			ctx.ui.notify("No assistant reply to annotate", "info");
			return;
		}
		if (ctx.mode !== "tui") {
			ctx.ui.notify("Start annotation threads from the interactive terminal view", "info");
			return;
		}
		const threadSource = { ...source, label: `Annotate Threads · ${source.label}`, toJSON: () => source };
		const result = await showTextReviewOverlay(ctx, threadSource);
		if (!result?.annotations.length) {
			ctx.ui.notify(result ? "No notes to discuss" : "Annotation dismissed", "info");
			return;
		}
		if (!inMainView()) return;
		await ctx.waitForIdle();
		if (!inMainView() || !await navigate(source.provenance.entryId)) return;
		const anchorId = ctx.sessionManager.getLeafId();
		if (!anchorId) throw new Error("No branch point for the annotated reply");
		const started: Run = { anchorId, threads: result.annotations.map(note => ({ ...note, status: "pending" })) };
		await saveRun(path, started);
		await selectThread(started, 0);
		return;
	}

	const { run } = loaded;
	if (!ctx.sessionManager.getEntry(run.anchorId) || run.threads.some(thread =>
		thread.status !== "pending" && !ctx.sessionManager.getEntry(thread.firstId)
	)) {
		await rm(path);
		ctx.ui.notify("Cleared annotation threads whose reply or first message is missing from this session", "warning");
		return;
	}
	const branch = ctx.sessionManager.getBranch();
	const index = await rememberThread(path, run, branch);

	if (action === "done") {
		if (ctx.mode === "tui") {
			if (index === -1) ctx.ui.notify("Select an annotation thread before concluding it", "info");
			else await selectThread(run, index, { kind: "conclude" });
			return;
		}
		const result = await concludeThread(run, index, draft => ctx.ui.editor(`Conclusion for thread ${index + 1}`, draft));
		if (result.kind === "next") await selectThread(run, result.index);
		else if (result.kind === "review") await sendConclusionsOutsideTui(run);
		else if (result.kind === "unfinished") ctx.ui.notify("Use /annotate-threads to select an unfinished thread", "info");
		else if (result.kind === "warning") ctx.ui.notify(result.message, index === -1 ? "info" : "warning");
		return;
	}

	const labels = run.threads.map((thread, threadIndex) => {
		const quote = sanitizeText(thread.quote ?? wholeReply).replace(/\s+/g, " ").trim();
		const status = threadIndex === index ? `${thread.status}, current` : thread.status;
		return `${threadIndex + 1}. [${status}] ${truncate(quote || "(blank line)", 55)}`;
	});
	const menu = [...labels];
	if (run.threads.every(thread => thread.status === "done")) menu.push(sendConclusionsLabel);
	menu.push(abandonLabel);
	const choice = await ctx.ui.select("Annotation threads", menu);
	if (!choice || !inMainView()) return;
	if (choice === abandonLabel) {
		await abandon();
	} else if (choice === sendConclusionsLabel) {
		if (ctx.mode === "tui") await selectThread(run, index === -1 ? run.threads.length - 1 : index, { kind: "review", message: conclusionsMessage(run) });
		else await sendConclusionsOutsideTui(run);
	} else {
		const index = labels.indexOf(choice);
		if (index !== -1) await selectThread(run, index);
	}
}
