import type { ExtensionAPI, ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgTuiMouse } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { type Accessor, type Signal, signal, UiNode } from "@oh-my-pi/pi-tui";
import type { InputEvent, MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";

// omp 19 has no extension API for a side-by-side layout. While open, the split is a
// fullscreen layer under every overlay: it paints the transcript at the left width and
// the conversation on the right with the dock (composer, status) under it, on the
// alternate screen. Nothing reaches terminal history meanwhile; closing it lets the
// renderer retire the transcript into native scrollback as usual. Display-only:
// sessions are unchanged.

/** The parts of omp's interactive shell this extension reads (packages/coding-agent/src/ui/shell). */
type Shell = {
	readonly surface: {
		readonly main: Accessor<readonly UiNode[]>;
		readonly dock: Accessor<readonly UiNode[]>;
		layer: Accessor<readonly UiNode[]>;
	};
	readonly overlays: { readonly nodes: Accessor<readonly UiNode[]> };
	readonly transcript: { separator(above: UiNode, below: UiNode): number };
	readonly native: Accessor<boolean>;
	readonly size: Accessor<{ readonly columns: number; readonly rows: number }>;
	setInlineMouse(tracking: MouseTracking): void;
	interceptInput(handler: (event: InputEvent) => boolean): () => void;
	[installed]?: Split;
};

type PaneId = "activity" | "conversation";
type PageMotion = readonly [PaneId, number];
type Side = "left" | "right";

type Split = {
	readonly shell: Shell;
	readonly node: UiNode;
	readonly open: Signal<boolean>;
	readonly pageKeys: ReadonlyMap<string, PageMotion>;
	/** The activity pane's share of the columns beside the divider, once the divider was dragged. */
	readonly fraction: Signal<number | undefined>;
	readonly offsets: Signal<Readonly<Record<PaneId, number>>>;
	/** The largest offset each pane's last paint allows (unbounded while older rows were not painted). */
	readonly limits: Record<PaneId, number>;
	dragging: boolean;
	/** Show or hide the split, back at the live tails. */
	setOpen(open: boolean): void;
	uninstall(): void;
};

const ROLE = "omp.conversation-split";
const installed: unique symbol = Symbol.for("omp.conversation-split.installed");
const MIN_COLUMNS = 40;
const CONVERSATION_SHARE = 0.75;
const WHEEL_ROWS = 3;
const RESET = "\x1b[0m";
const NO_OFFSETS = { activity: 0, conversation: 0 } as const;
/** Assistant parts drawn as the reply itself: its Markdown and the figures and images inside it. */
const REPLY_ROLES = {
	"omp.embed": true,
	"omp.figure.svg": true,
	"omp.figure.code": true,
	"omp.figure.chart": true,
	"omp.figure.chart.pending": true,
};
/** Thinking traces (`omp.thinking`, `omp.thinking.live`, `omp.thinking.extension`); hidden ones draw nothing. */
const THINKING_ROLE = "omp.thinking";

const splits = new WeakMap<UiNode, Split>();
const views = new WeakMap<UiNode, Partial<Record<Side, UiNode>>>();

function roleOf(node: UiNode): string | undefined {
	const props = node.props();
	return "role" in props && typeof props.role === "string" ? props.role : undefined;
}

/** Parts of an assistant message shown in the conversation pane: the reply and its thinking. */
function isConversationPart(child: UiNode): boolean {
	const role = roleOf(child) ?? "";
	return (
		child.kind === "md" ||
		Object.hasOwn(REPLY_ROLES, role) ||
		role.startsWith(THINKING_ROLE) ||
		(child.kind === "image" && (child.key() ?? "").startsWith("i"))
	);
}

/** The hidden-thinking pulse belongs to the activity side. */
function withoutPulse(props: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	const term = props.term;
	if (!term || typeof term !== "object" || !("thinkingDots" in term)) return props;
	const { thinkingDots: _, ...rest } = term;
	return { ...props, term: rest };
}

/**
 * A node of its own showing `children` under `node`'s kind and props: painted (and cached)
 * apart from `node`, one view per side, disposed with it.
 */
function derived(
	node: UiNode,
	side: Side,
	children: Accessor<readonly UiNode[]>,
	props: UiNode["props"] = node.props,
): UiNode {
	let entry = views.get(node);
	if (!entry) views.set(node, (entry = {}));
	let view = entry[side];
	if (!view) {
		const created = new UiNode(node.kind, {}, undefined, {
			props,
			children,
			key: node.key,
			reveal: node.reveal,
			scroll: node.scroll,
		});
		node.onDispose(() => created.dispose());
		entry[side] = view = created;
	}
	return view;
}

/** An `ask` call: the question the model puts to the user, drawn with the context it wrote for them to read. */
function isQuestion(node: UiNode): boolean {
	const props = node.props();
	return node.kind === "tool" && "name" in props && props.name === "ask";
}

/**
 * What a transcript block shows on `side`: user prompts and questions put to the user on the right,
 * a reply split by part, the rest on the left.
 */
function paneView(block: UiNode, side: Side): UiNode | undefined {
	const content = block.children()[0];
	const role = content && roleOf(content);
	if (role === "omp.user" || (content && isQuestion(content))) return side === "right" ? block : undefined;
	if (role !== "omp.assistant" && role !== "omp.assistant.rewound") return side === "left" ? block : undefined;
	const reply = (assistant: UiNode): UiNode =>
		side === "right"
			? derived(assistant, side, () => assistant.children().filter(isConversationPart), () => withoutPulse(assistant.props()))
			: derived(assistant, side, () => assistant.children().filter(child => !isConversationPart(child)));
	return derived(block, side, () => block.children().map(child => (child === content ? reply(child) : child)));
}

/** Columns left of the divider for a `preferred` width; each pane keeps at least 20 when there is room. */
function activityWidth(columns: number, preferred: number | undefined): number {
	const available = columns - 1;
	const minimum = Math.min(20, Math.floor(available / 2));
	return Math.max(minimum, Math.min(available - minimum, preferred ?? available - Math.round(available * CONVERSATION_SHARE)));
}

function layoutWidth(split: Split, columns: number): number {
	const fraction = split.fraction();
	return activityWidth(columns, fraction === undefined ? undefined : Math.round((columns - 1) * fraction));
}

function moveHits(hits: readonly Hit[], rows: number, cols: number, height: number): Hit[] {
	const moved: Hit[] = [];
	for (const hit of hits) {
		const row = hit.row + rows;
		if (row + hit.height <= 0 || row >= height) continue;
		const top = Math.max(0, row);
		moved.push({ ...hit, row: top, col: hit.col + cols, height: Math.min(height, row + hit.height) - top });
	}
	return moved;
}

type Pane = { readonly rows: readonly string[]; readonly hits: readonly Hit[] };

/**
 * The `room` rows of `main`'s views ending `offset` rows above the newest, painted from the
 * newest block up. Records the pane's offset limit once every block was painted.
 */
function paneRows(
	split: Split,
	pane: PaneId,
	cx: PaintContext,
	width: number,
	room: number,
	gap: (above: UiNode, below: UiNode) => number,
	view: (block: UiNode) => UiNode | undefined,
): Pane {
	const main = split.shell.surface.main();
	const wanted = room + split.offsets()[pane];
	const painted: { block: Block; gap: number }[] = [];
	let total = 0;
	let below: UiNode | undefined;
	let index = main.length - 1;
	for (; index >= 0 && total < wanted; index--) {
		const source = main[index]!;
		const node = view(source);
		if (!node) continue;
		const block = cx.paint(node, width);
		if (block.rows.length === 0) continue;
		const space = below ? gap(source, below) : 0;
		painted.push({ block, gap: space });
		total += block.rows.length + space;
		below = source;
	}
	const rows: string[] = [];
	const hits: Hit[] = [];
	for (let i = painted.length - 1; i >= 0; i--) {
		const { block, gap: space } = painted[i]!;
		for (const hit of block.hits ?? []) hits.push({ ...hit, row: hit.row + rows.length });
		rows.push(...block.rows);
		for (let n = 0; n < space; n++) rows.push("");
	}
	const limit = Math.max(0, rows.length - room);
	split.limits[pane] = index < 0 ? limit : Number.POSITIVE_INFINITY;
	const end = rows.length - Math.min(split.offsets()[pane], limit);
	const start = Math.max(0, end - room);
	return { rows: rows.slice(start, end), hits: moveHits(hits, -start, 0, end - start) };
}

/** A pane of `height` rows ending in the dock (composer, status); `pane` fills the `room` rows above it. */
function docked(split: Split, cx: PaintContext, width: number, height: number, pane: (room: number) => Pane): Block {
	const dock = split.shell.surface.dock().map(node => cx.paint(node, width));
	const dockRows = dock.reduce((sum, block) => sum + block.rows.length, 0);
	// Dock rows drawn over the transcript (a completion popup) take no room from it.
	const covering = dock.reduce((sum, block) => sum + Math.min(block.covering ?? 0, block.rows.length), 0);
	const room = Math.max(0, height - dockRows + covering);
	const above = pane(room);
	const rows = [...above.rows, ...Array.from({ length: room - above.rows.length }, () => "")];
	const hits = [...above.hits];
	let cursor: Block["cursor"];
	for (const block of dock) {
		if (block.cursor) cursor = { row: rows.length + block.cursor.row, col: block.cursor.col };
		hits.push(...moveHits(block.hits ?? [], rows.length, 0, Number.POSITIVE_INFINITY));
		rows.push(...block.rows);
	}
	const hidden = Math.max(0, rows.length - height);
	return {
		rows: rows.slice(hidden),
		hits: moveHits(hits, -hidden, 0, height),
		...(cursor && cursor.row >= hidden ? { cursor: { row: cursor.row - hidden, col: cursor.col } } : {}),
	};
}

/** The activity pane: the transcript without the conversation. */
function paintActivity(split: Split, cx: PaintContext, width: number, room: number): Pane {
	const separator = split.shell.transcript.separator;
	return paneRows(split, "activity", cx, width, room, separator, block => paneView(block, "left"));
}

/** The conversation pane: its title, the conversation, and the dock right under the replies it answers. */
function paintConversation(split: Split, cx: PaintContext, width: number, height: number): Block {
	const body = docked(split, cx, width, Math.max(0, height - 1), room =>
		paneRows(split, "conversation", cx, width, room, () => 1, block => paneView(block, "right")),
	);
	const offset = Math.min(split.offsets().conversation, split.limits.conversation);
	const title = offset > 0 ? `Conversation · history (${offset} rows up)` : "Conversation · live";
	return {
		rows: [cx.theme.fg("dim", truncate(title, width, "")), ...body.rows],
		hits: moveHits(body.hits ?? [], 1, 0, height),
		...(body.cursor ? { cursor: { row: body.cursor.row + 1, col: body.cursor.col } } : {}),
	};
}

function paintSplit(split: Split, cx: PaintContext, height: number): Block {
	const columns = cx.width;
	if (columns < MIN_COLUMNS) return docked(split, cx, columns, height, room => paintActivity(split, cx, columns, room));
	const left = layoutWidth(split, columns);
	const right = columns - left - 1;
	const activity = paintActivity(split, cx, left, height);
	const conversation = paintConversation(split, cx, right, height);
	const divider = cx.theme.fg("dim", "│");
	// Each pane's styling ends at its edge: an open background or italic must not run into the other.
	const rows = Array.from(
		{ length: height },
		(_, row) =>
			`${truncate(activity.rows[row] ?? "", left, "", true)}${RESET}${divider}${truncate(conversation.rows[row] ?? "", right, "", true)}${RESET}`,
	);
	const cursor = conversation.cursor;
	return {
		rows,
		hits: [...activity.hits, ...moveHits(conversation.hits ?? [], 0, left + 1, height)],
		...(cursor ? { cursor: { row: cursor.row, col: cursor.col + left + 1 } } : {}),
	};
}

defineRolePainter("overlay", ROLE, (node, cx) => {
	const split = splits.get(node);
	return split && cx.height !== undefined ? paintSplit(split, cx, cx.height) : { rows: [] };
});

function scroll(split: Split, pane: PaneId, rows: number): void {
	const offsets = split.offsets.peek();
	const next = Math.max(0, Math.min(split.limits[pane], offsets[pane] + rows));
	if (next !== offsets[pane]) split.offsets.set({ ...offsets, [pane]: next });
}

const PAGE_KEYS = [
	["ctrl+alt+pageUp", ["conversation", 1]],
	["ctrl+alt+pageDown", ["conversation", -1]],
	["alt+shift+pageUp", ["activity", 1]],
	["alt+shift+pageDown", ["activity", -1]],
] as const;

/** Wheel over a pane scrolls it; the divider drags. Anything else goes on to omp (clicks reach their targets). */
function onMouse(split: Split, mouse: MouseEvent): boolean {
	const { columns } = split.shell.size();
	if (columns < MIN_COLUMNS) return false;
	const divider = layoutWidth(split, columns);
	if (split.dragging) {
		if (mouse.button === "left" && (mouse.action === "drag" || mouse.action === "release")) {
			split.fraction.set(activityWidth(columns, mouse.col) / (columns - 1));
			if (mouse.action === "release") split.dragging = false;
			return true;
		}
		// A release lost outside the terminal: the next report ends the drag.
		split.dragging = false;
		if (mouse.action !== "press") return true;
	}
	if (mouse.action === "press" && mouse.button === "left" && mouse.col === divider && mouse.mods.length === 0) {
		split.dragging = true;
		return true;
	}
	if (mouse.button !== "wheel-up" && mouse.button !== "wheel-down") return false;
	if (mouse.col !== divider) {
		scroll(split, mouse.col < divider ? "activity" : "conversation", mouse.button === "wheel-up" ? WHEEL_ROWS : -WHEEL_ROWS);
	}
	return true;
}

function onInput(split: Split, event: InputEvent): boolean {
	const { shell } = split;
	if (!split.open.peek() || shell.native() || shell.overlays.nodes().length > 0) {
		split.dragging = false;
		return false;
	}
	if (event.type === "mouse") return onMouse(split, event.mouse);
	if (event.type !== "key" || event.key.kind === "release") return false;
	const page = split.pageKeys.get(event.key.id);
	if (!page) return false;
	scroll(split, page[0], page[1] * Math.max(1, shell.size().rows - 4));
	return true;
}

/**
 * omp's interactive shell: `ctx.ui.onTerminalInput` registers through
 * `InteractiveMode.interceptInput`, whose receiver holds it.
 */
function interactiveMode(ctx: ExtensionContext): { shell: Shell; settings: Settings } | undefined {
	const intercept = InteractiveMode.prototype.interceptInput;
	let mode: unknown;
	InteractiveMode.prototype.interceptInput = function (this: unknown, ...args: Parameters<typeof intercept>) {
		mode = this;
		return intercept.apply(this, args);
	};
	try {
		ctx.ui.onTerminalInput(() => undefined)();
	} finally {
		InteractiveMode.prototype.interceptInput = intercept;
	}
	// The receiver is the InteractiveMode instance; its type is not part of the extension API.
	return mode as { shell: Shell; settings: Settings } | undefined;
}

function install(shell: Shell, settings: Settings, pageKeys: Split["pageKeys"]): Split {
	shell[installed]?.uninstall();
	const node = new UiNode("overlay", { size: "full", role: ROLE }, "conversation-split");
	const open = signal(false);
	const layer = shell.surface.layer;
	// The renderer compares layer lists by identity (stale mouse reports): keep one list per input.
	let memo: { inner: readonly UiNode[]; shown: boolean; nodes: readonly UiNode[] } | undefined;
	shell.surface.layer = () => {
		const inner = layer();
		const shown = open() && !shell.native();
		if (memo?.inner !== inner || memo.shown !== shown) memo = { inner, shown, nodes: shown ? [node, ...inner] : inner };
		return memo.nodes;
	};
	// Wheel and divider reports need mouse tracking even while `tui.mouse` is off.
	let requested: MouseTracking = cfgTuiMouse.get(settings) ? "any" : "off";
	const setInlineMouse = Object.getPrototypeOf(shell).setInlineMouse as Shell["setInlineMouse"];
	const applyMouse = () => setInlineMouse.call(shell, open.peek() && requested === "off" ? "drag" : requested);
	shell.setInlineMouse = tracking => {
		requested = tracking;
		applyMouse();
	};
	const split: Split = {
		shell,
		node,
		open,
		pageKeys,
		fraction: signal<number | undefined>(undefined),
		offsets: signal<Readonly<Record<PaneId, number>>>(NO_OFFSETS),
		limits: { activity: 0, conversation: 0 },
		dragging: false,
		setOpen: next => {
			split.dragging = false;
			split.offsets.set(NO_OFFSETS);
			open.set(next);
			applyMouse();
		},
		uninstall: () => {
			removeInterceptor();
			shell.surface.layer = layer;
			Reflect.deleteProperty(shell, "setInlineMouse");
			setInlineMouse.call(shell, requested);
			splits.delete(node);
			node.dispose();
			if (shell[installed] === split) delete shell[installed];
		},
	};
	const removeInterceptor = shell.interceptInput(event => onInput(split, event));
	splits.set(node, split);
	shell[installed] = split;
	return split;
}

export default function conversationSplit(pi: ExtensionAPI): void {
	let split: Split | undefined;
	const toggle = (ctx: ExtensionContext): void => {
		if (!split) return;
		if (split.shell.native()) {
			ctx.ui.notify("Conversation split draws in the plain terminal only, not in Tern's native view.", "warning");
			return;
		}
		if (!split.open.peek() && split.shell.size().columns < MIN_COLUMNS) {
			ctx.ui.notify(`Conversation split needs at least ${MIN_COLUMNS} terminal columns.`, "warning");
			return;
		}
		split.setOpen(!split.open.peek());
	};
	pi.registerShortcut("alt+shift+m", { description: "Toggle conversation split", handler: toggle });
	pi.registerCommand("conversation-split", {
		description: "Toggle the user/agent conversation pane",
		handler: async (_args, ctx) => toggle(ctx),
	});
	const openIfRoom = (): void => {
		split?.setOpen(split.shell.size().columns >= MIN_COLUMNS && !split.shell.native());
	};
	const resetOffsets = (): void => {
		if (!split) return;
		split.dragging = false;
		split.offsets.set(NO_OFFSETS);
	};
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui" || !ctx.hasUI || split) return;
		const mode = interactiveMode(ctx);
		if (!mode?.shell) {
			const message = "Conversation split could not find OMP's interactive shell. The regular transcript is still available.";
			pi.logger.warn(message);
			ctx.ui.notify(message, "warning");
			return;
		}
		const pageKeys = new Map<string, PageMotion>();
		for (const [key, motion] of PAGE_KEYS) {
			if (!pi.getShortcutConflict(key)) pageKeys.set(key, motion);
		}
		split = install(mode.shell, mode.settings, pageKeys);
		openIfRoom();
	});
	pi.on("session_switch", event => {
		if (event.reason === "new") openIfRoom();
		else resetOffsets();
	});
	pi.on("session_branch", resetOffsets);
	pi.on("session_tree", resetOffsets);
	pi.on("session_shutdown", () => {
		split?.uninstall();
		split = undefined;
	});
}
