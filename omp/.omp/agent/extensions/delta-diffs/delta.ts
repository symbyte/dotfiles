import { structuredPatchHunks } from "@oh-my-pi/pi-natives";
import { signal } from "@oh-my-pi/pi-tui";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { createDeltaCache, type DeltaRender } from "./render-cache";

export type Patch = { patch: string; cwd?: string };

// Painters run inside reactive computations; reading this in render() makes every
// Delta-drawn block repaint when the cache is cleared.
const generation = signal(0);
const cache = createDeltaCache(
	() => generation.set(generation() + 1),
	(line, width) => visibleWidth(line) > width ? truncate(line, width, "") : line,
);

function quotePath(path: string): string {
	return /[\s"\\\x00-\x1f]/.test(path) ? JSON.stringify(path) : path;
}

function headers(path: string, oldExists = true, newExists = true, sourcePath = path): string {
	const oldPath = quotePath(`a/${sourcePath}`);
	const newPath = quotePath(`b/${path}`);
	let text = `diff --git ${oldPath} ${newPath}\n`;
	if (!oldExists) text += "new file mode 100644\n";
	if (!newExists) text += "deleted file mode 100644\n";
	if (sourcePath !== path) text += `rename from ${quotePath(sourcePath)}\nrename to ${quotePath(path)}\n`;
	return `${text}--- ${oldExists ? oldPath : "/dev/null"}\n+++ ${newExists ? newPath : "/dev/null"}\n`;
}

function snapshots(oldText: string | undefined, newText: string | undefined, path: string, sourcePath = path): string {
	if (oldText === undefined && newText === undefined) return "";
	if (oldText === newText && sourcePath === path) return "";
	const header = headers(path, oldText !== undefined, newText !== undefined, sourcePath);
	if (oldText?.includes("\0") || newText?.includes("\0")) {
		return `${header}Binary files ${oldText === undefined ? "/dev/null" : quotePath(`a/${sourcePath}`)} and ${newText === undefined ? "/dev/null" : quotePath(`b/${path}`)} differ\n`;
	}
	const hunks = structuredPatchHunks(oldText ?? "", newText ?? "", 3);
	return header + hunks.map(hunk =>
		`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join("\n")}\n`,
	).join("");
}

function isPatch(text: string): boolean {
	return /^(?:diff --(?:git|cc|combined) .+|--- .+\r?\n\+\+\+ .+)/m.test(text);
}

function compact(diff: string, path: string): string {
	if (isPatch(diff)) return diff;
	if (/^@@ -\d/m.test(diff)) return headers(path) + diff + (diff.endsWith("\n") ? "" : "\n");
	let offset = 0;
	let oldStart = 0;
	let newStart = 0;
	let oldCount = 0;
	let newCount = 0;
	let rows: string[] = [];
	const hunks: string[] = [];
	const close = () => {
		if (!rows.length) return;
		const oldLine = oldCount === 0 ? Math.max(0, oldStart - 1) : oldStart;
		const newLine = newCount === 0 ? Math.max(0, newStart - 1) : newStart;
		hunks.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@\n${rows.join("\n")}\n`);
		offset += newCount - oldCount;
		rows = [];
		oldCount = newCount = 0;
	};
	for (const line of diff.split("\n")) {
		// Canonical compact rows retain the literal source after the first '|'.
		const match = /^([ +\-])\s*(\d+)\|(.*)$/.exec(line) ?? /^([ +\-])\s*(\d+) (.*)$/.exec(line);
		if (!match) {
			if (line === "\\ No newline at end of file" && rows.length) rows.push(line);
			else close();
			continue;
		}
		const [, sign, number, content] = match;
		const n = Number(number);
		if (!rows.length) {
			oldStart = sign === "+" ? n - offset : n;
			newStart = sign === "+" ? n : n + offset;
		}
		rows.push(`${sign}${content}`);
		if (sign !== "+") oldCount++;
		if (sign !== "-") newCount++;
	}
	close();
	return hunks.length ? headers(path) + hunks.join("") : "";
}

function render(patch: string, width: number, cwd = Delta.cwd): DeltaRender {
	generation();
	return cache.render(patch, width, cwd);
}

export const Delta = {
	cwd: process.cwd(),
	render,
	compact,
	snapshots,
	isPatch,
	clear: cache.clear,
};
