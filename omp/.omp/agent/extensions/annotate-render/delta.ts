import { spawnSync } from "node:child_process";
import type { Line } from "./markdown";

const SGR = /\x1b\[([0-9;:]*)m/g;

/** SGR parameters grouped per attribute, with extended colors (`48;2;r;g;b`, `38;5;n`) kept whole. */
function groups(params: string): string[] {
	const parts = params === "" ? ["0"] : params.split(/[;:]/);
	const out: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		const mode = parts[i + 1];
		if ((part === "38" || part === "48" || part === "58") && (mode === "5" || mode === "2")) {
			const size = mode === "5" ? 3 : 5;
			out.push(parts.slice(i, i + size).join(";"));
			i += size - 1;
		} else out.push(part);
	}
	return out;
}

function isBackground(group: string): boolean {
	return /^(?:4[0-7]|10[0-7])$/.test(group) || group.startsWith("48;");
}

/**
 * One `delta --color-only` row as spans: the `+`/`-`/space marker dropped and the
 * line-level background (the one under the marker) turned off, so the overlay's
 * own add/remove tint and cursor band show through while Delta's syntax colors and
 * word-level emphasis backgrounds stay.
 */
function row(colored: string): Line | undefined {
	const text = colored
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-9;:?]*[A-Za-ln-z]/g, "");
	let background: string | undefined;
	let markerAt = -1;
	let cursor = 0;
	for (const match of text.matchAll(SGR)) {
		if (match.index > cursor) {
			markerAt = cursor;
			break;
		}
		for (const group of groups(match[1]!)) {
			if (group === "0" || group === "49") background = undefined;
			else if (isBackground(group)) background = group;
		}
		cursor = match.index + match[0].length;
	}
	if (markerAt < 0) markerAt = cursor;
	if (!/^[ +-]/.test(text.slice(markerAt))) return undefined;
	const rest = text.slice(0, markerAt) + text.slice(markerAt + 1);
	const body = background === undefined
		? rest
		: rest.replace(SGR, (_, params: string) => `\x1b[${groups(params).map(group => (group === background ? "49" : group)).join(";")}m`);
	return Bun.stripANSI(body) === "" ? [] : [{ t: body }];
}

type DiffRows = { rawDiff: string; rows: readonly { kind: string }[] };

export const Delta = {
	/**
	 * Spans for each source row of one file's diff, colored by the installed `delta`
	 * with the user's Git configuration. `--color-only` keeps one output line per
	 * input line; line numbers are forced off so the overlay's gutter stays the only one.
	 * Undefined when Delta fails or its rows cannot be matched to the diff.
	 */
	rows(file: DiffRows, cwd: string): (Line | undefined)[] | undefined {
		const config = [process.env.GIT_CONFIG_PARAMETERS, "'delta.line-numbers=false'", "'delta.side-by-side=false'"];
		const result = spawnSync("delta", ["--color-only", "--paging=never", "--detect-dark-light=never"], {
			cwd,
			input: file.rawDiff,
			encoding: "utf8",
			timeout: 10_000,
			maxBuffer: 64 * 1024 * 1024,
			env: { ...process.env, GIT_CONFIG_PARAMETERS: config.filter(Boolean).join(" ") },
		});
		if (result.error || result.status !== 0) return undefined;
		// The frozen per-file diff may lack the final newline Delta's output ends with.
		const lines = (text: string) => (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
		const input = lines(file.rawDiff);
		const output = lines(result.stdout);
		if (output.length !== input.length) return undefined;
		const rows: (Line | undefined)[] = [];
		let inHunk = false;
		input.forEach((line, index) => {
			if (line.startsWith("@@")) inHunk = true;
			else if (inHunk && /^[ +-]/.test(line)) rows.push(row(output[index]!));
			else if (!line.startsWith("\\")) inHunk = false;
		});
		const sourceRows = file.rows.filter(entry => entry.kind === "context" || entry.kind === "added" || entry.kind === "removed").length;
		return rows.length === sourceRows ? rows : undefined;
	},
};
