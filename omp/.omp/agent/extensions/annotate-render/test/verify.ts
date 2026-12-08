// Run with the installed host, not a second copy of its TUI/native modules. Discovery
// is off so this file and the auto-loaded extension share one module instance:
// omp --no-extensions --trusted-extension "$HOME/.omp/agent/extensions/annotate-render/test/verify.ts" \
//   --no-session --no-skills --no-rules --no-context-files --no-lsp --no-title --mode rpc </dev/null
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	showCodeReviewOverlay,
	showTextReviewOverlay,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/fullscreen";
import { parseReviewDiffSnapshot } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/diff";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import annotateRender from "../index";
import { Delta } from "../delta";
import { type Line, Markdown } from "../markdown";
import { Review } from "../review";

type Syntax = readonly (Line | undefined)[] | undefined;
type ReviewModel = {
	textLines: string[];
	fileIndex: number;
	files: { path: string; rows: { kind: string; content?: string }[] }[];
	sourceSyntax(): Syntax;
	/** Marks the model changed so the painters draw it again. */
	touch(): void;
	reference(): { rowBySource: readonly number[] };
};
type UiNode = { props(): { term?: { review?: ReviewModel } }; children(): readonly UiNode[] };
type Overlay = { rows(): string[]; review: ReviewModel; close(): Promise<void> };

const COLUMNS = 120;
const ROWS = 60;
const text = (line: Line | undefined) => (line ?? []).map(span => span.t).join("");
const styleOf = (line: Line | undefined, fragment: string) => line?.find(span => span.t.includes(fragment))?.s ?? "";
const hostSyntax = (review: ReviewModel): Syntax =>
	(Object.getPrototypeOf(review)[Symbol.for("omp.annotate-render.sourceSyntax")] as () => Syntax).call(review);

function findReview(node: UiNode): ReviewModel | undefined {
	return node.props().term?.review ?? node.children().map(findReview).find(Boolean);
}

/** A stand-in command context whose `ui.custom` hands the mounted overlay node to `onMount`. */
function overlayContext(onMount: (node: UiNode, done: (value: undefined) => void) => void): never {
	const ui = { size: () => ({ columns: COLUMNS, rows: ROWS }), requestRender() {}, suspend: async (run: () => unknown) => run() };
	const ctx = {
		cwd: Review.cwd,
		sessionManager: { getArtifactsDir: () => undefined, getSessionId: () => "verify", ensureOnDisk: async () => {} },
		ui: {
			notify() {},
			custom: (factory: (...args: unknown[]) => UiNode) => {
				const { promise, resolve } = Promise.withResolvers<undefined>();
				onMount(factory(ui, currentTheme(), { keysFor: () => [] }, resolve), resolve);
				return promise;
			},
		},
	};
	return ctx as never;
}

/** Mount omp's own overlay and paint it with the terminal painters. */
async function mount(open: (ctx: never) => Promise<unknown>): Promise<Overlay> {
	const ready = Promise.withResolvers<{ node: UiNode; finish(): void }>();
	const opened = open(overlayContext((node, done) => ready.resolve({ node, finish: () => done(undefined) })));
	const { node, finish } = await ready.promise;
	const env = staticEnvironment(currentTheme());
	const rows = () => paintNode(env, node, COLUMNS).rows.map(row => Bun.stripANSI(row));
	rows();
	const review = findReview(node);
	assert.ok(review, "the overlay mounts an annotation review model");
	return { rows, review, close: async () => (finish(), void (await opened)) };
}

