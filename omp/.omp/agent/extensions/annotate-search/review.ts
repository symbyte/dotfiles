// Loads the overlay's modules, which register the `omp.annotationReview` painter.
import "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/fullscreen";
import type { ReviewSourceRow } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/annotation-types";
// Type-only: omp's package exports do not reach `ui/`, so the model's prototype is taken from the first one painted.
import type { AnnotationFrame } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/annotation-review-frame";
import type { AnnotationReviewModel } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/annotation-review-model";
import { type Block, defineRolePainter, type PaintContext, painterFor } from "@oh-my-pi/pi-tui/term/paint";
import { padTo, replaceTabs, sliceColumns, truncate, truncateStart, visibleWidth, wrapChars } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { type Motion, Scroll } from "./scroll";
import { type Direction, Search } from "./search";

type Review = AnnotationReviewModel;

const MOTIONS = new Map<string, Motion>([
	["ctrl+d", "halfDown"],
	["ctrl+u", "halfUp"],
	["ctrl+f", "pageDown"],
	["ctrl+b", "pageUp"],
	["ctrl+e", "lineDown"],
	["ctrl+y", "lineUp"],
]);

/** What the footer reports after a search ran, until the next key. */
type Notice =
	| { readonly kind: "match"; readonly search: Search; readonly wrapped: boolean }
	| { readonly kind: "error"; readonly text: string };

type Session =
	| { readonly kind: "idle"; readonly last?: Search; readonly highlight: boolean; readonly notice?: Notice }
	/** Typing a query: the cursor previews the match from `origin`, where Escape puts it back. */
	| {
			readonly kind: "typing";
			readonly draft: Search;
			readonly origin: number;
			readonly last?: Search;
			readonly highlight: boolean;
	  };

type Hooks = {
	key(review: Review, id: string, text: string | undefined): boolean | undefined;
	frame(review: Review, frame: AnnotationFrame, width: number, theme: Theme): AnnotationFrame;
};
type Node = { kind: string; props(): { role?: string; term?: { review?: Review } } };
type Painter = ((node: Node, cx: PaintContext) => Block) & { [PAINTER]?: Painter };

// The prototype is patched once per process; reloads of this extension swap the hooks it calls.
const HOOKS = Symbol.for("omp.annotate-search.hooks");
const PATCHED = Symbol.for("omp.annotate-search.patched");
/** omp's painter (or whichever another extension installed before this one) under this extension's wrapper. */
const PAINTER = Symbol.for("omp.annotate-search.painter");
const ROLE = "omp.annotationReview";

// Layout of omp's terminal face (annotation-review-frame.ts, v19.4): the body starts
// under the top border and the header row, its lines behind a two-cell cursor gutter.
const BODY_TOP = 2;
const GUTTER = 2;
const IDLE: Session = { kind: "idle", highlight: false };

const sessions = new WeakMap<Review, Session>();
/** Models the terminal painter draws; Tern's native view keeps omp's own keys. */
const painted = new WeakSet<Review>();
/** Each source line as the overlay shows it, keyed by the spans (or the lines or diff file when unhighlighted). */
const displayed = new WeakMap<object, readonly string[]>();

/** Search the text the overlay shows: rendered Markdown and Delta rows, not their source. */
function shownLines(review: Review): readonly string[] {
	const syntax = review.sourceSyntax();
	const key = syntax ?? (review.textSource ? review.textLines : review.currentFile());
	if (!key) return [];
	let lines = displayed.get(key);
	if (!lines) {
		const sources = review.textSource ? review.textLines : review.currentSourceRows().map(row => row.content);
		lines = sources.map((source, index) => {
			const spans = syntax?.[index];
			return replaceTabs(spans === undefined ? sanitizeText(source) : Bun.stripANSI(spans.map(span => span.t).join("")));
		});
		displayed.set(key, lines);
	}
	return lines;
}

function moveTo(review: Review, sourceIndex: number): void {
	review.sourceIndex = sourceIndex;
	review.viewportDriven = false;
}

function settle(review: Review, search: Search, from: number, last: Search | undefined): void {
	const hit = Search.find(search, shownLines(review), from);
	if (hit) moveTo(review, hit.index);
	sessions.set(review, {
		kind: "idle",
		last,
		highlight: true,
		notice: hit ? { kind: "match", search, wrapped: hit.wrapped } : { kind: "error", text: `Pattern not found: ${search.query}` },
	});
}

