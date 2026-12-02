// Loads the overlay's modules, which register the `omp.annotationReview` painter.
import "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/fullscreen";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineRolePainter, painterFor } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { Delta } from "./delta";
import { type Line, Markdown } from "./markdown";

// Shapes of omp's AnnotationReviewModel (ui/overlays/panels/annotation-review-model.ts,
// v19.3), limited to what this adapter reads.
type SourceRow = { kind: "context" | "added" | "removed"; content: string; oldLine?: number; newLine?: number };
type DiffRow = SourceRow | { kind: "hunk" | "no-newline" };
type DiffFile = { path: string; oldPath?: string; newPath?: string; rawDiff: string; rows: DiffRow[]; isBinary: boolean };
type TextSource = { kind: string; language?: string; provenance?: { kind: string; path?: string } };
type Syntax = readonly (Line | undefined)[] | undefined;
type Review = {
	textSource?: TextSource;
	textLines: string[];
	currentFile(): DiffFile | undefined;
	terminal: { size(): { columns: number }; theme(): { symbols: { preset: string } } };
	sourceSyntax(): Syntax;
};
type Node = { kind: string; props(): { role?: string; term?: { review?: Review } } };
type Painter = ((node: Node, cx: unknown) => unknown) & { [hostPainter]?: Painter };

const ROLE = "omp.annotationReview";
// Shared across reloads of this extension: each install wraps omp's own painter and method.
const hostPainter = Symbol.for("omp.annotate-render.painter");
const hostSyntax = Symbol.for("omp.annotate-render.sourceSyntax");

/** Models drawn by the terminal painter; Tern's native view keeps omp's own spans. */
const terminalReviews = new WeakSet<Review>();
/** This module's `sourceSyntax` replacements; a reloaded copy replaces an older copy's. */
const replacements = new WeakSet<() => Syntax>();
/** Rendered rows per frozen source (text lines array or diff file) and layout. */
const cache = new WeakMap<object, Map<string, Syntax>>();
const roots = new Map<string, string>();

function cached(source: object, key: string, build: () => Syntax): Syntax {
	let entries = cache.get(source);
	if (!entries) cache.set(source, (entries = new Map()));
	if (!entries.has(key)) entries.set(key, build());
	return entries.get(key);
}

function display(lines: readonly string[]): string[] {
	return lines.map(line => replaceTabs(sanitizeText(line)));
}

function isSourceRow(row: DiffRow): row is SourceRow {
	return row.kind === "context" || row.kind === "added" || row.kind === "removed";
}

/** Width of the text column, mirroring annotation-review-frame.ts (box, rail, gutter and diff prefix). */
function textWidth(review: Review, columns: number): number {
	const railShown = !review.textSource && columns >= 64 && columns - Math.max(18, Math.min(32, Math.round(columns * 0.28))) - 7 >= 40;
	const rail = railShown ? Math.max(18, Math.min(32, Math.round(columns * 0.28))) : 0;
	const inner = railShown ? Math.max(0, columns - rail - 7) : Math.max(1, columns - 4);
	return Math.max(1, Math.max(1, inner - 1) - 2 - (review.textSource ? 0 : 6));
}

function isMarkdownText(source: TextSource): boolean {
	if (source.kind === "message" || source.kind === "quote" || source.kind === "prompt") return true;
	if (source.kind === "file") return Markdown.isPath(source.provenance?.path);
	return source.language === "markdown" || source.language === "md";
}

function repositoryRoot(cwd: string): string {
	let root = roots.get(cwd);
	if (root === undefined) {
		const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
		root = result.status === 0 ? result.stdout.trim() : cwd;
		roots.set(cwd, root);
	}
	return root;
}

