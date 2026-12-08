import { Lexer, type Token } from "marked";
import { Limit, slot, splice, withChildren, withProps, wrapPainter, type Node, type Painter, type Props, type ReportMissingPainter, type Slots } from "./splice";

type Fence = { lang: string; text: string; diff: boolean };
type Opener = { index: number; prefix: string; marker: string };

const diffFence = /(?:`{3,}|~{3,})[ \t]*(?:diff|patch|udiff|unified-diff)(?:\s|$)/i;
// Blockquote and list markers before a fence; list markers need trailing space.
const container = /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*/;

function fences(tokens: readonly Token[], result: Fence[] = []): Fence[] {
	for (const token of tokens) {
		if (token.type === "code" && token.codeBlockStyle !== "indented") {
			const lang = token.lang ?? "";
			result.push({ lang, text: token.text, diff: /^(?:diff|patch|udiff|unified-diff)(?:\s|$)/i.test(lang) });
		} else if (token.type === "list") {
			for (const item of token.items) fences(item.tokens, result);
		} else if (token.type === "blockquote") {
			fences(token.tokens ?? [], result);
		}
	}
	return result;
}

function opener(lines: readonly string[], from: number, lang: string): Opener | undefined {
	for (let index = from; index < lines.length; index++) {
		const line = lines[index]!;
		const prefix = container.exec(line)![0];
		const match = /^(`{3,}|~{3,})(.*)$/.exec(line.slice(prefix.length));
		if (!match || (match[1]![0] === "`" && match[2]!.includes("`"))) continue;
		if (match[2]!.trim() === lang) return { index, prefix, marker: match[1]! };
	}
	return undefined;
}

function closer(lines: readonly string[], from: number, marker: string): number {
	for (let index = from; index < lines.length; index++) {
		const line = lines[index]!;
		const match = /^(`{3,}|~{3,})[ \t]*$/.exec(line.slice(container.exec(line)![0].length));
		if (match && match[1]![0] === marker[0] && match[1]!.length >= marker.length) return index;
	}
	// A still-streaming fence runs to the end.
	return lines.length;
}

/**
 * Replace every diff fence's body with one placeholder line. The upstream lexer
 * supplies the body with its original tabs (OMP's own lexer expands them) and the
 * fence order, so fences quoted inside other fences are skipped. A body that does
 * not match the lexer's text is left to the native renderer.
 */
function placeholders(source: string, slots: Slots): string {
	if (!diffFence.test(source)) return source;
	const blocks = fences(new Lexer().blockTokens(source));
	if (!blocks.some(block => block.diff)) return source;
	const lines = source.split("\n");
	const output: string[] = [];
	let copied = 0;
	let scan = 0;
	for (const block of blocks) {
		const open = opener(lines, scan, block.lang);
		if (!open) break;
		const close = closer(lines, open.index + 1, open.marker);
		scan = close + 1;
		if (!block.diff || close === open.index + 1) continue;
		const continuation = open.prefix.replace(/[-*+]|\d{1,9}[.)]/g, marker => " ".repeat(marker.length));
		const body = lines.slice(open.index + 1, close)
			.map(line => line.startsWith(continuation) ? line.slice(continuation.length) : line.replace(continuation.trimEnd(), ""))
			.join("");
		if (body.replace(/\s/g, "") !== block.text.replace(/\s/g, "")) continue;
		output.push(...lines.slice(copied, open.index + 1), continuation + slot(slots, { patch: block.text }, Limit.all, source));
		copied = close;
	}
	if (!output.length) return source;
	output.push(...lines.slice(copied));
	return output.join("\n");
}

/** Assistant replies keep their source in `term.source`; other Markdown nodes in `text`. */
function withPlaceholders(props: Props, slots: Slots): Props | undefined {
	const term = props.term;
	const source = typeof term?.source === "string" ? term.source : props.text;
	if (typeof source !== "string") return undefined;
	const text = placeholders(source, slots);
	if (text === source) return undefined;
	return { ...props, text, ...(typeof term?.source === "string" ? { term: { ...term, source: text } } : {}) };
}

function rewrite(node: Node, slots: Slots): Node | undefined {
	let changed = false;
	const children = node.children().map(child => {
		const props = child.kind === "md" ? withPlaceholders(child.props(), slots) : undefined;
		const next = props ? withProps(child, props) : rewrite(child, slots);
		if (next) changed = true;
		return next ?? child;
	});
	return changed ? withChildren(node, children) : undefined;
}

function paintMarkdown(host: Painter): Painter {
	return (node, cx) => {
		const slots: Slots = new Map();
		const props = withPlaceholders(node.props(), slots);
		return (props ? splice(host(withProps(node, props), cx), slots, cx) : undefined) ?? host(node, cx);
	};
}

// Replies are drawn by the assistant message painter, which renders its Markdown
// children itself instead of painting `md` nodes.
function paintReply(host: Painter): Painter {
	return (node, cx) => {
		const slots: Slots = new Map();
		const replaced = rewrite(node, slots);
		return (replaced ? splice(host(replaced, cx), slots, cx) : undefined) ?? host(node, cx);
	};
}

export function installMarkdownDiffs(reportMissing: ReportMissingPainter): void {
	wrapPainter("md", undefined, paintMarkdown, reportMissing);
	wrapPainter("col", "omp.assistant", paintReply, reportMissing);
	wrapPainter("col", "omp.assistant.rewound", paintReply, reportMissing);
}
