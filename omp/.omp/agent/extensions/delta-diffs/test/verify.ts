// Run with the installed host, not a second copy of its TUI/native modules. Discovery
// is off so this file and the auto-loaded extension share one module instance:
// omp --no-extensions --trusted-extension "$HOME/.omp/agent/extensions/delta-diffs/test/verify.ts" \
//   --no-session --no-skills --no-rules --no-context-files --no-lsp --no-title --mode rpc </dev/null
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
import { takeStartupComposerLease } from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
import { computed, jsx, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import deltaDiffs from "../index";
import { Delta } from "../delta";
import { setWritePatch } from "../tools";

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

export default async function verifyDeltaDiffs(): Promise<void> {
	const stdin = new PassThrough();
	beginStartupComposer({
		cache: false,
		driver: {
			stdin,
			stdout: Object.assign(new EventEmitter(), { columns: 80, rows: 24 }),
			events: new EventEmitter(),
			env: {},
			probeTimeoutMs: 1,
			sink: { write() {}, flush: () => Promise.resolve() },
		},
	});
	const lease = takeStartupComposerLease();
	assert.ok(lease);
	try {
		await lease.ready;
	} finally {
		lease.dispose();
		await lease.frame.shell.stop();
		lease.frame.shell.surface.dispose();
		stdin.destroy();
	}
	const env = staticEnvironment(currentTheme());
	const paint = (node: UiNode, width: number): readonly string[] => paintNode(env, node, width).rows;
	const plainOf = (rows: readonly string[]) => rows.map(row => Bun.stripANSI(row));
	const visible = async (patch: string, width: number, cwd = Delta.cwd) => {
		const rows = await Delta.render(patch, width, cwd);
		assert.ok(rows, `Delta must render an eligible patch at width ${width}`);
		return rows.filter(line => Bun.stripANSI(line).trim() !== "");
	};
	const contains = (rows: readonly string[], expected: readonly string[], message: string) => {
		for (const row of expected) assert.ok(rows.some(line => line.includes(row)), `${message}: ${JSON.stringify(row)}`);
	};
	const containsDelta = async (node: UiNode, width: number, patch: string, inner: number, message: string, cwd = Delta.cwd) => {
		const rows = await visible(patch, inner, cwd);
		contains(paint(node, width), rows, message);
	};

	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: Handler }>();
	deltaDiffs({
		setLabel() {},
		logger: { warn: (message: string, fields: { kind: string; role?: string }) => assert.fail(`${message}: ${JSON.stringify(fields)}`) },
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerCommand: (name: string, command: { handler: Handler }) => commands.set(name, command),
	} as never);
	const session = { mode: "tui", cwd: Delta.cwd, agent: { kind: "main" }, sessionManager: { getBranch: () => [] } };

	const oldText = "\tconst count = 1;\n";
	const newText = "\tconst count = 2;\n";
	const patch = Delta.snapshots(oldText, newText, "tabs.ts");
	const fallbackPatch = Delta.snapshots("native old\n", "native new\n", "native.ts").trimEnd();
	const fallbackNode = jsx("md", { text: `\`\`\`diff\n${fallbackPatch}\`\`\`` });
	const nativeRows = paint(fallbackNode, 80);
	await handlers.get("session_start")!({}, session);
	for (const width of [40, 80, 120, 180]) {
		const direct = spawnSync("delta", ["--paging=never", `--width=${width}`, "--line-fill-method=spaces", "--detect-dark-light=never"], {
			input: patch, cwd: Delta.cwd, encoding: "utf8", env: { ...process.env, COLUMNS: String(width) },
		});
		assert.equal(direct.status, 0, direct.stderr);
		const expected = direct.stdout.split("\n");
		if (expected.at(-1) === "") expected.pop();
		assert.deepEqual(await Delta.render(patch, width), expected.map(row => visibleWidth(row) > width ? truncate(row, width, "") : row));
	}
	const compact = Delta.compact(" 10|before\n+11|inserted\n 11|after\n\n-30|removed\n 31|kept", "file.ts");
	assert.match(compact, /@@ -10,2 \+10,3 @@/);
	assert.match(compact, /@@ -30,2 \+31,1 @@/);
	assert.match(Delta.compact("+1|new", "file.ts"), /@@ -0,0 \+1,1 @@/);
	assert.match(Delta.compact("-1|old", "file.ts"), /@@ -1,1 \+0,0 @@/);
	assert.match(Delta.snapshots(undefined, "", "empty.txt"), /new file mode/);
	assert.match(Delta.snapshots("", undefined, "empty.txt"), /deleted file mode/);
	assert.equal(Delta.snapshots("same", "same", "same.txt"), "");
	assert.match(Delta.snapshots("before", "after", "file.txt"), /\\ No newline at end of file/);
	assert.match(Delta.snapshots("same", "same", "new.ts", "old.ts"), /rename from old.ts\nrename to new.ts/);
	assert.match(Delta.snapshots("a\0b", "a\0c", "binary.bin"), /Binary files/);

	// Markdown: generic `md` nodes indent code by 2 plus any list/quote nesting;
	// assistant replies draw code rows at column 0 at every depth.
	const fenced = `\`\`\`diff\n${patch}\`\`\``;
	const sources = [
		{ text: `Before\n\n${fenced}\n\nAfter`, nesting: 0 },
		{ text: `- item\n\n  ${fenced.replaceAll("\n", "\n  ")}\n\nAfter`, nesting: 2 },
		{ text: `> ${fenced.replaceAll("\n", "\n> ")}\n\nAfter`, nesting: 2 },
	];
	const surfaces = [
		{ name: "md", node: (text: string) => jsx("md", { text }), indent: (nesting: number) => 2 + nesting },
		{ name: "reply", node: (text: string) => jsx("col", { role: "omp.assistant", children: [jsx("md", { text })] }), indent: () => 0 },
	];
	for (const surface of surfaces) for (const source of sources) for (const width of [40, 80, 120]) {
		const expected = await visible(patch.trimEnd(), width - surface.indent(source.nesting));
		const rendered = paint(surface.node(source.text), width);
		const plain = plainOf(rendered);
		assert.equal(plain.filter(row => /^[\s>│▏]*```(?:diff)?\s*$/.test(row)).length, 2, `${surface.name} at width ${width}, nesting ${source.nesting}: Delta rows must not duplicate Markdown fences`);
		assert.ok(rendered.every(row => visibleWidth(row) <= width), `${surface.name}: rows fit ${width}`);
		contains(rendered, expected, `${surface.name} must keep Delta's tabs and ANSI bytes`);
	}
	const quoted = paint(jsx("md", { text: `\`\`\`\`markdown\n${fenced}\n\`\`\`\`` }), 80);
	assert.ok(plainOf(quoted).some(row => row.includes("const count = 1;")), "fences quoted in other fences stay literal");
	assert.ok(!(await visible(patch, 78)).some(row => quoted.includes(row)), "quoted fences are not drawn by Delta");
	await containsDelta(jsx("md", { text: `Streaming\n\n\`\`\`diff\n${patch}`, stream: true }), 80, patch.trimEnd(), 78, "open fences are drawn while streaming");

	// Tool cards: the edit look frames content between its rails (width - 2); bash,
	// write and read cards keep one blank cell inside each rail (width - 4).
	const editNode = (term: Record<string, unknown>) =>
		jsx("tool", { name: "edit", role: "omp.tool.edit", status: "done", propKey: "edit-1", term: { look: "edit", ...term } });
	const card = (body: unknown[]) => ({ kind: "card", title: "Edit", path: "tabs.ts", icon: "edit", phase: "success", body });
	const compactDiff = "-1|\tconst count = 1;\n+1|\tconst count = 2;";
	const diagnostics = { messages: ["tabs.ts:1:1: warning: retained diagnostic"], summary: "1 warning", errored: false };
	const expectedEdit = await visible(Delta.compact(compactDiff, "tabs.ts"), 118);
	const edited = paint(editNode({ expanded: true, edit: { cards: [card([{ k: "diff", diff: compactDiff, path: "tabs.ts" }, { k: "diagnostics", diagnostics }])] } }), 120);
	assert.match(plainOf(edited).join("\n"), /retained diagnostic/);
	contains(edited, expectedEdit, "edit results keep Delta's bytes inside the card");
	assert.ok(!plainOf(edited).some(row => row.includes("·")), "native diff rows are replaced");
	const files = paint(editNode({ edit: { cards: [card([{ k: "files", files: [
		{ path: "tabs.ts", diff: compactDiff },
		{ path: "other.ts", error: "retained per-file error" },
	] }])] } }), 120);
	assert.match(plainOf(files).join("\n"), /retained per-file error/);
	assert.match(plainOf(files).join("\n"), /── tabs\.ts ──/);
	contains(files, expectedEdit, "multi-file previews are drawn by Delta");
	const long = Array.from({ length: 60 }, (_, index) => `+${index + 1}|line ${index + 1}`).join("\n");
	await visible(Delta.compact(long, "long.ts"), 118);
	const collapsed = plainOf(paint(editNode({ edit: { cards: [card([{ k: "diff", diff: long, path: "long.ts" }])] } }), 120));
	assert.ok(collapsed.some(row => /… \d+ more Delta rows \S?Ctrl\+O: Expand/.test(row)), "collapsed results keep a row limit");
	const preview = plainOf(paint(editNode({ edit: { cards: [card([{ k: "stream", diff: long, path: "long.ts" }])] } }), 120));
	assert.ok(preview.some(row => row.includes("… (content above)")) && preview.some(row => row.includes("line 60")), "previews show the tail");

	const bashNode = (text: string) => jsx("tool", {
		name: "bash", role: "omp.tool.bash", status: "done", propKey: "bash-1",
		term: { look: "bash", result: true, expanded: true, outcome: "success" },
		children: [jsx("col", { role: "omp.run", children: [jsx("ansi", { text, role: "omp.tool.bash.output" }, "output")] })],
	});
	for (const text of [
		patch.slice(0, patch.indexOf("+\tconst")),
		"diff --git a/a.bin b/a.bin\nindex 123..456 100644\nBinary files a/a.bin and b/a.bin differ\n",
		"diff --cc test.ts\nindex 123,456..789\n--- a/test.ts\n+++ b/test.ts\n@@@ -1,1 -1,1 +1,1 @@@\n--const old = 1;\n++const next = 2;\n",
		`Before output\n${patch}${Delta.snapshots("x\n", "y\n", "second.txt")}After output\n`,
	]) {
		await containsDelta(bashNode(text), 120, text, 116, "all patch formats must retain Delta's ANSI output");
	}
	// read's model-facing text carries hashline anchors (`12#ab:`).
	const anchored = patch.trimEnd().split("\n").map((line, index) => `${index + 1}#ab:${line}`).join("\n");
	const readNode = jsx("tool", {
		name: "read", role: "omp.tool.read", status: "done", propKey: "read-1",
		term: { look: "read", phase: "code", display: "change.patch", content: anchored, expanded: true },
	});
	await containsDelta(readNode, 120, patch.trimEnd(), 116, "read output drops line anchors and is drawn by Delta");

	const writeNode = (propKey: string, term: Record<string, unknown> = {}) => jsx("tool", {
		name: "write", role: "omp.tool.write", status: "done", propKey,
		term: { look: "write", path: "tabs.ts", expanded: true, ...term },
		children: [jsx("code", { text: newText, path: "tabs.ts", numbers: true, wrap: true }, "source")],
	});
	setWritePatch("write-1", { patch });
	await containsDelta(writeNode("write-1"), 120, patch, 116, "write snapshots are drawn by Delta");
	assert.ok(plainOf(paint(writeNode("unknown"), 120)).some(row => row.includes("const count = 2")), "writes without snapshots keep the native body");
	setWritePatch("write-1", undefined);

	// Extension handlers: write snapshots, persisted display metadata, /delta-refresh.
	const repo = mkdtempSync(join(tmpdir(), "omp-delta-verify-"));
	const previousCwd = Delta.cwd;
	const previousPath = process.env.PATH;
	try {
		const file = join(repo, "tabs.ts");
		writeFileSync(file, oldText);
		await handlers.get("tool_call")!({ toolName: "write", toolCallId: "write-2", input: { path: "tabs.ts", content: newText } }, { cwd: repo });
		await containsDelta(writeNode("write-2", { call: true }), 120, patch, 116, "write previews use the pre-write snapshot", repo);
		writeFileSync(file, newText);
		const result = await handlers.get("tool_result")!({ toolCallId: "write-2", isError: false, details: { kept: true } }, { cwd: repo }) as { details: { kept: boolean; deltaDiff: { patch: string } } };
		assert.equal(result.details.kept, true);
		assert.equal(result.details.deltaDiff.patch, patch, "write results persist their patch");
		await containsDelta(writeNode("write-2"), 120, patch, 116, "write results are drawn by Delta", repo);
		assert.equal(readFileSync(file, "utf8"), newText);

		const writePreview = (id: string) => writeNode(id, { call: true });
		const wrapped = "[tabs.ts#AbCd]";
		const wrappedPreview = writePreview("wrapped");
		await handlers.get("tool_call")!({ toolName: "write", toolCallId: "wrapped", input: { path: wrapped, content: oldText } }, { cwd: repo });
		await Delta.render(Delta.snapshots(newText, oldText, "tabs.ts"), 116, repo);
		await Delta.render(Delta.snapshots(undefined, oldText, wrapped), 116, repo);
		const wrappedRows = plainOf(paint(wrappedPreview, 120)).join("\n");
		const previews = new Map([[
			"hashline wrapper previews the real file's change",
			wrappedRows.includes("const count = 2") && wrappedRows.includes("const count = 1"),
		]]);
		for (const [name, target] of [
			["archive member", "package.zip:src/app.ts"],
			["SQLite row", "data.sqlite:users:42"],
			["hashline-wrapped archive member", "[package.zip:src/app.ts#ABCD]"],
		]) {
			const preview = writePreview(name);
			const native = paint(preview, 120);
			await handlers.get("tool_call")!({ toolName: "write", toolCallId: name, input: { path: target, content: newText } }, { cwd: repo });
			await Delta.render(Delta.snapshots(undefined, newText, target), 116, repo);
			previews.set(`${name} keeps its native write preview`, Bun.deepEquals(paint(preview, 120), native));
		}
		assert.deepEqual(Object.fromEntries(previews), {
			"hashline wrapper previews the real file's change": true,
			"archive member keeps its native write preview": true,
			"SQLite row keeps its native write preview": true,
			"hashline-wrapped archive member keeps its native write preview": true,
		});

		for (const args of [["init", "--quiet", repo], ["-C", repo, "config", "delta.side-by-side", "false"], ["-C", repo, "config", "delta.true-color", "always"], ["-C", repo, "config", "delta.plus-style", 'syntax "#123456"']]) {
			assert.equal(spawnSync("git", args).status, 0);
		}
		const node = editNode({ expanded: true, edit: { cards: [card([{ k: "diff", diff: compactDiff, path: "tabs.ts" }])] } });
		const rendered: () => readonly string[] = computed(() => paint(node, 120));
		assert.ok(!rendered().some(line => line.includes("48;2;18;52;86")));
		const notes: string[] = [];
		await commands.get("delta-refresh")!.handler("", { ...session, cwd: repo, ui: { notify: (text: string) => notes.push(text) } });
		assert.deepEqual(notes, ["Delta diff cache cleared"]);
		assert.ok(!rendered().some(line => line.includes("48;2;18;52;86")), "pending refresh keeps native edit rows");
		await visible(Delta.compact(compactDiff, "tabs.ts"), 118);
		assert.ok(rendered().some(line => line.includes("48;2;18;52;86")), "/delta-refresh repaints drawn blocks after Delta finishes");
		const custom = await visible(patch, 120);
		assert.ok(custom.some(line => line.includes("48;2;18;52;86")), "repository Delta colors must win");
		assert.ok(!custom.map(line => Bun.stripANSI(line)).some(line => line.includes("count = 1") && line.includes("count = 2")), "repository layout must win");
		await handlers.get("session_start")!({}, { ...session, cwd: repo });
		await handlers.get("session_start")!({}, { ...session, cwd: previousCwd, agent: { kind: "sub" } });
		const mainColors = await visible(patch, 120);
		assert.ok(mainColors.some(line => line.includes("48;2;18;52;86")), "a child in another checkout does not change how the main transcript renders");
		process.env.PATH = repo;
		assert.deepEqual(paint(fallbackNode, 80), nativeRows, "pending Delta renders keep native Markdown rows");
		const failingRender = Delta.render(fallbackPatch, 78);
		assert.ok(failingRender instanceof Promise, "the Markdown painter queues Delta while returning native rows");
		assert.equal(await failingRender, undefined);
		assert.deepEqual(paint(fallbackNode, 80), nativeRows, "failed Delta renders keep native Markdown rows");

		writeFileSync(join(repo, "delta"), "#!/bin/sh\nprintf started > delta-started\nexec /bin/sleep 5\n", { mode: 0o700 });
		const large = Array.from({ length: 1_000 }, (_, index) => `+${index + 1}|${"x".repeat(240)}`).join("\n");
		const largeNode = editNode({ edit: { cards: [card([{ k: "diff", diff: large, path: "large.ts" }])] } });
		const start = performance.now();
		const pendingRows = paint(largeNode, 120);
		const elapsed = performance.now() - start;
		assert.ok(elapsed < 50, `large edit paint took ${elapsed.toFixed(2)} ms`);
		const slow = Delta.render(Delta.compact(large, "large.ts"), 118);
		assert.ok(slow instanceof Promise);
		assert.equal(await slow, undefined);
		assert.equal(readFileSync(join(repo, "delta-started"), "utf8"), "started");
		assert.deepEqual(paint(largeNode, 120), pendingRows, "a timed-out delta keeps the original edit rows");
		console.log(`Large edit paint returned native rows in ${elapsed.toFixed(2)} ms while fake delta slept`);
	} finally {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		Delta.cwd = previousCwd;
		Delta.clear();
		rmSync(repo, { recursive: true, force: true });
	}

	// Reinstalling (an extension reload) wraps the host painters, not the previous wrappers.
	const resultNode = () => editNode({ expanded: true, edit: { cards: [card([{ k: "diff", diff: compactDiff, path: "tabs.ts" }])] } });
	await visible(Delta.compact(compactDiff, "tabs.ts"), 118);
	const before = paint(resultNode(), 120);
	await handlers.get("session_start")!({}, session);
	assert.deepEqual(paint(resultNode(), 120), before);
	console.log("Delta diff verification passed: byte parity, compact hunks, snapshots, Markdown, edit/multi-file/bash/read/write cards, row limits, write handlers, /delta-refresh, Git configuration, errors.");
}
