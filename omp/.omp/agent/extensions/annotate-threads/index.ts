import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { type } from "@oh-my-pi/omptype";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/render";
import { replaceTabs, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";

const annotationFields = { note: "string", "quote?": "string", "line?": "number.integer >= 1" } as const;
const startedFields = { ...annotationFields, firstId: "string", leafId: "string" } as const;
const threadSchema = type({ ...annotationFields, status: "'pending'" })
	.or({ ...startedFields, status: "'open'" })
	.or({ ...startedFields, status: "'done'", conclusion: "string" });
const runSchema = type({ anchorId: "string", threads: threadSchema.array() });
type Run = typeof runSchema.infer;
type Thread = typeof threadSchema.infer;
type StartedThread = Exclude<Thread, { status: "pending" }>;
type RunFile = { kind: "absent" } | { kind: "invalid" } | { kind: "present"; run: Run };
type RecordPrompt = (ctx: ExtensionContext) => Promise<void>;
type SendPrompt = (text: string, record: RecordPrompt) => Promise<void>;
type MessageEntry = Extract<SessionEntry, { type: "message" }>;
type UserMessageEntry = MessageEntry & { message: Extract<MessageEntry["message"], { role: "user" }> };
type HistoryLayout = { width: number; height: number; header: string[]; body: string[]; footer: string[]; pageSize: number };

const stateFile = "annotate-threads.json";
const wholeReply = "(the whole reply)";
const sendConclusionsLabel = "Send conclusions";
const abandonLabel = "Abandon threads";
const stringSchema = type("string");

function toolLine(call: ToolCall, width: number) {
	const oneLine = (value: string) => sanitizeText(value).replace(/\s+/g, " ").trim();
	const { i, intent } = call.arguments;
	let summary = stringSchema.allows(i) ? oneLine(i) : "";
	if (!summary && stringSchema.allows(intent)) summary = oneLine(intent);
	if (!summary) {
		const keys = Object.keys(call.arguments);
		const key = keys.find(key => stringSchema.allows(call.arguments[key]) && call.arguments[key].trim());
		summary = key ? oneLine(`${key}: ${call.arguments[key]}`) : oneLine(keys.slice(0, 3).join(", "));
	}
	const name = oneLine(call.name);
	return truncate(summary ? `${name} · ${summary}` : name, Math.min(width, 100));
}

async function showThreadHistory(ctx: ExtensionContext, thread: StartedThread, index: number, total: number, branch: readonly SessionEntry[]) {
	if (ctx.mode !== "tui") return;
	const first = branch.findIndex(entry => entry.id === thread.firstId);
	if (first === -1) {
		ctx.ui.notify("Cannot show history because the selected thread is not on the current branch.", "warning");
		return;
	}
	const instructions = thread.status === "done"
		? "This thread is done. Reply below to reopen the discussion, or pick another thread."
		: "Reply below to continue, or run /annotate-threads done to conclude it.";
	await ctx.ui.custom<void>((ui, theme, _keybindings, done) => {
		const clean = (text: string) => replaceTabs(sanitizeText(text));
		function layout(width: number, height: number): HistoryLayout {
			const header = [theme.style("strong", theme.fg("accent", truncate(`Thread ${index + 1} of ${total} · ${thread.status}`, width)))];
			const annotation = wrap(clean(`Quote: ${thread.quote ?? wholeReply}\nNote: ${thread.note}`), width);
			const footer = wrap(instructions, width).slice(0, Math.max(0, height - 2));
			const pinAnnotation = annotation.length * 2 <= height - footer.length - 2;
			const body: string[] = pinAnnotation ? [] : annotation;
			if (pinAnnotation) header.push(...annotation, "");
			else body.push("");
			const markdown = (text: string) => renderMarkdownFrame(clean(text), width, { theme, hyperlinks: false }).rows;
			for (let at = first; at < branch.length; at++) {
				const entry = branch[at]!;
				const message = entry.type === "message" ? entry.message : undefined;
				const content = entry.type === "custom_message" && entry.display ? entry.content
					: message?.role === "user" || message?.role === "assistant" ? message.content
					: undefined;
				if (!content) continue;
				const label = entry.type === "custom_message" ? "Notice" : message?.role === "user" ? "User" : "Assistant";
				const start = body.length;
				const append = (rows: readonly string[]) => {
					if (!rows.length) return;
					if (body.length === start) body.push(theme.style("strong", label));
					for (const row of rows) body.push(row);
				};
				if (Array.isArray(content)) {
					for (const block of content) {
						if (block.type === "text") append(markdown(block.text));
						else if (block.type === "toolCall") append([theme.fg("muted", toolLine(block, width))]);
					}
				} else {
					append(markdown(content));
				}
				if (body.length > start) body.push("");
			}
			if (thread.status === "done") {
				body.push(theme.style("strong", "Conclusion"));
				for (const row of markdown(thread.conclusion)) body.push(row);
			} else if (body.at(-1) === "") {
				body.pop();
			}
			if (height - header.length - footer.length >= 4) {
				footer.unshift("");
				footer.push(theme.fg("dim", truncate("↑/↓  PageUp/PageDown  Home/End · Esc/Enter to close", width)));
			}
			return { width, height, header, body, footer, pageSize: Math.max(0, height - header.length - footer.length) };
		}

		let cached: HistoryLayout | undefined;
		let fromEnd = 0;
		return {
			render(width: number) {
				if (width <= 0) return [];
				const height = ui.size().rows;
				if (cached?.width !== width || cached.height !== height) cached = layout(width, height);
				const { header, body, footer, pageSize } = cached;
				const maxScroll = Math.max(0, body.length - pageSize);
				fromEnd = Math.min(fromEnd, maxScroll);
				const start = maxScroll - fromEnd;
				const rows = [...header];
				for (let at = 0; at < pageSize; at++) rows.push(body[start + at] ?? "");
				rows.push(...footer);
				return rows;
			},
			handleInput(data: string) {
				switch (decodeKey(data, { backspaceIsCtrl: false })?.id) {
					case "escape":
					case "enter": done(); break;
					case "up": fromEnd++; break;
					case "down": fromEnd = Math.max(0, fromEnd - 1); break;
					case "pageUp": fromEnd += cached?.pageSize ?? 1; break;
					case "pageDown": fromEnd = Math.max(0, fromEnd - (cached?.pageSize ?? 1)); break;
					case "home": fromEnd = Infinity; break;
					case "end": fromEnd = 0; break;
				}
			},
		};
	}, { overlay: true, fullscreen: true });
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
		(thread.status === "done" && !thread.conclusion.trim())
	)) {
		return { kind: "invalid" };
	}
	return { kind: "present", run: data };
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
			run.threads[index] = { ...thread, status: "open", firstId: first.id, leafId: leaf.id };
			await saveRun(path, run);
			return index;
		}
	}
	return -1;
}

