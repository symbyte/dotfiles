import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { addedInFile, captureFile } from "../../session-baseline/baseline.ts";
import { testSession } from "../../session-baseline/test/extension-session.ts";
import { effectScanner } from "../lint.ts";

const effect = (body: string) => `import { useEffect } from "react";\nexport const C = () => {\n  useEffect(() => { ${body}; }, []);\n  return null;\n};\n`;
const plain = 'export const D = () => null;\n';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "react-effect-ban-test-"));
	dirs.push(dir);
	return dir;
};

const git = (root: string, ...args: string[]): void => {
	const run = Bun.spawnSync(["git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
	if (run.exitCode !== 0) throw new Error(run.stderr.toString());
};

type Files = Readonly<Record<string, string>>;

const write = (root: string, files: Files): void => {
	for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
};

/** Commits `committed`, writes `uncommitted`, captures the baseline, applies `change`, and returns the excerpts reported. */
const reported = async (committed: Files, uncommitted: Files, change: (root: string) => void, afterWrite?: (root: string) => void): Promise<string[]> => {
	const root = tempDir();
	git(root, "init", "-q");
	write(root, committed);
	git(root, "add", ".");
	git(root, "commit", "-q", "--allow-empty", "-m", "start");
	write(root, uncommitted);
	const session = testSession(root, effectScanner);
	await session.start();
	await session.call("bash", {});
	change(root);
	await session.result("bash");
	afterWrite?.(root);
	return (await session.added()).map(finding => `${relative(root, finding.path)}: ${finding.excerpt}`);
};

describe("effects the session found are left alone", () => {
	test.each([
		["an unrelated edit next to an existing effect", { "a.tsx": effect("one()") }, {}, (root: string) => write(root, { "a.tsx": `${effect("one()")}export const x = 1;\n` })],
		["reformatting an existing effect", { "a.tsx": effect("one()") }, {}, (root: string) => write(root, { "a.tsx": effect("one()").replace("() => {", "() =>\n    {") })],
		["moving an effect to a new file", { "a.tsx": effect("one()") }, {}, (root: string) => write(root, { "a.tsx": plain, "b.tsx": effect("one()") })],
		["renaming a file that holds an effect", { "a.tsx": effect("one()") }, {}, (root: string) => git(root, "mv", "a.tsx", "b.tsx")],
		["deleting an effect", { "a.tsx": effect("one()") }, {}, (root: string) => write(root, { "a.tsx": plain })],
		["an effect left uncommitted before the session", { "a.tsx": plain }, { "a.tsx": effect("one()") }, () => {}],
		["an untracked file with an effect before the session", {}, { "new.tsx": effect("one()") }, () => {}],
		["committing an effect that was uncommitted before the session", { "a.tsx": plain }, { "a.tsx": effect("one()") }, (root: string) => git(root, "commit", "-q", "-am", "x")],
	])("%s", async (_case, committed, uncommitted, change) => {
		expect(await reported(committed, uncommitted, change)).toEqual([]);
	});
});

describe("effects the session writes are reported", () => {
	test.each([
		["a new effect in an existing file", { "a.tsx": plain }, (root: string) => write(root, { "a.tsx": effect("two()") })],
		["a new file with an effect", { "a.tsx": plain }, (root: string) => write(root, { "b.tsx": effect("two()") })],
		["a copy of an existing effect", { "a.tsx": effect("one()") }, (root: string) => write(root, { "b.tsx": effect("one()") })],
		["rewriting an existing effect", { "a.tsx": effect("one()") }, (root: string) => write(root, { "a.tsx": effect("two()") })],
		["an effect in a deleted-then-recreated file", { "a.tsx": plain }, (root: string) => {
			unlinkSync(join(root, "a.tsx"));
			write(root, { "a.tsx": effect("two()") });
		}],
	])("%s", async (_case, committed, change) => {
		expect(await reported(committed, {}, change)).toHaveLength(1);
	});

	test("an effect committed during the session", async () => {
		const found = await reported({ "a.tsx": plain }, {}, root => write(root, { "a.tsx": effect("two()") }), root => git(root, "commit", "-q", "-am", "x"));
		expect(found).toHaveLength(1);
	});

	test("swapping an existing effect for a new one reports the new one", async () => {
		const found = await reported({ "a.tsx": effect("one()") }, {}, root => write(root, { "a.tsx": effect("two()") }));
		expect(found).toEqual(["a.tsx: useEffect(() => { two(); }, [])"]);
	});

	test("holding the React module as a value in an existing file", async () => {
		const found = await reported({ "a.tsx": plain }, {}, root => write(root, { "a.tsx": `import * as React from "react";\n${plain}` }));
		expect(found).toEqual(["a.tsx: * as React"]);
	});

	test("in a repository with no commits yet", async () => {
		const root = tempDir();
		git(root, "init", "-q");
		write(root, { "a.tsx": effect("one()") });
		const session = testSession(root, effectScanner);
		await session.start();
		await session.call("bash", {});
		write(root, { "b.tsx": effect("two()") });
		await session.result("bash");
		expect((await session.added()).map(finding => relative(root, finding.path))).toEqual(["b.tsx"]);
	});
});

test("files outside a repository are compared with how the session found them", async () => {
	const file = join(tempDir(), "a.tsx");
	writeFileSync(file, effect("one()"));
	const before = await captureFile(effectScanner, file);
	writeFileSync(file, `${effect("one()")}${effect("two()").replace("import { useEffect } from \"react\";\n", "").replace("C", "E")}`);
	expect((await addedInFile(effectScanner, file, before)).map(finding => finding.excerpt)).toEqual(["useEffect(() => { two(); }, [])"]);
});