function typingKey(review: Review, session: Extract<Session, { kind: "typing" }>, id: string, text: string | undefined): void {
	const { draft, origin, last, highlight } = session;
	const cancel = () => {
		moveTo(review, origin);
		sessions.set(review, { kind: "idle", last, highlight });
	};
	if (id === "escape" || id === review.cancelKey) return cancel();
	if (id === "enter") {
		// Like Vim, an empty query repeats the last pattern in the new direction.
		const search = draft.query === "" && last ? { ...draft, query: last.query } : draft;
		if (search.query === "") return cancel();
		return settle(review, search, origin, search);
	}
	let query = draft.query;
	if (id === "backspace") {
		if (query === "") return cancel();
		query = Array.from(query).slice(0, -1).join("");
	} else if (id === "ctrl+u") query = "";
	else if (id === "ctrl+w") query = query.replace(/\S*\s*$/, "");
	else if (text && !/[\u0000-\u001f\u007f-\u009f]/.test(text)) query += text;
	else return;
	const next = { ...draft, query };
	sessions.set(review, { ...session, draft: next });
	const hit = query === "" ? undefined : Search.find(next, shownLines(review), origin);
	moveTo(review, hit?.index ?? origin);
}

/** A key the search or scrolling takes, or undefined to hand it to omp's review. */
function onKey(review: Review, id: string, text: string | undefined): boolean | undefined {
	if (!painted.has(review) || review.finished) return undefined;
	const session = sessions.get(review) ?? IDLE;
	if (session.kind === "typing") typingKey(review, session, id, text);
	else {
		if (review.annotating || review.chooser || review.focus !== "diff") return undefined;
		const { last, highlight } = session;
		const motion = MOTIONS.get(id);
		if (text === "/" || text === "?") {
			const draft: Search = { query: "", direction: text === "/" ? "forward" : "backward" };
			sessions.set(review, { kind: "typing", draft, origin: review.sourceIndex, last, highlight });
		} else if (text === "n" || text === "N") {
			if (!last) sessions.set(review, { ...session, notice: { kind: "error", text: "No previous search" } });
			else {
				const search = text === "n" ? last : { ...last, direction: Search.reverse(last.direction) };
				settle(review, search, review.sourceIndex, last);
			}
		} else if (id === "ctrl+l") sessions.set(review, { kind: "idle", last, highlight: false });
		// omp's own bindings win: Ctrl+E opens the external editor by default.
		else if (motion && id !== review.externalEditorKey) {
			const frame = review.reference();
			const view = { offset: frame.offset, rows: frame.bodyRows, maxOffset: frame.maxOffset, rowBySource: frame.rowBySource };
			const { offset, sourceIndex } = Scroll.move(motion, view, review.sourceIndex);
			review.offset = offset;
			moveTo(review, sourceIndex);
			sessions.set(review, { kind: "idle", last, highlight });
		} else {
			if (session.notice) sessions.set(review, { kind: "idle", last, highlight });
			return undefined;
		}
	}
	review.discardArmed = false;
	review.touch();
	return true;
}

const prefix = (direction: Direction) => (direction === "forward" ? "/" : "?");

/** Left text and right-aligned text, exactly `room` cells. */
function footerLine(left: string, right: string, room: number, cut: typeof truncate): string {
	const rightWidth = Math.min(room, visibleWidth(right));
	const leftRoom = Math.max(0, room - rightWidth - (rightWidth > 0 ? 1 : 0));
	return `${padTo(cut(left, leftRoom, "…"), room - rightWidth)}${truncate(right, rightWidth, "")}`;
}

/** The search prompt or notice in place of the key hints, or undefined to keep them. */
function footer(review: Review, session: Session, room: number, theme: Theme): string | undefined {
	const count = (query: string) => {
		const { current, total } = Search.count(query, shownLines(review), review.sourceIndex);
		if (total === 0) return theme.fg("error", "no match");
		return theme.fg("dim", `[${current === 0 ? "?" : current}/${total}]`);
	};
	if (session.kind === "typing") {
		const { query, direction } = session.draft;
		const prompt = `${theme.fg("accent", prefix(direction))}${query}${theme.style("inverse", " ")}`;
		return footerLine(prompt, query === "" ? "" : count(query), room, truncateStart);
	}
	const notice = session.notice;
	if (!notice) return undefined;
	if (notice.kind === "error") return footerLine(theme.fg("error", notice.text), "", room, truncate);
	const { search, wrapped } = notice;
	const left = wrapped
		? theme.fg("warning", search.direction === "forward" ? "search hit BOTTOM, continuing at TOP" : "search hit TOP, continuing at BOTTOM")
		: `${prefix(search.direction)}${search.query}`;
	return footerLine(left, count(search.query), room, truncate);
}

/** Cells of a diff row's sign, line number and space (`+  12 `). */
function diffLeadWidth(row: ReviewSourceRow): number {
	const number = row.kind === "removed" ? row.oldLine : (row.newLine ?? row.oldLine);
	return 2 + Math.max(4, String(number ?? "").length);
}