export default function annotateThreads(pi: ExtensionAPI) {
	let subagentFocused = false;
	let busy = false;
	let recordPrompt: RecordPrompt | undefined;
	pi.on("agent_view_changed", ({ agentId }) => { subagentFocused = agentId !== undefined; });
	pi.on("message_end", async ({ message }, ctx) => {
		const record = recordPrompt;
		if (message.role !== "user" || !record) return;
		await setImmediate();
		await record(ctx);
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
				const send: SendPrompt = async (prompt, record) => {
					recordPrompt = record;
					try {
						await pi.sendUserMessage(prompt);
					} finally {
						recordPrompt = undefined;
						await record(ctx);
					}
				};
				await runCommand(ctx, send, path, action, () => {
					if (!subagentFocused && artifacts === ctx.sessionManager.getArtifactsDir()) return true;
					ctx.ui.notify("Return to the original session's main view to continue annotation threads", "info");
					return false;
				});
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			} finally {
				busy = false;
			}
		},
	};
	pi.registerCommand("annotate-threads", command);
	pi.registerShortcut("alt+shift+a", {
		description: "Start annotation threads or open the run menu",
		handler: ctx => command.handler("", ctx as ExtensionCommandContext),
	});
}

async function runCommand(ctx: ExtensionCommandContext, send: SendPrompt, path: string, action: string, inMainView: () => boolean) {
	async function navigate(target: string) {
		const { cancelled } = await ctx.navigateTree(target, { summarize: false });
		if (cancelled) {
			ctx.ui.notify("Annotation thread navigation cancelled", "info");
			return false;
		}
		return inMainView();
	}

	async function sendAtAnchor(run: Run, prompt: string, afterSend: (firstId: string, leafId: string) => Promise<void>) {
		if (ctx.sessionManager.getLeafId() !== run.anchorId && !await navigate(run.anchorId)) return;
		if (ctx.sessionManager.getLeafId() !== run.anchorId) {
			ctx.ui.notify("Cannot send directly below the annotated reply", "warning");
			return;
		}
		let checkpoint: Promise<void> | undefined;
		await send(prompt, async current => {
			if (checkpoint) return checkpoint;
			if (current.sessionManager.getArtifactsDir() !== dirname(path)) return;
			const branch = current.sessionManager.getBranch();
			const first = promptBelow(run.anchorId, branch);
			const leaf = branch.at(-1);
			if (first && leaf) {
				checkpoint = current.sessionManager.flush().then(() => afterSend(first.id, leaf.id));
				await checkpoint;
			}
		});
		if (!checkpoint) ctx.ui.notify("The message was not added below the annotated reply", "warning");
	}

	async function selectThread(run: Run, index: number) {
		await ctx.waitForIdle();
		if (!inMainView()) return;
		let branch = ctx.sessionManager.getBranch();
		const previous = await rememberThread(path, run, branch);
		const thread = run.threads[index]!;
		if (thread.status !== "pending") {
			if (previous !== index) {
				const target = ctx.sessionManager.getEntry(thread.leafId);
				if (!target) {
					ctx.ui.notify("Cannot resume this thread with /annotate-threads. Its saved branch has no selectable reply at the end.", "warning");
					return;
				}
				if (isUserMessageEntry(target)) {
					ctx.ui.notify(`Thread ${index + 1} has no reply yet, so it cannot be reopened from the menu. Use /tree to restore its prompt, or abandon the run.`, "warning");
					return;
				}
				if (!await navigate(thread.leafId)) return;
				branch = ctx.sessionManager.getBranch();
			}
			await showThreadHistory(ctx, thread, index, run.threads.length, branch);
			return;
		}
		try {
			await sendAtAnchor(run, threadPrompt(thread, index, run.threads.length), async (firstId, leafId) => {
				run.threads[index] = { ...thread, status: "open", firstId, leafId };
				await saveRun(path, run);
			});
		} finally {
			if (ctx.sessionManager.getArtifactsDir() === dirname(path)) {
				await rememberThread(path, run, ctx.sessionManager.getBranch());
			}
		}
	}

	async function sendConclusions(run: Run) {
		const sections: string[] = [];
		for (const [index, thread] of run.threads.entries()) {
			if (thread.status !== "done") return;
			sections.push(`## Thread ${index + 1}: "${thread.quote ?? wholeReply}"\nNote: ${thread.note}\nConclusion: ${thread.conclusion}`);
		}
		const heading = `Conclusions from ${run.threads.length} annotation threads about your reply above. Each thread ran on its own branch, so you have not seen them. Act on these conclusions.`;
		const message = await ctx.ui.editor(sendConclusionsLabel, [heading, ...sections].join("\n\n"));
		if (!message?.trim() || !inMainView()) return;
		await ctx.waitForIdle();
		if (!inMainView()) return;
		await sendAtAnchor(run, message, async () => { await rm(path); });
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
		const anchor = ctx.sessionManager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "assistant"
			&& entry.message.content.some(block => block.type === "text" && block.text.trim()));
		if (!anchor) {
			ctx.ui.notify("No assistant reply to annotate", "info");
			return;
		}
		const result = await ctx.annotations.open({ source: { kind: "last" }, deliver: "none" });
		if (result?.kind !== "text" || result.annotations.length === 0) {
			ctx.ui.notify(result ? "No notes to discuss" : "Annotation dismissed", "info");
			return;
		}
		if (!inMainView()) return;
		await ctx.waitForIdle();
		if (!inMainView() || !await navigate(anchor.id)) return;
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
		const thread = run.threads[index];
		const tip = branch.findLast(entry => entry.type !== "model_usage");
		if (!thread || thread.status === "pending" || !tip) {
			ctx.ui.notify("Select an annotation thread before concluding it", "info");
			return;
		}
		if (!ctx.runEphemeralTurn) throw new Error("This host cannot draft annotation thread conclusions");
		const { replyText } = await ctx.runEphemeralTurn({
			promptText: "In a few lines, state what this annotation thread decided and what must be done. Keep any unresolved points explicit. Do not start the work.",
		});
		if (!inMainView()) return;
		const conclusion = await ctx.ui.editor(`Conclusion for thread ${index + 1}`, replyText);
		if (!conclusion?.trim() || !inMainView()) return;
		const current = ctx.sessionManager.getBranch();
		const leaf = current.at(-1);
		if (!leaf || current.findLast(entry => entry.type !== "model_usage")?.id !== tip.id) {
			ctx.ui.notify("The thread changed while its conclusion was open. Run /annotate-threads done again.", "warning");
			return;
		}
		run.threads[index] = { ...thread, status: "done", leafId: leaf.id, conclusion };
		await saveRun(path, run);
		const next = run.threads.findIndex(item => item.status === "pending");
		if (next !== -1) await selectThread(run, next);
		else if (run.threads.every(item => item.status === "done")) await sendConclusions(run);
		else ctx.ui.notify("Use /annotate-threads to select an unfinished thread", "info");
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
		await sendConclusions(run);
	} else {
		const index = labels.indexOf(choice);
		if (index !== -1) await selectThread(run, index);
	}
}
