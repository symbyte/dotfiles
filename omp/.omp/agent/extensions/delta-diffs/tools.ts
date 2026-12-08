import { signal } from "@oh-my-pi/pi-tui";
import { Delta, type Patch } from "./delta";
import {
	Limit,
	slot,
	splice,
	withChildren,
	withProps,
	wrapPainter,
	type Node,
	type Painter,
	type Props,
	type ReportMissingPainter,
	type Slots,
} from "./splice";

// omp 19.2 tool cards are `tool` nodes painted by the `omp.tool.*` role painter,
// which hands each card to a private per-tool "look" (ui/styles/tools/*.ts). The
// adapters below give that painter a copy of the node whose diff text is a slot
// placeholder, then splice Delta's rows over the placeholder row. Tools, their
// results, and Tern's native view are untouched.

type EditFile = { path?: string; diff?: string; error?: string };
type EditItem = { k: string; diff?: string; text?: string; path?: string; files?: readonly EditFile[] };
type EditCard = { path?: string; body?: readonly EditItem[] };
type Adapter = { adapt(node: Node, props: Props, term: Record<string, unknown>): [Node, Slots] | undefined; margin: number };

// The native edit look's limits: results show 40 rows, live previews the last 12
// (20 expanded). Write diffs reuse them; bash output and read cells keep their own.
const resultRows = 40;
const previewRows = 12;
const previewExpandedRows = 20;
const outputRows = 20;
const readRows = 12;

/** Patches for write calls by toolCallId: the host passes it as `propKey`, stored as the `key` prop. */
const writes = signal<ReadonlyMap<string, Patch>>(new Map());

export function setWritePatch(toolCallId: string, patch: Patch | undefined): void {
	const next = new Map(writes());
	if (patch) next.set(toolCallId, patch);
	else next.delete(toolCallId);
	writes.set(next);
}

function expanded(props: Props, term: Record<string, unknown>): boolean {
	return props.collapsed === undefined ? term.expanded === true : props.collapsed !== true;
}

