import { highlightSpans, supportsLanguage } from "@oh-my-pi/pi-tui/text/highlight";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { Lexer, type Token, type Tokens } from "marked";

/** A run of text and its space-separated theme style tokens (pi-tui `TspSpan`). */
export type Span = { t: string; s?: string };
/** One display row: the spans drawn for one source line. */
export type Line = Span[];

type Context = { lexer: Lexer; width: number; nerd: boolean; depth: number };

const BULLETS = ["•", "◦", "▪", "▫"];
const HEADING_ICONS = { nerd: ["󰲡", "󰲣", "󰲥", "󰲧", "󰲩", "󰲫"], unicode: ["◆", "◇", "▸", "▹", "▹", "▹"] };
const HEADING_STYLES = ["mdHeading strong underline", "mdHeading strong", "mdHeading strong", "mdHeading", "mdHeading", "mdHeading"];
const ALERTS: Record<string, { title: string; icon: string; style: string }> = {
	note: { title: "Note", icon: "ℹ", style: "info" },
	tip: { title: "Tip", icon: "✦", style: "success" },
	important: { title: "Important", icon: "❢", style: "accent" },
	warning: { title: "Warning", icon: "⚠", style: "warning" },
	caution: { title: "Caution", icon: "✖", style: "error" },
};
const LIST_MARKER = /^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+|$)/;
const TASK = /^\[([ xX])\](?=[ \t]|$)[ \t]?/;

function plain(text: string, s?: string): Line {
	if (text === "") return [];
	return s === undefined ? [{ t: text }] : [{ t: text, s }];
}

function join(outer: string | undefined, inner: string): string {
	return outer === undefined ? inner : `${outer} ${inner}`;
}

/** Outer style first: theme.style lets the last color win, so inner code keeps its color. */
function styled(line: Line, s: string): Line {
	return line.map(span => ({ t: span.t, s: span.s === undefined ? s : `${s} ${span.s}` }));
}

function width(line: Line): number {
	return visibleWidth(line.map(span => span.t).join(""));
}

function rule(length: number, s: string, glyph = "─"): Line {
	return [{ t: glyph.repeat(Math.max(1, length)), s }];
}

function count(text: string, char: string): number {
	let n = 0;
	for (const c of text) if (c === char) n++;
	return n;
}

