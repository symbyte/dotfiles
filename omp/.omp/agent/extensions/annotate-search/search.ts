export type Direction = "forward" | "backward";

/** A literal pattern searched like Vim with `smartcase`: case-insensitive unless the query has an uppercase letter. */
export type Search = { readonly query: string; readonly direction: Direction };

/** A match's UTF-16 range in its line, end exclusive. */
export type Range = { readonly start: number; readonly end: number };

/** The line a search lands on; `wrapped` when it passed the end (forward) or the start (backward). */
export type Hit = { readonly index: number; readonly wrapped: boolean };

function pattern(query: string): RegExp {
	const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(literal, query === query.toLowerCase() ? "gi" : "g");
}

function ranges(query: string, line: string): Range[] {
	if (query === "") return [];
	return Array.from(line.matchAll(pattern(query)), match => ({ start: match.index, end: match.index + match[0].length }));
}

function matches(query: string, line: string): boolean {
	return query !== "" && pattern(query).test(line);
}

/** The next matching line after `from` in the search's direction, wrapping around; `from` itself comes last. */
function find(search: Search, lines: readonly string[], from: number): Hit | undefined {
	const step = search.direction === "forward" ? 1 : -1;
	for (let distance = 1; distance <= lines.length; distance++) {
		const position = from + step * distance;
		const index = ((position % lines.length) + lines.length) % lines.length;
		if (matches(search.query, lines[index]!)) return { index, wrapped: position !== index };
	}
	return undefined;
}

/** Matching lines, and the 1-based rank of `index` among them (0 when `index` does not match). */
function count(query: string, lines: readonly string[], index: number) {
	let current = 0;
	let total = 0;
	lines.forEach((line, i) => {
		if (!matches(query, line)) return;
		total++;
		if (i === index) current = total;
	});
	return { current, total };
}

function reverse(direction: Direction): Direction {
	return direction === "forward" ? "backward" : "forward";
}

export const Search = { ranges, matches, find, count, reverse };