/** The file's new side read from the checkout, only when every new-side row still matches it. */
function checkoutLines(file: DiffFile, root: string): string[] | undefined {
	const path = file.newPath ?? file.path;
	let lines: string[];
	try {
		lines = readFileSync(join(root, path), "utf8").split(/\r\n|\n|\r/);
	} catch {
		return undefined;
	}
	const matches = file.rows.every(row => !isSourceRow(row) || row.kind === "removed" || lines[row.newLine! - 1] === row.content);
	return matches ? lines : undefined;
}

/**
 * Markdown per diff row. The new side is rendered from the whole checkout file when it
 * matches the diff (fences and tables that open above a hunk), otherwise per hunk;
 * the old side is always rendered per hunk.
 */
function markdownDiff(file: DiffFile, width: number, nerd: boolean, root: string): Syntax {
	const layout = { width, nerd };
	const checkout = checkoutLines(file, root);
	const whole = checkout && Markdown.render(display(checkout), layout);
	const rows: (Line | undefined)[] = [];
	let hunk: SourceRow[] = [];
	const flush = () => {
		const old = Markdown.render(display(hunk.filter(row => row.kind !== "added").map(row => row.content)), layout);
		const next = whole ? [] : Markdown.render(display(hunk.filter(row => row.kind !== "removed").map(row => row.content)), layout);
		let oldIndex = 0;
		let newIndex = 0;
		for (const row of hunk) {
			const before = row.kind !== "added" ? old[oldIndex++] : undefined;
			if (row.kind === "removed") rows.push(before);
			else rows.push(whole ? whole[row.newLine! - 1] : next[newIndex++]);
		}
		hunk = [];
	};
	for (const row of file.rows) {
		if (row.kind === "hunk") flush();
		else if (isSourceRow(row)) hunk.push(row);
	}
	flush();
	return rows;
}

function syntax(review: Review, host: () => Syntax): Syntax {
	if (!terminalReviews.has(review)) return host();
	const columns = review.terminal.size().columns;
	const width = textWidth(review, columns);
	const nerd = review.terminal.theme().symbols.preset === "nerd";
	const source = review.textSource;
	if (source) {
		if (!isMarkdownText(source)) return host();
		return cached(review.textLines, `md\0${width}\0${nerd}`, () => Markdown.render(display(review.textLines), { width, nerd }));
	}
	const file = review.currentFile();
	if (!file || file.isBinary) return host();
	const root = repositoryRoot(Review.cwd);
	if (Markdown.isPath(file.newPath ?? file.path)) {
		return cached(file, `md\0${width}\0${nerd}\0${root}`, () => markdownDiff(file, width, nerd, root));
	}
	return cached(file, `delta\0${root}`, () => Delta.rows(file, root)) ?? host();
}

/** Wrap omp's annotation review painter; false when it is not registered. */
function install(): boolean {
	const probe = (role?: string) => ({ kind: "col", props: () => ({ role }) });
	const current = painterFor(probe(ROLE) as never) as Painter | undefined;
	if (!current || current === painterFor(probe() as never)) return false;
	const host = current[hostPainter] ?? current;
	const painter: Painter = (node, cx) => {
		const review = node.props().term?.review;
		if (review) {
			terminalReviews.add(review);
			patch(review);
		}
		return host(node, cx);
	};
	painter[hostPainter] = host;
	defineRolePainter("col", ROLE, painter as never);
	return true;
}

/** Route the model's `sourceSyntax` through {@link syntax}, wrapping omp's method (not a previous install's). */
function patch(review: Review): void {
	const proto: Review & { [hostSyntax]?: () => Syntax } = Object.getPrototypeOf(review);
	if (replacements.has(proto.sourceSyntax)) return;
	const original = (proto[hostSyntax] ??= proto.sourceSyntax);
	const replacement = function (this: Review): Syntax {
		return syntax(this, () => original.call(this));
	};
	replacements.add(replacement);
	proto.sourceSyntax = replacement;
}

export const Review = {
	/** Session cwd: diff paths are resolved against its repository root, where Delta also runs. */
	cwd: process.cwd(),
	install,
};
