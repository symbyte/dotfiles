import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { type ExtensionAPI, type ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { jsx, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { defineRolePainter, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import annotateShortcuts from "../annotate-shortcuts";
import { verifyAnnotationThreadShortcut } from "../annotate-threads/test/verify";
import conversationSplit from "../conversation-split";

type Source = { kind: "diff"; diff: string } | { kind: "pr"; ref: string } | { kind: "last" };
type Shortcut = { handler(ctx: ExtensionContext): void | Promise<void> };
type SessionHandler = (event: Record<string, never>, ctx: ExtensionContext) => void;

const PR = "https://github.com/example/code/pull/27";
const COLUMNS = 100;
const ROWS = 12;
const patch = (count: number, newLine = "new") => Array.from({ length: count }, (_, n) => {
	const name = `file-${n}.ts`;
	return `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+${newLine}\n`;
}).join("");

async function branchReview(diff: string, pr = "") {
	const shortcuts = new Map<string, Shortcut>();
	const opened: Source[] = [];
	const notices: string[] = [];
	const git = new Map([
		["rev-parse", "topic\n"],
		["symbolic-ref", "origin/main\n"],
		["merge-base", "ba5e\n"],
		["diff", diff],
	]);
	annotateShortcuts({
		registerShortcut: (key: string, shortcut: Shortcut) => shortcuts.set(key, shortcut),
		exec: async (cmd: string, args: string[]) => {
			const subcommand = args.find(arg => arg !== "--no-pager") ?? "";
			const stdout = cmd === "gh" ? pr : git.get(subcommand);
			assert.notEqual(stdout, undefined, `unexpected command: ${cmd} ${args.join(" ")}`);
			return { code: cmd === "gh" && !pr ? 1 : 0, stdout, stderr: "" };
		},
	} as never);
	await shortcuts.get("alt+shift+d")!.handler({
		cwd: "/checkout",
		sessionManager: { getCwd: () => "/checkout" },
		annotations: { open: async ({ source }: { source: Source }) => opened.push(source) },
		ui: { notify: (message: string) => notices.push(message) },
	} as never);
	assert.equal(shortcuts.has("alt+shift+g"), false, "plain annotation must not take the thread shortcut");
	return { opened, notices };
}

async function verifyBranchReview() {
	const smallPatch = patch(20);
	const [known, tooMany, tooLong, small] = await Promise.all([
		branchReview(patch(39), `${PR}\n`),
		branchReview(patch(21)),
		branchReview(patch(1, "x".repeat(50_001))),
		branchReview(smallPatch),
	]);
	assert.deepEqual(known, { opened: [{ kind: "pr", ref: PR }], notices: [] }, "a 39-file pull request uses the native review source");
	for (const [name, { opened, notices }] of [
		["21 files without a pull request", tooMany],
		["an oversized file without a pull request", tooLong],
	] as const) {
		assert.deepEqual(opened, [], name);
		assert.equal(notices.length, 1, name);
		assert.match(notices[0]!, /too large.*50,000 characters or 20 files.*pull request.*smaller patch/, name);
	}
	assert.deepEqual(small.notices, [], "20 files are within the supplied patch limit");
	assert.equal(small.opened.length, 1);
	const source = small.opened[0];
	assert.ok(source?.kind === "diff");
	assert.equal(source.diff, smallPatch);
}

async function verifyLatestReplyShortcut() {
	const shortcuts = new Map<string, Shortcut>();
	const opened: Source[] = [];
	annotateShortcuts({ registerShortcut: (key: string, shortcut: Shortcut) => shortcuts.set(key, shortcut) } as never);
	const ids = ["\x1bA", "\x1b[97;4u"].map(raw => decodeKey(raw, { backspaceIsCtrl: false })?.id);
	assert.deepEqual(ids, ["alt+shift+a", "alt+shift+a"], "legacy and CSI-u Alt+Shift+A decode to the same key");
	const shortcut = shortcuts.get("alt+shift+a");
	assert.ok(shortcut, "Alt+Shift+A opens plain annotation");
	await shortcut.handler({
		annotations: { open: async ({ source }: { source: Source }) => opened.push(source) },
		ui: { notify: (message: string) => assert.fail(message) },
	} as never);
	assert.deepEqual(opened, [{ kind: "last" }], "Alt+Shift+A annotates the latest assistant reply");
}

function verifySplit(pi: ExtensionAPI) {
	const labels = ["ready chart", "pending chart", "tool activity"];
	defineRolePainter("col", "omp.assistant", (node: UiNode) => ({ rows: node.children().map((child: UiNode) => String(child.props().text)) }));
	const transcript = [
		jsx("col", { children: [jsx("col", { role: "omp.assistant", children: [
			jsx("text", { role: "omp.figure.chart", text: labels[0] }),
			jsx("text", { role: "omp.figure.chart.pending", text: labels[1] }),
			jsx("text", { role: "omp.tool", text: labels[2] }),
		] })] }),
		...Array.from({ length: 16 }, (_, row) => jsx("col", { children: [jsx("text", { role: "omp.user", text: `prompt ${row}` })] })),
	];
	const main = signal<readonly UiNode[]>(transcript.slice(0, 1));
	const handlers = new Map<string, SessionHandler>();
	const notices: string[] = [];
	const warnings: string[] = [];
	let input: ((event: InputEvent) => boolean) | undefined;
	const shell = Object.assign(Object.create({ setInlineMouse() {} }), {
		surface: { main, dock: () => [], layer: () => [] as readonly UiNode[] },
		overlays: { nodes: () => [] },
		transcript: { separator: () => 0 },
		native: () => false,
		size: () => ({ columns: COLUMNS, rows: ROWS }),
		interceptInput: (handler: (event: InputEvent) => boolean) => {
			input = handler;
			return () => { input = undefined; };
		},
	});
	const mode = Object.create(InteractiveMode.prototype, { settings: { value: new Settings({ inMemory: true }) }, shell: { value: shell } });
	const ctx = { mode: "tui", hasUI: true, ui: { notify: (message: string) => notices.push(message) } };
	conversationSplit({
		registerShortcut() {},
		registerCommand() {},
		on: (event: string, handler: SessionHandler) => handlers.set(event, handler),
		logger: { warn: (message: string) => warnings.push(message) },
		getShortcutConflict: (shortcut: string) => pi.getShortcutConflict(shortcut),
	} as never);
	const start = handlers.get("session_start")!;
	start({}, { ...ctx, ui: { ...ctx.ui, onTerminalInput: () => () => {} } } as never);
	start({}, {
		...ctx,
		ui: { ...ctx.ui, onTerminalInput: (handler: (event: InputEvent) => boolean) => mode.interceptInput(handler) },
	} as never);
	try {
		const overlay = shell.surface.layer()[0];
		assert.ok(overlay, "a compatible terminal shell opens the split");
		const env = staticEnvironment(currentTheme());
		const draw = () => {
			const { rows }: { rows: readonly string[] } = paintNode(env, overlay, COLUMNS, ROWS);
			return rows.map(stripVTControlCharacters);
		};
		const rows = draw().map(row => row.split("│"));
		assert.deepEqual(
			[rows[0][0].length, rows[0][1].length],
			[25, 74],
			"the conversation pane starts at 75% of the 99 columns beside the divider",
		);
		const sides = labels.map(label => rows.flatMap(row => row.flatMap((side, index) => side.includes(label) ? [index] : [])));
		assert.deepEqual(sides, [[1], [1], [0]], "pending and complete charts appear only in the conversation pane");
		assert.deepEqual(notices, ["Conversation split could not find OMP's interactive shell. The regular transcript is still available."]);
		assert.deepEqual(warnings, ["Conversation split could not find OMP's interactive shell. The regular transcript is still available."]);
		main.set(transcript);
		const press = (raw: string) => {
			const key = decodeKey(raw, { backspaceIsCtrl: false });
			assert.ok(key, `recognized terminal input: ${JSON.stringify(raw)}`);
			return input!({ type: "key", key });
		};
		assert.match(draw().join("\n"), /Conversation · live/);
		assert.equal(press("\x1b[5;3~"), false, "Alt+PageUp remains available to OMP");
		assert.equal(press("\x1b[6;3~"), false, "Alt+PageDown remains available to OMP");
		for (const key of ["ctrl+alt+pageUp", "ctrl+alt+pageDown", "alt+shift+pageUp", "alt+shift+pageDown"]) {
			assert.equal(pi.getShortcutConflict(key), undefined, `${key} has no installed OMP shortcut conflict`);
		}
		assert.equal(press("\x1b[5;7~"), true);
		assert.match(draw().join("\n"), /Conversation · history/);
		assert.equal(press("\x1b[6;7~"), true);
		assert.match(draw().join("\n"), /Conversation · live/);
	} finally {
		handlers.get("session_shutdown")!({}, ctx as never);
		for (const node of transcript) node.dispose();
	}
}

export default function verify(pi: ExtensionAPI) {
	pi.on("session_start", async () => {
		const results = await Promise.allSettled([
			Promise.resolve().then(() => {
				const ids = ["\x1bG", "\x1b[103;4u"].map(raw => decodeKey(raw, { backspaceIsCtrl: false })?.id);
				assert.deepEqual(ids, ["alt+shift+g", "alt+shift+g"], "legacy and CSI-u Alt+Shift+G decode to the same key");
				return verifyAnnotationThreadShortcut("alt+shift+g");
			}),
			verifyLatestReplyShortcut(),
			verifyBranchReview(),
			Promise.resolve().then(() => verifySplit(pi)),
		]);
		const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
		for (const failure of failures) console.error(failure);
		assert.equal(failures.length, 0, "extension verification failures");
		console.log("Annotation shortcut and conversation split verification passed.");
	});
}