function git(cwd: string, ...args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

function verifyMarkdown(): void {
	const render = (source: string, width = 20) => Markdown.render(source.split("\n"), { width, nerd: false });
	const rendered = (source: string, width?: number) => render(source, width).map(text);
	const cases: { name: string; source: string; rows: string[] }[] = [
		{ name: "ATX heading markers are hidden", source: "## Install ##", rows: ["◇ Install"] },
		{ name: "setext underline becomes a rule", source: "Title\n=====", rows: ["◆ Title", "═══════"] },
		{
			name: "emphasis, links and code spans keep their rows",
			source: "Some **bold\ntext** and [a\nlink](http://x) `co\nde`",
			rows: ["Some bold", "text and a", "link co", "de"],
		},
		{ name: "hard breaks keep their rows", source: "one  \ntwo\\\nthree", rows: ["one", "two", "three"] },
		{ name: "bullets by depth, tasks as boxes", source: "- a\n  - b\n- [ ] todo\n- [x] done", rows: ["• a", "  ◦ b", "☐ todo", "☑ done"] },
		{ name: "ordered lists keep their numbers", source: "1. one\n2. [x] two", rows: ["1. one", "2. ☑ two"] },
		{ name: "quotes, lazy lines included", source: "> quoted\nlazy\n>\n> more", rows: ["▎ quoted", "▎ lazy", "▎ ", "▎ more"] },
		{ name: "GitHub alerts", source: "> [!WARNING]\n> careful", rows: ["▎ ⚠ Warning", "▎ careful"] },
		{
			name: "tables are aligned by column",
			source: "| a | right | mid |\n|---|--:|:-:|\n| `x` | 1 | ab |\n| long | 22 | c |",
			rows: ["│ a    │ right │ mid │", "├──────┼───────┼─────┤", "│ x    │     1 │ ab  │", "│ long │    22 │  c  │"],
		},
		{ name: "fences become rules", source: "```ts\nconst x = 1;\n```", rows: ["── ts ──────────────", "const x = 1;", "────────────────────"] },
		{ name: "an unclosed fence runs to the end", source: "```\nopen", rows: ["────────────────────", "open"] },
		{ name: "thematic breaks span the width", source: "a\n\n---", rows: ["a", "", "────────────────────"] },
		{ name: "HTML and definitions stay as source", source: "<div>x</div>\n\n[r]: http://y", rows: ["<div>x</div>", "", "[r]: http://y"] },
	];
	for (const { name, source, rows } of cases) assert.deepEqual(rendered(source), rows, name);

	assert.match(styleOf(render("Some **bold**")[0], "bold"), /\bstrong\b/, "bold text is styled strong");
	assert.match(styleOf(render("[link](http://x)")[0], "link"), /\bmdLink\b/, "links are styled as links");
	assert.match(styleOf(render("# `code` title")[0], "code"), /mdHeading.*\bmdCode\b/, "code keeps its color inside headings");
	assert.equal(styleOf(render("```ts\nconst x = 1;\n```")[1], "const"), "syntaxKeyword", "fenced code is highlighted by its language");
	assert.equal(text(Markdown.render(["# A"], { width: 20, nerd: true })[0]), "\u{f0ca1} A", "Nerd Font presets get numbered heading icons");

	const document = [
		"# Doc", "", "Para with *em*,", "two lines.", "", "- item", "", "  continued", "  ```sh", "  echo hi", "  ```",
		"", "> quote", "> - nested", "", "| a |", "|---|", "| 1 |", "", "<!-- c -->", "Setext", "---", "", "\tindented code", "trailing",
	];
	assert.equal(Markdown.render(document, { width: 30, nerd: false }).length, document.length, "every source line keeps exactly one row");
}

async function verifyTextSources(): Promise<void> {
	const reply = "# Title\n\nSome **bold** and [link](http://x).\n\n- [x] done";
	const overlay = await mount(ctx => showTextReviewOverlay(ctx, { id: "reply", kind: "message", label: "Reply", text: reply }));
	try {
		const body = overlay.rows().join("\n");
		assert.match(body, /Title/);
		assert.match(body, /Some bold and link\./, "replies are drawn as rendered Markdown");
		assert.doesNotMatch(body, /\*\*|\]\(http|# Title|\[x\]/, "Markdown syntax is hidden");
		assert.deepEqual(overlay.review.textLines, reply.split("\n"), "notes still anchor to the original source lines");
		assert.equal(overlay.review.reference().rowBySource.length, reply.split("\n").length, "every source line keeps a row");
	} finally {
		await overlay.close();
	}

	const code = await mount(ctx =>
		showTextReviewOverlay(ctx, { id: "file", kind: "file", label: "a.ts", text: "const **x** = 1;", provenance: { kind: "file", path: "/tmp/a.ts" } }),
	);
	try {
		assert.deepEqual(code.review.sourceSyntax(), hostSyntax(code.review), "non-Markdown files keep omp's highlighting");
		assert.match(code.rows().join("\n"), /const \*\*x\*\* = 1;/);
	} finally {
		await code.close();
	}

	// Tern draws the review natively (no terminal painter), so its spans stay omp's.
	let unpainted: ReviewModel | undefined;
	await showTextReviewOverlay(
		overlayContext((node, done) => {
			unpainted = findReview(node);
			done(undefined);
		}),
		{ id: "native", kind: "message", label: "Reply", text: reply },
	);
	assert.deepEqual(unpainted!.sourceSyntax(), hostSyntax(unpainted!), "models the terminal never painted keep omp's spans");
}

async function verifyDiffs(): Promise<void> {
	const repo = mkdtempSync(join(tmpdir(), "omp-annotate-render-"));
	const previousCwd = Review.cwd;
	const previousPath = process.env.PATH;
	try {
		git(repo, "init", "--quiet");
		// Layout settings the overlay must override, and colors it must keep.
		for (const [key, value] of [
			["delta.line-numbers", "true"],
			["delta.side-by-side", "true"],
			["delta.true-color", "always"],
			["delta.plus-style", 'syntax "#123456"'],
			["delta.minus-emph-style", 'normal "#654321"'],
		]) git(repo, "config", key!, value!);
		const fenced = ["# Notes", "", "```ts", ...Array.from({ length: 8 }, (_, i) => `const v${i} = ${i};`), "```", "", "Tail"];
		writeFileSync(join(repo, "README.md"), `${fenced.join("\n")}\n`);
		writeFileSync(join(repo, "app.ts"), "const count = 1;\nconst name = \"x\";\n");
		git(repo, "add", ".");
		git(repo, "-c", "user.name=v", "-c", "user.email=v@v", "commit", "--quiet", "-m", "base");
		fenced[9] = "const v6 = 60;";
		fenced[13] = "**Tail**";
		writeFileSync(join(repo, "README.md"), `${fenced.join("\n")}\n`);
		writeFileSync(join(repo, "app.ts"), "const count = 2;\nconst name = \"x\";\n");
		type SessionHandler = (event: Record<string, never>, ctx: { cwd: string; agent: { kind: string } }) => void;
		const handlers = new Map<string, SessionHandler>();
		annotateRender({
			setLabel() {},
			on: (event: string, handler: SessionHandler) => handlers.set(event, handler),
		} as never);
		const main = { cwd: repo, agent: { kind: "main" } };
		const child = { cwd: join(repo, "other-worktree"), agent: { kind: "sub" } };
		handlers.get("session_start")!({}, main);
		handlers.get("session_start")!({}, child);
		assert.equal(Review.cwd, repo, "starting a subagent leaves annotation rendering in the main checkout");
		handlers.get("session_switch")!({}, child);

		const rawDiff = git(repo, "diff");
		const target = { kind: "uncommitted", mode: "Uncommitted changes", rawDiff, snapshot: parseReviewDiffSnapshot(rawDiff), emptyMessage: "" };
		const overlay = await mount(ctx => showCodeReviewOverlay(ctx, target as never));
		try {
			const { review } = overlay;
			const select = (path: string) => {
				review.fileIndex = review.files.findIndex(file => file.path === path);
				review.touch();
				assert.ok(review.fileIndex >= 0, path);
				return overlay.rows().join("\n");
			};

			const appRows = review.files.find(file => file.path === "app.ts")!.rows.filter(row => row.kind !== "hunk" && row.kind !== "no-newline");
			const appBody = select("app.ts");
			const app = review.sourceSyntax()!;
			assert.equal(app.length, appRows.length);
			app.forEach((line, index) => assert.equal(Bun.stripANSI(text(line)), appRows[index]!.content, "Delta rows line up with diff rows, markers dropped"));
			const added = text(app[appRows.findIndex(row => row.kind === "added")]);
			const removed = text(app[appRows.findIndex(row => row.kind === "removed")]);
			assert.match(added, /\x1b\[[0-9;]*38;[25];/, "added rows keep Delta's syntax colors");
			assert.doesNotMatch(added, /48;2;18;52;86/, "Delta's line background yields to the overlay tint and cursor band");
			assert.match(removed, /48;2;101;67;33/, "word-level emphasis from the repository's Delta config stays");
			assert.doesNotMatch(appBody, /⋮|│ *1 *│/, "Delta's line numbers are forced off");
			assert.match(appBody, /const count = 2;/);

			const readme = review.files.find(file => file.path === "README.md")!.rows.filter(row => row.kind !== "hunk" && row.kind !== "no-newline");
			const readmeBody = select("README.md");
			const markdown = review.sourceSyntax()!;
			assert.equal(markdown.length, readme.length);
			const changedCode = markdown[readme.findIndex(row => row.kind === "added" && row.content === "const v6 = 60;")];
			assert.equal(styleOf(changedCode, "const"), "syntaxKeyword", "a fence opened above the hunk still highlights the hunk's code");
			assert.match(readmeBody, /\+ *14 +Tail/, "Markdown rows render in diffs");
			assert.doesNotMatch(readmeBody, /\*\*Tail\*\*/);
			const oldTail = markdown[readme.findIndex(row => row.kind === "removed" && row.content === "Tail")];
			assert.equal(text(oldTail), "Tail", "removed rows render the old side");

			// A checkout that no longer matches the frozen diff is ignored: hunks render on their own.
			writeFileSync(join(repo, "README.md"), "changed since the diff\n");
			const stale = parseReviewDiffSnapshot(rawDiff).files.find(file => file.path === "README.md")!;
			review.files[review.fileIndex] = stale as never;
			const hunkOnly = review.sourceSyntax()!;
			assert.equal(hunkOnly.length, readme.length, "hunk-local rendering keeps one row per diff row");
			assert.equal(text(hunkOnly[readme.findIndex(row => row.content === "const v6 = 60;")]), "const v6 = 60;");
			assert.ok(!hunkOnly.some(line => text(line).includes("changed since the diff")), "rows never come from the changed checkout");

			// Without Delta the overlay keeps omp's own highlighting.
			process.env.PATH = join(repo, "no-bin");
			review.files[review.files.findIndex(file => file.path === "app.ts")] = parseReviewDiffSnapshot(rawDiff).files.find(file => file.path === "app.ts") as never;
			select("app.ts");
			assert.deepEqual(review.sourceSyntax(), hostSyntax(review), "a failing delta falls back to omp's spans");
			assert.equal(Delta.rows({ rawDiff, rows: [] }, repo), undefined);
			process.env.PATH = previousPath;

			// Reinstalling (an extension reload) wraps omp's painter and method, not the previous wrappers.
			const before = overlay.rows();
			assert.ok(Review.install());
			assert.deepEqual(overlay.rows(), before);
			handlers.get("session_switch")!({}, { ...main, cwd: child.cwd });
			assert.equal(Review.cwd, child.cwd, "switching the main session updates the annotation checkout");
		} finally {
			await overlay.close();
		}
	} finally {
		process.env.PATH = previousPath;
		Review.cwd = previousCwd;
		rmSync(repo, { recursive: true, force: true });
	}
}

export default async function verifyAnnotateRender(): Promise<void> {
	assert.ok(Review.install(), "omp registers the omp.annotationReview painter");
	verifyMarkdown();
	await verifyTextSources();
	await verifyDiffs();
	console.log("Annotate rendering verification passed: Markdown rows, text sources, Tern fallback, Delta rows and config, Markdown diffs, stale checkouts, missing Delta, reinstall.");
}