/** Mark the query's matches in the body rows on screen; the cursor line's in the accent color. */
function highlight(review: Review, frame: AnnotationFrame, rows: string[], query: string, width: number, theme: Theme): void {
	const lines = shownLines(review);
	const sourceRows = review.textSource ? undefined : review.currentSourceRows();
	// The file rail's width and when it shows, as annotation-review-frame.ts lays it out.
	const sidebar = Math.max(18, Math.min(32, Math.round(width * 0.28)));
	const rail = !review.textSource && width >= 64 && width - sidebar - 7 >= 40;
	const bodyLeft = rail ? sidebar + 5 : 2;
	const contentWidth = Math.max(1, (rail ? Math.max(0, width - sidebar - 7) : Math.max(1, width - 4)) - 1);
	const end = frame.offset + frame.bodyRows;
	frame.rowBySource.forEach((first, index) => {
		if (first >= end) return;
		const line = lines[index] ?? "";
		const ranges = Search.ranges(query, line);
		if (ranges.length === 0) return;
		const lead = sourceRows ? diffLeadWidth(sourceRows[index]!) : 0;
		const style = index === review.sourceIndex ? "inverse accent" : "inverse warning";
		const column = bodyLeft + GUTTER + lead;
		let start = 0;
		for (const [piece, text] of wrapChars(line, Math.max(1, contentWidth - GUTTER - lead)).entries()) {
			const row = first + piece - frame.offset;
			const stop = start + text.length;
			if (row >= 0 && row < frame.bodyRows) {
				// Every cut comes from the original row: a slice re-opens the styles before it, so slicing a spliced row would compound them.
				const screen = rows[BODY_TOP + row]!;
				let spliced = "";
				let cursor = 0;
				for (const range of ranges) {
					const from = Math.max(range.start, start);
					const to = Math.min(range.end, stop);
					if (from >= to) continue;
					const match = text.slice(from - start, to - start);
					const at = column + visibleWidth(text.slice(0, from - start));
					spliced += `${sliceColumns(screen, cursor, at)}${theme.style(style, match)}`;
					cursor = at + visibleWidth(match);
				}
				if (cursor > 0) rows[BODY_TOP + row] = `${spliced}${sliceColumns(screen, cursor, width)}`;
			}
			start = stop;
		}
	});
}

function decorate(review: Review, frame: AnnotationFrame, width: number, theme: Theme): AnnotationFrame {
	painted.add(review);
	const session = sessions.get(review);
	if (!session) return frame;
	const query = session.kind === "typing" ? session.draft.query : session.highlight ? session.last?.query : undefined;
	// The footer is the key hints' single row while no note editor or chooser is open.
	const line = review.annotating || review.chooser ? undefined : footer(review, session, width - 4, theme);
	if (!query && line === undefined) return frame;
	const rows = [...frame.rows];
	if (query) highlight(review, frame, rows, query, width, theme);
	if (line !== undefined) {
		const at = rows.length - 2;
		rows[at] = `${sliceColumns(rows[at]!, 0, 2)}${line}${sliceColumns(rows[at]!, width - 2, width)}`;
	}
	return { ...frame, rows };
}

/** Route the model's keys through {@link onKey} first and its terminal face through {@link decorate}. */
function patch(proto: Review & { [PATCHED]?: true }): void {
	if (proto[PATCHED]) return;
	const host: { [HOOKS]?: Hooks } = globalThis;
	const { key, frame } = proto;
	proto.key = function (this: Review, id: string, text: string | undefined, raw: string): boolean {
		return host[HOOKS]?.key(this, id, text) ?? key.call(this, id, text, raw);
	};
	proto.frame = function (this: Review, width: number, theme: Theme): AnnotationFrame {
		const drawn = frame.call(this, width, theme);
		return host[HOOKS]?.frame(this, drawn, width, theme) ?? drawn;
	};
	proto[PATCHED] = true;
}

/** Wrap omp's annotation review painter to hook the models it draws; false when it is not registered. */
function install(): boolean {
	const host: { [HOOKS]?: Hooks } = globalThis;
	host[HOOKS] = { key: onKey, frame: decorate };
	// SAFETY: painterFor reads only a node's `kind` and `props().role` to pick a painter.
	const probe = (role?: string) => ({ kind: "col", props: () => ({ role }) }) as never;
	const current: Painter | undefined = painterFor(probe(ROLE));
	if (!current || current === painterFor(probe())) return false;
	const inner = current[PAINTER] ?? current;
	const painter: Painter = (node, cx) => {
		const review = node.props().term?.review;
		if (review) patch(Object.getPrototypeOf(review));
		return inner(node, cx);
	};
	painter[PAINTER] = inner;
	// SAFETY: `painter` hands omp's own node and context to the painter it wraps.
	defineRolePainter("col", ROLE, painter as never);
	return true;
}

export const ReviewSearch = { install };
