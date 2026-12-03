// Run with the installed host, not a second copy of its TUI/native modules:
// omp --no-extensions --trusted-extension "$HOME/.omp/agent/extensions/annotate-search/test/verify.ts" \
//   --no-session --no-skills --no-rules --no-context-files --no-lsp --no-title --mode rpc </dev/null
import assert from "node:assert/strict";
import {
	showCodeReviewOverlay,
	showTextReviewOverlay,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/fullscreen";
import { parseReviewDiffSnapshot } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/diff";
import type { AnnotationReviewModel } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/annotation-review-model";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Review as AnnotateRender } from "../../annotate-render/review";
import { ReviewSearch } from "../review";

type UiNode = { props(): { term?: { review?: AnnotationReviewModel } }; children(): readonly UiNode[] };
type Overlay = {
	review: AnnotationReviewModel;
	/** Painted rows, styles kept. */
	paint(): string[];
	/** Body rows without styles. */
	body(): string[];
	/** The footer row (key hints, or the search prompt) without styles. */
	footer(): string;
	/** Text under each highlighted match in the body, in row order. */
	marks(): string[];
	press(id: string, text?: string): boolean;
	close(): Promise<void>;
};

const ROWS = 30;
const theme = currentTheme();

function findReview(node: UiNode): AnnotationReviewModel | undefined {
	return node.props().term?.review ?? node.children().map(findReview).find(Boolean);
}

/** A stand-in command context whose `ui.custom` hands the mounted overlay node to `onMount`; `keys` maps keybinding actions to their keys. */
function overlayContext(
	columns: number,
	onMount: (node: UiNode, done: (value: undefined) => void) => void,
	keys: Readonly<Record<string, string[]>> = {},
): never {
	const ui = { size: () => ({ columns, rows: ROWS }), requestRender() {}, suspend: async <T>(run: () => T) => run() };
	const ctx = {
		cwd: process.cwd(),
		sessionManager: { getArtifactsDir: () => undefined, getSessionId: () => "verify", ensureOnDisk: async () => {} },
		ui: {
			notify() {},
			custom: (factory: (...args: unknown[]) => UiNode) => {
				const { promise, resolve } = Promise.withResolvers<undefined>();
				onMount(factory(ui, theme, { keysFor: (action: string) => keys[action] ?? [] }, resolve), resolve);
				return promise;
			},
		},
	};
	// SAFETY: the overlays read only `cwd`, `sessionManager` and these `ui` members (fullscreen.ts, v19.4).
	return ctx as never;
}

/** Text drawn in reverse video (SGR 7) in `row`, one entry per run. */
function inverseRuns(row: string): string[] {
	const runs: string[] = [];
	let inverse = false;
	let run = "";
	for (const part of row.split(/(\x1b\[[0-9;:]*m)/)) {
		const sgr = /^\x1b\[([0-9;:]*)m$/.exec(part);
		if (!sgr) {
			if (inverse) run += part;
			continue;
		}
		for (const code of (sgr[1] || "0").split(";")) {
			if (code === "7") inverse = true;
			else if (code === "27" || code === "0") inverse = false;
		}
		if (!inverse && run) runs.push(run), (run = "");
	}
	if (run) runs.push(run);
	return runs;
}

/** Mount omp's own overlay `columns` wide and paint it with the terminal painters. */
async function mount<T>(columns: number, open: (ctx: never) => Promise<T>, keys?: Readonly<Record<string, string[]>>): Promise<Overlay> {
	const ready = Promise.withResolvers<{ node: UiNode; finish(): void }>();
	const opened = open(overlayContext(columns, (node, done) => ready.resolve({ node, finish: () => done(undefined) }), keys));
	const { node, finish } = await ready.promise;
	const env = staticEnvironment(theme);
	const paint = () => [...paintNode(env, node, columns).rows];
	paint();
	const review = findReview(node);
	assert.ok(review, "the overlay mounts an annotation review model");
	const bodyRows = (rows: string[]) => rows.slice(2, 2 + review.reference().bodyRows);
	return {
		review,
		paint,
		body: () => bodyRows(paint()).map(row => Bun.stripANSI(row)),
		footer: () => Bun.stripANSI(paint().at(-2)!),
		marks: () => bodyRows(paint()).flatMap(inverseRuns),
		press: (id, text) => {
			const handled = review.key(id, text, text ?? "");
			paint();
			return handled;
		},
		close: async () => (finish(), void (await opened)),
	};
}

function type(overlay: Overlay, keys: string): void {
	for (const key of keys) overlay.press(key, key);
}

async function verifyText(): Promise<void> {
	const needleLine = `${"x".repeat(50)}needle${"y".repeat(10)}`;
	const lines = ["alpha one", "Beta two", "gamma three", "beta four", "delta five", needleLine, "omega"];
	const overlay = await mount(60, ctx =>
		showTextReviewOverlay(ctx, { id: "file", kind: "file", label: "notes.txt", text: lines.join("\n"), provenance: { kind: "file", path: "/tmp/notes.txt" } }),
	);
	const { review } = overlay;
	try {
		assert.match(overlay.footer(), /↑\/↓ line/, "the key hints show before a search");

		type(overlay, "/");
		assert.match(overlay.footer(), /^│ \/ +│$/, "`/` opens the prompt in place of the key hints");
		type(overlay, "beta");
		assert.equal(review.sourceIndex, 1, "typing moves the cursor to the first match after it, case-insensitively");
		assert.match(overlay.footer(), /\/beta .*\[1\/2\]/, "the prompt counts matching lines");
		assert.deepEqual(overlay.marks(), ["Beta", "beta"], "every visible match is highlighted while typing");
		assert.ok(overlay.paint().some(row => row.includes(theme.style("inverse accent", "Beta"))), "the cursor line's match is drawn in the accent color");
		assert.ok(overlay.paint().some(row => row.includes(theme.style("inverse warning", "beta"))), "other matches in the warning color");
		const highlighted = overlay.body();

		overlay.press("enter");
		assert.equal(review.sourceIndex, 1);
		assert.match(overlay.footer(), /\/beta .*\[1\/2\]/, "Enter keeps the match and reports it");

		overlay.press("n", "n");
		assert.equal(review.sourceIndex, 3, "`n` goes to the next match");
		assert.match(overlay.footer(), /\[2\/2\]/);
		overlay.press("n", "n");
		assert.equal(review.sourceIndex, 1, "`n` wraps from the last match to the first");
		assert.match(overlay.footer(), /search hit BOTTOM, continuing at TOP/);
		overlay.press("N", "N");
		assert.equal(review.sourceIndex, 3, "`N` searches backward, wrapping too");
		assert.match(overlay.footer(), /search hit TOP, continuing at BOTTOM/);

		overlay.press("j", "j");
		assert.equal(review.sourceIndex, 4, "other keys stay omp's");
		assert.match(overlay.footer(), /↑\/↓ line/, "and bring the key hints back");
		assert.deepEqual(overlay.marks(), ["Beta", "beta"], "highlights stay after the search, like `hlsearch`");

		overlay.press("ctrl+l");
		assert.deepEqual(overlay.marks(), [], "Ctrl+L clears the highlights");
		overlay.press("k", "k");
		overlay.press("k", "k");
		overlay.press("k", "k");
		assert.equal(review.sourceIndex, 1);
		assert.deepEqual(
			overlay.body().map(row => row.replace("›", " ")),
			highlighted.map(row => row.replace("›", " ")),
			"highlights only restyle the matched cells",
		);

		type(overlay, "/Beta");
		overlay.press("enter");
		assert.equal(review.sourceIndex, 1, "an uppercase letter makes the search case-sensitive");
		assert.match(overlay.footer(), /\[1\/1\]/);
		assert.deepEqual(overlay.marks(), ["Beta"]);

		type(overlay, "?");
		overlay.press("enter");
		assert.equal(review.sourceIndex, 1, "an empty query repeats the last pattern");
		assert.match(overlay.footer(), /search hit TOP, continuing at BOTTOM/, "in the new direction");

		type(overlay, "/gamma");
		assert.equal(review.sourceIndex, 2);
		overlay.press("escape");
		assert.equal(review.sourceIndex, 1, "Escape puts the cursor back where the search started");
		assert.equal(review.finished, false, "and leaves the overlay open");
		assert.match(overlay.footer(), /↑\/↓ line/);
		overlay.press("n", "n");
		assert.equal(review.sourceIndex, 1, "a cancelled search keeps the previous pattern for `n`");

		type(overlay, "/ga");
		overlay.press("backspace");
		overlay.press("backspace");
		assert.match(overlay.footer(), /^│ \/ +│$/, "Backspace deletes from the query");
		overlay.press("backspace");
		assert.match(overlay.footer(), /↑\/↓ line/, "and cancels on an empty query, like Vim");

		type(overlay, "/delta");
		overlay.press("ctrl+u");
		assert.equal(review.sourceIndex, 1, "Ctrl+U clears the query and the preview");
		type(overlay, "zzz");
		assert.match(overlay.footer(), /\/zzz .*no match/);
		overlay.press("enter");
		assert.equal(review.sourceIndex, 1, "a missing pattern leaves the cursor");
		assert.match(overlay.footer(), /Pattern not found: zzz/);

		type(overlay, "/needle");
		overlay.press("enter");
		assert.equal(review.sourceIndex, 5);
		assert.equal(overlay.marks().join(""), "needle", "a match the line wraps through is highlighted on both rows");
		assert.equal(overlay.marks().length, 2);

		type(overlay, "/x.*");
		overlay.press("enter");
		assert.match(overlay.footer(), /Pattern not found: x\.\*/, "queries are literal text, not patterns");

		overlay.press("tab");
		assert.equal(review.focus, "actions");
		overlay.press("/", "/");
		assert.doesNotMatch(overlay.footer(), /^│ \//, "`/` only searches while the lines have focus");
		overlay.press("shift+tab");

		overlay.press("a", "a");
		assert.equal(review.annotating, true);
		assert.equal(review.key("/", "/", "/"), false, "`/` types into an open note");
		overlay.press("escape");
	} finally {
		await overlay.close();
	}

	// Tern draws the review natively (no terminal painter); it keeps omp's keys.
	let unpainted: AnnotationReviewModel | undefined;
	await showTextReviewOverlay(
		overlayContext(60, (node, done) => {
			unpainted = findReview(node);
			assert.ok(unpainted);
			unpainted.key("/", "/", "/");
			unpainted.key("g", "g", "g");
			unpainted.key("G", "G", "G");
			assert.equal(unpainted.sourceIndex, lines.length - 1, "models the terminal never painted keep omp's keys");
			done(undefined);
		}),
		{ id: "native", kind: "file", label: "notes.txt", text: lines.join("\n") },
	);
}

async function verifyMarkdown(): Promise<void> {
	assert.ok(AnnotateRender.install());
	const overlay = await mount(60, ctx =>
		showTextReviewOverlay(ctx, { id: "reply", kind: "message", label: "Reply", text: "# Title\n\nSome **bold** text." }),
	);
	try {
		type(overlay, "/bold**");
		overlay.press("enter");
		assert.match(overlay.footer(), /Pattern not found/, "rendered Markdown is searched as shown, without its syntax");
		type(overlay, "/bold t");
		overlay.press("enter");
		assert.equal(overlay.review.sourceIndex, 2);
		assert.deepEqual(overlay.marks(), ["bold t"]);
	} finally {
		await overlay.close();
	}
}

async function verifyDiff(): Promise<void> {
	const rawDiff = [
		"diff --git a/app.ts b/app.ts",
		"--- a/app.ts",
		"+++ b/app.ts",
		"@@ -1,3 +1,3 @@",
		"-const count = 1;",
		"+const count = 2;",
		" const name = \"x\";",
		" const total = 11;",
		"",
	].join("\n");
	const target = { kind: "uncommitted", mode: "Uncommitted changes", rawDiff, snapshot: parseReviewDiffSnapshot(rawDiff), emptyMessage: "" } as const;
	// SAFETY: `target` has every field showCodeReviewOverlay reads from an uncommitted ResolvedReviewTarget.
	const overlay = await mount(120, ctx => showCodeReviewOverlay(ctx, target as never));
	try {
		overlay.press("tab");
		assert.equal(overlay.review.focus, "diff");
		type(overlay, "/1");
		overlay.press("enter");
		assert.equal(overlay.review.sourceIndex, 3, "the search starts after the cursor, skipping the line it is on");
		assert.deepEqual(overlay.marks(), ["1", "1", "1"], "line numbers and markers are not searched");
		const before = overlay.body();
		overlay.press("ctrl+l");
		assert.deepEqual(overlay.body(), before, "diff highlights sit on the content beside the file rail");
		overlay.press("n", "n");
		assert.equal(overlay.review.sourceIndex, 0, "`n` wraps within the file");
	} finally {
		await overlay.close();
	}
}

/** The view's scroll offset and the cursor's line after `id`, once painted. */
function scrolled(overlay: Overlay, id: string): [number, number] {
	overlay.press(id);
	return [overlay.review.offset, overlay.review.sourceIndex];
}

async function verifyScroll(): Promise<void> {
	// 100 one-row lines in a 20-row view: Ctrl+D/U move 10 rows, Ctrl+F/B 18.
	const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
	const overlay = await mount(60, ctx => showTextReviewOverlay(ctx, { id: "reply", kind: "message", label: "Reply", text }));
	try {
		assert.equal(overlay.review.reference().bodyRows, 20);
		assert.deepEqual(scrolled(overlay, "ctrl+d"), [10, 10], "Ctrl+D scrolls half a view and moves the cursor as far");
		assert.deepEqual(scrolled(overlay, "ctrl+d"), [20, 20]);
		assert.deepEqual(scrolled(overlay, "ctrl+u"), [10, 10], "Ctrl+U scrolls back up");
		assert.deepEqual(scrolled(overlay, "ctrl+f"), [28, 28], "Ctrl+F pages down a view less two rows, the cursor onto the top line");
		assert.deepEqual(scrolled(overlay, "ctrl+b"), [10, 28], "Ctrl+B pages up, leaving a cursor that is still in view");
		assert.deepEqual(scrolled(overlay, "ctrl+y"), [9, 28], "Ctrl+Y scrolls one row, the cursor staying put");
		assert.deepEqual(scrolled(overlay, "ctrl+e"), [9, 28], "Ctrl+E stays omp's external editor key");

		overlay.press("G", "G");
		assert.deepEqual(scrolled(overlay, "ctrl+f"), [80, 99], "Ctrl+F at the end moves the cursor to the last line");
		for (let i = 0; i < 14; i++) overlay.press("k", "k");
		assert.deepEqual(scrolled(overlay, "ctrl+d"), [80, 95], "Ctrl+D still moves the cursor when the view cannot scroll");
		assert.deepEqual(scrolled(overlay, "ctrl+d"), [80, 99], "but not past the last line");
		overlay.press("g", "g");
		overlay.press("j", "j");
		assert.deepEqual(scrolled(overlay, "ctrl+b"), [0, 0], "Ctrl+B at the top moves the cursor to the first line");

		// "line 2" matches line 2, then lines 20-29, which stay in view after the scroll.
		type(overlay, "/line 2");
		overlay.press("enter");
		assert.deepEqual(scrolled(overlay, "ctrl+d"), [10, 11]);
		assert.match(overlay.footer(), /↑\/↓ line/, "scrolling clears the search message");
		assert.ok(overlay.marks().includes("line 2"), "and keeps the highlights");
	} finally {
		await overlay.close();
	}

	// A first line wrapping onto six rows: motions count rows, not lines.
	const wrapped = ["x".repeat(300), ...Array.from({ length: 99 }, (_, i) => `line ${i + 2}`)].join("\n");
	const rows = await mount(
		60,
		ctx => showTextReviewOverlay(ctx, { id: "wrapped", kind: "message", label: "Reply", text: wrapped }),
		{ "app.editor.external": ["ctrl+o"] },
	);
	try {
		assert.equal(rows.review.reference().rowBySource[1], 6);
		assert.deepEqual(scrolled(rows, "ctrl+d"), [10, 5], "Ctrl+D lands on the line ten rows down");
		assert.deepEqual(scrolled(rows, "ctrl+e"), [11, 6], "Ctrl+E scrolls when the external editor is bound elsewhere, pushing the cursor down");
		assert.deepEqual(scrolled(rows, "ctrl+y"), [10, 6]);
	} finally {
		await rows.close();
	}
}

export default async function verifyAnnotateSearch(): Promise<void> {
	ReviewSearch.install();
	ReviewSearch.install();
	await verifyText();
	await verifyMarkdown();
	await verifyDiff();
	await verifyScroll();
	console.log("Annotate search verification passed: prompt, incremental moves, n/N and wrapping, smartcase, repeat, cancel, Backspace/Ctrl+U, not found, wrapped rows, Ctrl+L, focus and note guards, Tern, Markdown, diffs, Ctrl+D/U/F/B/E/Y scrolling.");
}
