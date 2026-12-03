/** Vim's scroll commands: Ctrl+D/U half a view, Ctrl+F/B a view less two rows, Ctrl+E/Y one row. */
export type Motion = "halfDown" | "halfUp" | "pageDown" | "pageUp" | "lineDown" | "lineUp";

/** The lines' view in screen rows: wrapped lines and note callouts take several rows per source line. */
export type View = {
	readonly offset: number;
	readonly rows: number;
	readonly maxOffset: number;
	/** First row of each source line, ascending. */
	readonly rowBySource: readonly number[];
};

/** Where a motion leaves the view and the cursor's source line. */
export type Position = { readonly offset: number; readonly sourceIndex: number };

/** The last source line starting at or above `row`. */
function lineAt(view: View, row: number): number {
	let line = 0;
	view.rowBySource.forEach((first, index) => {
		if (first <= row) line = index;
	});
	return line;
}

/** `line`, or the nearest line whose first row shows at `offset`, so the view does not move to follow the cursor. */
function intoView(view: View, offset: number, line: number): number {
	const shown = view.rowBySource.flatMap((first, index) => (first >= offset && first < offset + view.rows ? [index] : []));
	if (shown.length === 0) return lineAt(view, offset);
	return Math.min(Math.max(line, shown[0]!), shown.at(-1)!);
}

function move(motion: Motion, view: View, sourceIndex: number): Position {
	const last = view.rowBySource.length - 1;
	if (last < 0) return { offset: view.offset, sourceIndex };
	const clamp = (offset: number) => Math.max(0, Math.min(offset, view.maxOffset));
	switch (motion) {
		case "halfDown":
		case "halfUp": {
			// Like Vim, the cursor moves as far as the view scrolls, and still moves when the view cannot.
			const step = Math.max(1, Math.floor(view.rows / 2)) * (motion === "halfDown" ? 1 : -1);
			const offset = clamp(view.offset + step);
			const target = view.rowBySource[sourceIndex]! + step;
			const line = target > view.rowBySource[last]! ? last : lineAt(view, Math.max(0, target));
			return { offset, sourceIndex: intoView(view, offset, line) };
		}
		case "pageDown":
		case "pageUp": {
			const down = motion === "pageDown";
			const offset = clamp(view.offset + Math.max(1, view.rows - 2) * (down ? 1 : -1));
			// At either end the view cannot page further, so the cursor goes to the end instead.
			if (offset === view.offset) return { offset, sourceIndex: down ? last : 0 };
			return { offset, sourceIndex: intoView(view, offset, sourceIndex) };
		}
		case "lineDown":
		case "lineUp": {
			const offset = clamp(view.offset + (motion === "lineDown" ? 1 : -1));
			return { offset, sourceIndex: intoView(view, offset, sourceIndex) };
		}
	}
}

export const Scroll = { move };