/** A patch in tool output; read's model-facing line anchors are dropped. */
function patchOf(text: string): string | undefined {
	const clean = Bun.stripANSI(text);
	const prefixed = /^[ \t]*\d+(?:#[A-Za-z0-9]+)?[:|](?:diff --(?:git|cc|combined) |--- )/m.test(clean);
	// Keep Git's own ANSI (color-moved) otherwise; Delta owns patch parsing.
	const patch = prefixed ? clean.replace(/^[ \t]*\d+(?:#[A-Za-z0-9]+)?[:|]/gm, "") : text;
	return Delta.isPatch(prefixed ? patch : clean) ? patch : undefined;
}

function edit(node: Node, props: Props, term: Record<string, unknown>): [Node, Slots] | undefined {
	const cards = (term.edit as { cards?: readonly EditCard[] } | undefined)?.cards;
	if (!cards) return undefined;
	const slots: Slots = new Map();
	const open = term.expanded === true;
	const preview: Limit = { rows: open ? previewExpandedRows : previewRows, tail: true, above: true };
	const result = open ? Limit.all : Limit.head(resultRows);
	// The card's diff text is omp's compact `+12|line` form (or a unified patch).
	const mark = (diff: string, path: string | undefined, limit: Limit) => {
		const patch = Delta.compact(diff, path ?? "");
		return patch ? slot(slots, { patch }, limit, diff) : diff;
	};
	const body = (card: EditCard) => card.body?.map((item): EditItem => {
		if ((item.k === "diff" || item.k === "stream") && item.diff) {
			return { ...item, diff: mark(item.diff, item.path, item.k === "diff" ? result : preview) };
		}
		// A streaming `diff` argument before its `op` arrives.
		if (item.k === "text" && item.text && (Delta.isPatch(item.text) || /^[+ -]\s*\d+\|/m.test(item.text))) {
			return { k: "stream", diff: mark(item.text, card.path, preview), path: card.path };
		}
		if (item.k === "files" && item.files) {
			return { ...item, files: item.files.map(file => file.diff && !file.error ? { ...file, diff: mark(file.diff, file.path, preview) } : file) };
		}
		return item;
	});
	const changed = cards.map(card => ({ ...card, body: body(card) }));
	if (!slots.size) return undefined;
	return [withProps(node, { ...props, term: { ...term, edit: { ...(term.edit as object), cards: changed } } }), slots];
}

function write(node: Node, props: Props, term: Record<string, unknown>): [Node, Slots] | undefined {
	if (props.name !== "write" || term.path === undefined || props.status === "error" || props.tone === "error") return undefined;
	const patch = typeof props.key === "string" ? writes().get(props.key) : undefined;
	if (!patch) return undefined;
	const children = node.children();
	const index = children.findIndex(child => child.kind === "code");
	if (index < 0) return undefined;
	const code = children[index]!;
	const open = term.expanded === true;
	const limit = open ? Limit.all : term.call === true ? Limit.tail(previewRows) : Limit.head(resultRows);
	const slots: Slots = new Map();
	const key = slot(slots, patch, limit, code.props().text);
	return [withChildren(node, children.with(index, withProps(code, { ...code.props(), text: key }))), slots];
}

/** Depth-first path to the first descendant `match` accepts, as the host's keyed lookups find it. */
function pathTo(node: Node, match: (node: Node) => boolean): Node[] | undefined {
	for (const child of node.children()) {
		if (match(child)) return [child];
		const rest = pathTo(child, match);
		if (rest) return [child, ...rest];
	}
	return undefined;
}

function replacePath(node: Node, [child, ...rest]: readonly Node[], replacement: Node): Node {
	const children = node.children();
	return withChildren(node, children.with(children.indexOf(child!), rest.length ? replacePath(child!, rest, replacement) : replacement));
}

function bash(node: Node, props: Props, term: Record<string, unknown>): [Node, Slots] | undefined {
	if (term.result !== true) return undefined;
	const path = pathTo(node, child => child.key() === "output");
	const output = path?.at(-1);
	const text = output?.props().text;
	const patch = typeof text === "string" ? patchOf(text) : undefined;
	if (!path || !output || !patch) return undefined;
	const tail = Math.min(typeof term.previewLines === "number" ? term.previewLines : outputRows, outputRows);
	const slots: Slots = new Map();
	const key = slot(slots, { patch }, expanded(props, term) ? Limit.all : Limit.tail(tail), text);
	return [replacePath(node, path, withProps(output, { ...output.props(), text: key })), slots];
}

function read(node: Node, props: Props, term: Record<string, unknown>): [Node, Slots] | undefined {
	if (term.phase !== "code" || typeof term.content !== "string") return undefined;
	const patch = patchOf(term.content);
	if (!patch) return undefined;
	const slots: Slots = new Map();
	const key = slot(slots, { patch }, expanded(props, term) ? Limit.all : Limit.head(readRows), term.content);
	// Line numbers and highlighting would only decorate the placeholder row.
	const { language: _language, startLine: _startLine, lineNumbers: _lineNumbers, ...rest } = term;
	return [withProps(node, { ...props, term: { ...rest, content: key } }), slots];
}

// `margin`: blank cells between a card's rails and its content.
const adapters: Record<string, Adapter> = {
	edit: { adapt: edit, margin: 0 },
	write: { adapt: write, margin: 1 },
	bash: { adapt: bash, margin: 1 },
	read: { adapt: read, margin: 1 },
};

function paintTool(host: Painter): Painter {
	return (node, cx) => {
		const props = node.props();
		const term = props.term;
		const look = term?.look ?? props.name;
		const adapter = typeof look === "string" ? adapters[look] : undefined;
		// Compact (presenter) rows and height-bounded previews draw no body.
		if (!term || !adapter || term.compact || cx.height !== undefined) return host(node, cx);
		const adapted = adapter.adapt(node, props, term);
		return (adapted ? splice(host(adapted[0], cx), adapted[1], cx, adapter.margin) : undefined) ?? host(node, cx);
	};
}

export function installToolDiffs(reportMissing: ReportMissingPainter): void {
	wrapPainter("tool", "omp.tool", paintTool, reportMissing, true);
}
