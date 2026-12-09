import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Finding, Scanner } from "../baseline.ts";
import { testSession } from "./extension-session.ts";

const comments: Scanner<Finding> = {
	isSource: path => path.endsWith(".ts"),
	scan: async sources =>
		sources.map(source =>
			source.text.split("\n").flatMap((line, index) => (line.includes("//") ? [{ kind: "comment", key: line.trim(), line: index + 1, column: 1, excerpt: line.trim() }] : [])),
		),
	movable: () => true,
	revises: (before, after) => before.key.split(" ")[1] === after.key.split(" ")[1],
};

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "session-baseline-upstream-test-"));
	dirs.push(dir);
	return dir;
};

const git = (root: string, ...args: string[]): void => {
	const run = Bun.spawnSync(["git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args]);
	if (run.exitCode !== 0) throw new Error(run.stderr.toString());
};

const identify = (root: string): void => {
	git(root, "config", "user.name", "t");
	git(root, "config", "user.email", "t@t");
};

const init = (root: string): void => {
	git(root, "init", "-q");
	identify(root);
};

const commit = (root: string, files: Readonly<Record<string, string>>, message: string): void => {
	for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
	git(root, "add", ".");
	git(root, "commit", "-q", "-m", message);
};

const remoteWithClones = (files: Readonly<Record<string, string>>) => {
	const remote = tempDir();
	git(remote, "init", "-q", "--bare");
	const seed = tempDir();
	git(seed, "init", "-q");
	commit(seed, files, "start");
	git(seed, "push", "-q", remote, "main");
	const clone = (): string => {
		const root = join(tempDir(), "clone");
		git(tempDir(), "clone", "-q", remote, root);
		identify(root);
		return root;
	};
	const teammate = clone();
	const push = (changes: Readonly<Record<string, string>>): void => {
		git(teammate, "pull", "-q", "--ff-only");
		commit(teammate, changes, "teammate");
		git(teammate, "push", "-q", "origin", "HEAD");
	};
	return { session: clone(), push };
};

type OwnWrite = (paths: readonly string[], apply: () => void) => Promise<void>;

const reported = async (root: string, change: (ownWrite: OwnWrite) => void | Promise<void>): Promise<string[]> => {
	const session = testSession(root, comments);
	await session.start();
	await change(async (paths, apply) => {
		await session.call("ast_edit", { paths });
		await session.result("ast_edit", { applied: false, files: paths });
		await session.call("resolve", { reason: "apply the session's rewrite" });
		apply();
		await session.result("resolve", { action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { applied: true, files: paths } });
	});
	return (await session.added()).map(finding => `${relative(root, finding.path)}: ${finding.excerpt}`);
};

describe("upstream commits brought in by another process are not the session's", () => {
	test("a fast-forward pull bringing comments reports nothing", async () => {
		const { session, push } = remoteWithClones({ "a.ts": "one\n" });
		const found = await reported(session, () => {
			push({ "a.ts": "one\n// theirs\n", "b.ts": "// new file\n" });
			git(session, "pull", "-q", "--ff-only");
		});
		expect(found).toEqual([]);
	});

	test("a session edit to a file the pull also touched reports only the session's comment", async () => {
		const { session, push } = remoteWithClones({ "a.ts": "one\n" });
		const found = await reported(session, async ownWrite => {
			push({ "a.ts": "one\n// theirs\n" });
			git(session, "pull", "-q", "--ff-only");
			await ownWrite(["a.ts"], () => appendFileSync(join(session, "a.ts"), "// mine\n"));
		});
		expect(found).toEqual(["a.ts: // mine"]);
	});

	test("a file left uncommitted before the session and pulled into with an autostash reports nothing", async () => {
		const { session, push } = remoteWithClones({ "a.ts": "one\ntwo\nthree\nfour\n" });
		writeFileSync(join(session, "a.ts"), "// found\none\ntwo\nthree\nfour\n");
		const found = await reported(session, () => {
			push({ "a.ts": "one\ntwo\nthree\nfour\n// theirs\n" });
			git(session, "pull", "-q", "--rebase", "--autostash");
		});
		expect(found).toEqual([]);
	});

	test("merging upstream main into a feature branch reports nothing", async () => {
		const { session, push } = remoteWithClones({ "a.ts": "one\n" });
		git(session, "checkout", "-q", "-b", "feature");
		commit(session, { "f.ts": "// feature work from before the session\n" }, "feature");
		const found = await reported(session, () => {
			push({ "a.ts": "one\n// theirs\n" });
			git(session, "fetch", "-q");
			git(session, "merge", "-q", "--no-edit", "origin/main");
		});
		expect(found).toEqual([]);
	});
});

describe("the session's own unpushed commits are still checked", () => {
	test("a local commit after a pull", async () => {
		const { session, push } = remoteWithClones({ "a.ts": "one\n" });
		const found = await reported(session, async ownWrite => {
			push({ "a.ts": "one\n// theirs\n" });
			git(session, "pull", "-q", "--ff-only");
			await ownWrite(["b.ts"], () => commit(session, { "b.ts": "// mine\n" }, "mine"));
		});
		expect(found).toEqual(["b.ts: // mine"]);
	});

	test("a local commit rebased onto upstream", async () => {
		const { session, push } = remoteWithClones({ "a.ts": "one\n" });
		const found = await reported(session, async ownWrite => {
			await ownWrite(["b.ts"], () => commit(session, { "b.ts": "// mine\n" }, "mine"));
			push({ "a.ts": "one\n// theirs\n" });
			git(session, "pull", "-q", "--rebase");
		});
		expect(found).toEqual(["b.ts: // mine"]);
	});

	test("a local commit merged with upstream", async () => {
		const { session, push } = remoteWithClones({ "a.ts": "one\n" });
		const found = await reported(session, async ownWrite => {
			await ownWrite(["b.ts"], () => commit(session, { "b.ts": "// mine\n" }, "mine"));
			push({ "a.ts": "one\n// theirs\n" });
			git(session, "pull", "-q", "--no-rebase", "--no-edit");
		});
		expect(found).toEqual(["b.ts: // mine"]);
	});
});

test("a session write committed without an upstream is checked", async () => {
	const root = tempDir();
	init(root);
	commit(root, { "a.ts": "one\n" }, "start");
	const found = await reported(root, ownWrite => ownWrite(["a.ts"], () => commit(root, { "a.ts": "one\n// later\n" }, "later")));
	expect(found).toEqual(["a.ts: // later"]);
});

describe("an edit of a finding the file had", () => {
	test("a revision is not reported, while a new finding beside it is", async () => {
		const root = tempDir();
		init(root);
		commit(root, { "a.ts": "// keeps the lock\none\n" }, "start");
		const found = await reported(root, ownWrite => ownWrite(["a.ts"], () => writeFileSync(join(root, "a.ts"), "// keeps the lock held\none\n// other\n")));
		expect(found).toEqual(["a.ts: // other"]);
	});

	test("a revision that lands in another file is reported", async () => {
		const root = tempDir();
		init(root);
		commit(root, { "a.ts": "// keeps the lock\none\n" }, "start");
		const found = await reported(root, ownWrite => ownWrite(["a.ts", "b.ts"], () => {
			writeFileSync(join(root, "a.ts"), "one\n");
			writeFileSync(join(root, "b.ts"), "// keeps the lock held\n");
		}));
		expect(found).toEqual(["b.ts: // keeps the lock held"]);
	});
});
