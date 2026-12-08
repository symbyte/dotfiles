import { getKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { definePainter, defineRolePainter, painterFor } from "@oh-my-pi/pi-tui/term/paint";
import { sliceColumns, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { Delta, type Patch } from "./delta";

// Shapes of the host's retained-tree nodes and terminal paint blocks
// (@oh-my-pi/pi-tui term/paint), limited to what these adapters read.
export type Props = { role?: string; text?: string; term?: Record<string, unknown>; [key: string]: unknown };
export type Node = {
	kind: string;
	props(): Props;
	children(): readonly Node[];
	key(): string | undefined;
};
type Hit = { row: number; [key: string]: unknown };
export type Block = {
	rows: readonly string[];
	stable?: number;
	hits?: readonly Hit[];
	cursor?: { row: number; col: number };
	[key: string]: unknown;
};
export type Theme = {
	fg(token: string, text: string): string;
	symbols: { box: { vertical: string }; symbol(name: string): string };
};
export type Cx = { width: number; height?: number; theme: Theme };
export type Painter = (node: Node, cx: Cx) => Block;

/** How many Delta rows a slot shows, and from which end. */
export type Limit = { rows: number; tail: boolean; above?: boolean };
export const Limit = {
	all: { rows: Infinity, tail: false } as Limit,
	head: (rows: number): Limit => ({ rows, tail: false }),
	tail: (rows: number): Limit => ({ rows, tail: true }),
};

type Slot = { patch: Patch; limit: Limit };
/** Placeholder characters the host draws in place of a patch, and what replaces them. */
export type Slots = Map<string, Slot>;

// Plane-16 private use: one cell wide, and unlike the BMP/plane-15 ranges not used
// by Nerd Font icons that tool headers draw.
const firstSlot = 0x100000;

export function withProps(node: Node, props: Props): Node {
	return Object.create(node, { props: { value: () => props } });
}

export function withChildren(node: Node, children: readonly Node[]): Node {
	return Object.create(node, { children: { value: () => children } });
}

const native = Symbol.for("omp.delta-diffs.native");
type Wrapped = Painter & { [native]?: Painter };
export type ReportMissingPainter = (kind: string, role: string | undefined) => void;

/**
 * Replace the host's terminal painter for `kind` (or one of its roles) with `wrap(host)`.
 * A reloaded extension wraps the host's painter again, not its previous wrapper.
 */
export function wrapPainter(
	kind: string,
	role: string | undefined,
	wrap: (host: Painter) => Painter,
	reportMissing: ReportMissingPainter,
	prefix = false,
): void {
	const probe = (probeRole?: string) => ({ kind, props: () => ({ role: probeRole }) });
	const current = painterFor(probe(role && prefix ? `${role}.delta-diffs` : role)) as Wrapped | undefined;
	// Without the role painter the lookup falls back to the kind's; leave such hosts unchanged.
	if (!current || (role !== undefined && current === painterFor(probe()))) {
		reportMissing(kind, role);
		return;
	}
	const host = current[native] ?? current;
	const painter: Wrapped = wrap(host);
	painter[native] = host;
	if (role === undefined) definePainter(kind, painter);
	else defineRolePainter(kind, role, painter, prefix ? { prefix: true } : undefined);
}

export function slot(slots: Slots, patch: Patch, limit: Limit, reserved = ""): string {
	for (let code = firstSlot + slots.size; ; code++) {
		const key = String.fromCodePoint(code);
		if (slots.has(key) || reserved.includes(key)) continue;
		slots.set(key, { patch, limit });
		return key;
	}
}

function expandHint(theme: Theme): string {
	const key = getKeybindings()?.keysFor("app.tools.expand")[0] ?? "ctrl+o";
	const label = key.split("+").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join("+");
	return theme.fg("dim", `${theme.symbols.symbol("format.bracketLeft")}${label}: Expand${theme.symbols.symbol("format.bracketRight")}`);
}

function limited(rows: readonly string[], limit: Limit, theme: Theme): readonly string[] {
	if (rows.length <= limit.rows) return rows;
	const hidden = rows.length - limit.rows;
	const hint = limit.above
		? theme.fg("dim", "… (content above)")
		: `${theme.fg("dim", `… ${hidden} ${limit.tail ? "earlier" : "more"} Delta row${hidden === 1 ? "" : "s"} `)}${expandHint(theme)}`;
	return limit.tail ? [hint, ...rows.slice(-limit.rows)] : [...rows.slice(0, limit.rows), hint];
}

/**
 * Replace each row holding a slot character with Delta's rows, keeping the host's
 * row prefix and, for framed cards, the rails and their inner `margin`. Delta's
 * bytes are inserted unchanged: card backgrounds would rewrite its resets.
 */
export function splice(block: Block, slots: Slots, cx: Cx, margin?: number): Block | undefined {
	if (!slots.size) return block;
	const rows: string[] = [];
	const starts: number[] = [];
	let unresolved = false;
	for (const row of block.rows) {
		starts.push(rows.length);
		const plain = Bun.stripANSI(row);
		const key = [...slots.keys()].find(key => plain.includes(key));
		if (!key) {
			rows.push(row);
			continue;
		}
		const rowWidth = visibleWidth(plain);
		let start = visibleWidth(plain.slice(0, plain.indexOf(key)));
		let end = Math.max(rowWidth, cx.width);
		if (margin !== undefined) {
			const rail = cx.theme.symbols.box.vertical;
			const left = plain.indexOf(rail);
			const right = plain.lastIndexOf(rail);
			if (left < 0 || right <= left) {
				unresolved = true;
				continue;
			}
			start = visibleWidth(plain.slice(0, left)) + visibleWidth(rail) + margin;
			end = visibleWidth(plain.slice(0, right)) - margin;
		}
		const inner = end - start;
		if (inner < 1) {
			unresolved = true;
			continue;
		}
		const { patch, limit } = slots.get(key)!;
		const rendered = Delta.render(patch.patch, inner, patch.cwd);
		if (rendered === undefined || rendered instanceof Promise) {
			unresolved = true;
			continue;
		}
		if (unresolved) continue;
		const prefix = sliceColumns(row, 0, start);
		const suffix = end < rowWidth ? sliceColumns(row, end, rowWidth) : "";
		for (const line of limited(rendered, limit, cx.theme)) {
			rows.push(`${prefix}\x1b[0m${line}\x1b[0m${" ".repeat(Math.max(0, inner - visibleWidth(line)))}${suffix}`);
		}
	}
	if (unresolved) return;
	starts.push(rows.length);
	const at = (row: number) => starts[Math.min(row, starts.length - 1)]!;
	return {
		...block,
		rows,
		...block.stable !== undefined ? { stable: at(block.stable) } : {},
		...block.hits ? { hits: block.hits.map(hit => ({ ...hit, row: at(hit.row) })) } : {},
		...block.cursor ? { cursor: { ...block.cursor, row: at(block.cursor.row) } } : {},
	};
}