/** Code span content: the backtick run and one padding space per side dropped, line breaks kept. */
function codeText(raw: string): string {
	const ticks = /^`+/.exec(raw)![0].length;
	const body = raw.slice(ticks, raw.length - ticks);
	return /^[ \n].*[ \n]$/s.test(body) && body.trim() !== "" ? body.slice(1, -1) : body;
}

function emit(tokens: readonly Token[], style: string | undefined, out: Span[]): void {
	const push = (t: string, s = style) => {
		if (t !== "") out.push(s === undefined ? { t } : { t, s });
	};
	for (const token of tokens) {
		const start = out.length;
		switch (token.type) {
			case "escape":
				push(token.text);
				break;
			case "strong":
				emit(token.tokens ?? [], join(style, "strong"), out);
				break;
			case "em":
				emit(token.tokens ?? [], join(style, "em"), out);
				break;
			case "del":
				emit(token.tokens ?? [], join(style, "strike"), out);
				break;
			case "codespan":
				push(codeText(token.raw), join(style, "mdCode"));
				break;
			case "link":
				if (token.tokens?.length) emit(token.tokens, join(style, "mdLink underline"), out);
				else push(token.href, join(style, "mdLink underline"));
				break;
			case "image":
				push(`▣ ${token.text || token.href}`, join(style, "mdLink"));
				break;
			case "br":
				push("\n");
				break;
			case "html":
				push(token.raw, join(style, "muted"));
				break;
			default:
				// Text keeps its source form (entities included), like the rest of the line.
				push(token.raw);
		}
		// Concealed parts (a URL, a hard-break's spaces) may hold line breaks: keep the row count.
		const missing = count(token.raw, "\n") - out.slice(start).reduce((n, span) => n + count(span.t, "\n"), 0);
		if (missing > 0) out.push({ t: "\n".repeat(missing) });
	}
}

/** Inline Markdown across `source` lines; undefined when the rows would not line up. */
function inline(source: string, ctx: Context): Line[] | undefined {
	const spans: Span[] = [];
	emit(ctx.lexer.inlineTokens(source), undefined, spans);
	const lines: Line[] = [[]];
	for (const span of spans) {
		span.t.split("\n").forEach((part, index) => {
			if (index > 0) lines.push([]);
			if (part !== "") lines[lines.length - 1]!.push({ ...span, t: part });
		});
	}
	return lines.length === count(source, "\n") + 1 ? lines : undefined;
}

function inlineLine(text: string, ctx: Context): Line {
	return inline(text, ctx)?.flatMap((line, index) => (index === 0 ? line : [{ t: " " }, ...line])) ?? plain(text);
}

function paragraph(lines: readonly string[], ctx: Context): Line[] {
	const trimmed = lines.map(line => line.replace(/^[ \t]+/, ""));
	return inline(trimmed.join("\n"), ctx) ?? trimmed.map(line => inlineLine(line, ctx));
}

function heading(token: Tokens.Heading, lines: readonly string[], ctx: Context): Line[] {
	const level = Math.min(Math.max(token.depth, 1), 6) - 1;
	const style = HEADING_STYLES[level]!;
	const icon: Span = { t: `${(ctx.nerd ? HEADING_ICONS.nerd : HEADING_ICONS.unicode)[level]} `, s: style };
	const atx = /^ {0,3}#{1,6}(?:[ \t]+|$)(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(lines[0] ?? "");
	if (atx) return lines.map((_, index) => (index === 0 ? [icon, ...styled(inlineLine(atx[1]!, ctx), style)] : []));
	// Setext: text lines, then a `===` (level 1) or `---` (level 2) underline drawn as a rule under them.
	const underline = lines.findLastIndex(line => /^ {0,3}(?:=+|-+)[ \t]*$/.test(line));
	if (underline < 1) return paragraph(lines, ctx);
	const text = paragraph(lines.slice(0, underline), ctx).map(line => styled(line, style));
	text[0] = [icon, ...text[0]!];
	const ruled = rule(Math.max(...text.map(width)), style, level === 0 ? "═" : "─");
	return [...text, ruled, ...lines.slice(underline + 1).map((): Line => [])];
}

function code(token: Tokens.Code, lines: readonly string[], ctx: Context): Line[] {
	const open = /^([ \t]*)(`{3,}|~{3,})/.exec(lines[0] ?? "");
	if (token.codeBlockStyle === "indented" || !open) return lines.map(line => plain(line, "mdCodeBlock"));
	const [, indent, fence] = open;
	const closing = new RegExp(`^[ \\t]*${fence![0] === "`" ? "`" : "~"}{${fence!.length},}[ \\t]*$`);
	const close = lines.length > 1 && closing.test(lines[lines.length - 1]!) ? lines.length - 1 : lines.length;
	const body = lines.slice(1, close).map(line => line.slice(Math.min(indent!.length, /^[ \t]*/.exec(line)![0].length)));
	const lang = token.lang?.trim().split(/\s+/)[0] ?? "";
	const highlighted = lang && supportsLanguage(lang) ? highlightSpans(body.join("\n"), lang) : undefined;
	const rendered = highlighted?.length === body.length ? highlighted : body.map(line => plain(line, "mdCodeBlock"));
	const label = lang ? `── ${lang} ` : "";
	const top: Line = lang
		? [{ t: label, s: "mdCodeBlockBorder" }, ...rule(ctx.width - visibleWidth(label), "mdCodeBlockBorder")]
		: rule(ctx.width, "mdCodeBlockBorder");
	return [top, ...rendered, ...(close < lines.length ? [rule(ctx.width, "mdCodeBlockBorder")] : [])];
}

function quote(lines: readonly string[], ctx: Context): Line[] {
	const marked = lines.map(line => /^ {0,3}> ?/.exec(line));
	const inner = lines.map((line, index) => (marked[index] ? line.slice(marked[index]![0].length) : line));
	const alert = /^\[!(note|tip|important|warning|caution)\][ \t]*$/i.exec(inner[0] ?? "");
	const kind = alert ? ALERTS[alert[1]!.toLowerCase()]! : undefined;
	const rendered = render(inner, { ...ctx, width: ctx.width - 2 });
	if (kind) rendered[0] = [{ t: `${kind.icon} ${kind.title}`, s: `${kind.style} strong` }];
	const bar: Span = { t: "▎ ", s: kind?.style ?? "mdQuoteBorder" };
	return rendered.map((line, index) => (marked[index] || line.length ? [bar, ...line] : []));
}

function list(lines: readonly string[], ctx: Context): Line[] {
	const out: Line[] = [];
	let item: { prefix: Line; indent: number; content: string[] } | undefined;
	const flush = () => {
		if (!item) return;
		const prefixWidth = width(item.prefix);
		render(item.content, { ...ctx, depth: ctx.depth + 1, width: ctx.width - prefixWidth }).forEach((line, index) => {
			if (index === 0) out.push([...item!.prefix, ...line]);
			else out.push(line.length ? [{ t: " ".repeat(prefixWidth) }, ...line] : []);
		});
	};
	for (const line of lines) {
		const marker = LIST_MARKER.exec(line);
		if (marker && (!item || marker[1]!.length < item.indent)) {
			flush();
			const [, lead, bullet, gap] = marker;
			const indent = lead!.length + bullet!.length + (gap!.length === 0 || gap!.length > 4 ? 1 : gap!.length);
			let content = line.slice(Math.min(line.length, gap!.length > 4 ? lead!.length + bullet!.length + 1 : indent));
			const task = TASK.exec(content);
			if (task) content = content.slice(task[0].length);
			const ordered = /\d/.test(bullet!);
			const glyph = ordered ? bullet! : BULLETS[ctx.depth % BULLETS.length]!;
			const prefix: Line = [{ t: lead! }, { t: glyph, s: "mdListBullet" }, { t: " " }].filter(span => span.t !== "");
			if (task) {
				const checked = task[1] !== " ";
				const box: Span = { t: checked ? "☑" : "☐", s: checked ? "success" : "mdListBullet" };
				if (ordered) prefix.push(box, { t: " " });
				else prefix.splice(prefix.length - 2, 1, box);
			}
			item = { prefix, indent, content: [content] };
			continue;
		}
		if (!item) {
			out.push(plain(line));
			continue;
		}
		const lead = /^[ ]*/.exec(line)![0].length;
		item.content.push(line.slice(Math.min(lead, item.indent)));
	}
	flush();
	return out;
}

function table(token: Tokens.Table, lines: readonly string[], ctx: Context): Line[] {
	if (lines.length < 2 + token.rows.length) return paragraph(lines, ctx);
	const rows = [token.header, ...token.rows].map(row => row.map(cell => inlineLine(cell.text.trim(), ctx)));
	const widths = token.header.map((_, column) => Math.max(1, ...rows.map(row => (row[column] ? width(row[column]!) : 0))));
	const border = (t: string): Span => ({ t, s: "muted" });
	const row = (cells: Line[], header: boolean): Line => {
		const out: Line = [border("│ ")];
		widths.forEach((columnWidth, column) => {
			const cell = cells[column] ?? [];
			const room = columnWidth - width(cell);
			const align = token.align[column];
			const left = align === "right" ? room : align === "center" ? Math.floor(room / 2) : 0;
			if (left) out.push({ t: " ".repeat(left) });
			out.push(...(header ? styled(cell, "strong") : cell));
			if (room - left) out.push({ t: " ".repeat(room - left) });
			out.push(border(column === widths.length - 1 ? " │" : " │ "));
		});
		return out;
	};
	const divider = [border(`├${widths.map(columnWidth => "─".repeat(columnWidth + 2)).join("┼")}┤`)];
	return lines.map((_, index) => {
		if (index === 0) return row(rows[0]!, true);
		if (index === 1) return divider;
		const cells = rows[index - 1];
		return cells ? row(cells, false) : [];
	});
}

function block(token: Token, lines: readonly string[], ctx: Context): Line[] {
	switch (token.type) {
		case "space":
			return lines.map((): Line => []);
		case "heading":
			return heading(token as Tokens.Heading, lines, ctx);
		case "paragraph":
		case "text":
			return paragraph(lines, ctx);
		case "code":
			return code(token as Tokens.Code, lines, ctx);
		case "blockquote":
			return quote(lines, ctx);
		case "list":
			return list(lines, ctx);
		case "table":
			return table(token as Tokens.Table, lines, ctx);
		case "hr":
			return lines.map(line => (line.trim() ? rule(ctx.width, "mdHr") : []));
		default:
			// html, link definitions and anything newer than this renderer: muted source.
			return lines.map(line => plain(line, "muted"));
	}
}

/** Index of the line holding character `offset`, given each line's start offset. */
function lineAt(starts: readonly number[], offset: number): number {
	let low = 0;
	let high = starts.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (starts[mid]! <= offset) low = mid;
		else high = mid - 1;
	}
	return low;
}

/** Block structure from marked, drawn per source line: always exactly one row per input line. */
function render(lines: readonly string[], ctx: Context): Line[] {
	const source = lines.join("\n");
	const tokens = ctx.lexer.blockTokens(source, []);
	const out: (Line | undefined)[] = new Array(lines.length);
	if (tokens.map(token => token.raw).join("") === source) {
		const starts = [0];
		for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
		let offset = 0;
		for (const token of tokens) {
			const start = offset;
			offset += token.raw.length;
			if (token.raw === "") continue;
			// A leading line break ends the previous token's last line.
			const first = lineAt(starts, start) + (token.raw[0] === "\n" && start > 0 && source[start - 1] !== "\n" ? 1 : 0);
			const last = lineAt(starts, offset - 1);
			if (first > last) continue;
			const slice = lines.slice(first, last + 1);
			const rendered = block(token, slice, ctx);
			if (rendered.length !== slice.length) continue;
			rendered.forEach((line, index) => {
				out[first + index] ??= line;
			});
		}
	}
	return lines.map((line, index) => out[index] ?? plain(line));
}

export type MarkdownLayout = { width: number; nerd: boolean };

export const Markdown = {
	/** Whether a path names a Markdown file. */
	isPath(path: string | undefined): boolean {
		return path !== undefined && /\.(?:md|markdown|mdown|mkd|mdx)$/i.test(path);
	},
	/** Rendered spans for each of `lines` (display text: tabs expanded, controls sanitized). */
	render(lines: readonly string[], layout: MarkdownLayout): Line[] {
		return render(lines, { lexer: new Lexer(), width: Math.max(1, layout.width), nerd: layout.nerd, depth: 0 });
	},
};
