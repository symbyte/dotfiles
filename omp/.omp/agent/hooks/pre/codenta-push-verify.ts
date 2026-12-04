import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const repo = resolve(homedir(), "projects/codenta/codenta-web");
const verifyCommand = "pnpm run fix && pnpm run typecheck && pnpm run test";
const verify = /pnpm\s+(?:run\s+)?fix\b[\s\S]*pnpm\s+(?:run\s+)?typecheck\b[\s\S]*pnpm\s+(?:run\s+)?test\b/;
const push = /\bgit(?:\s+-C\s+("[^"]+"|'[^']+'|\S+))?\s+push\b/;
const cd = /(?:^|&&|;|\n|\()\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/g;

/** A shell word as a path: quotes stripped, a leading `~` expanded. */
const pathWord = (word: string): string => word.replace(/^(["'])(.*)\1$/, "$2").replace(/^~(?=\/|$)/, homedir());

const git = (dir: string, args: readonly string[], index?: string): Promise<string | undefined> => {
	const { promise, resolve: done } = Promise.withResolvers<string | undefined>();
	const env = index === undefined ? process.env : { ...process.env, GIT_INDEX_FILE: index };
	execFile("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 10_000, env }, (error, stdout) =>
		done(error ? undefined : stdout.trim()),
	);
	return promise;
};

/** The directory a shell snippet runs `git` in: `-C`, else the last `cd` before it, else the session cwd. */
const directoryOf = (script: string, at: number, gitDir: string | undefined, cwd: string): string => {
	const base = [...script.slice(0, at).matchAll(cd)].reduce((dir, match) => resolve(dir, pathWord(match[1])), cwd);
	if (gitDir === undefined) return base;
	const dir = pathWord(gitDir);
	return isAbsolute(dir) ? dir : resolve(base, dir);
};

/** The top level of a codenta-web checkout, or undefined outside one. */
const checkoutOf = async (dir: string): Promise<string | undefined> => {
	const top = await git(dir, ["rev-parse", "--show-toplevel"]);
	return top !== undefined && (top === repo || top.startsWith(`${repo}/`)) ? top : undefined;
};

type VerifiedContent = { readonly top: string; readonly tree: string; readonly untracked: ReadonlySet<string> };

const verifiedContentOf = async (top: string): Promise<VerifiedContent | undefined> => {
	const index = await git(top, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
	const untracked = await git(top, ["ls-files", "-z", "--others", "--exclude-standard"]);
	if (index === undefined || untracked === undefined) return undefined;
	const scratch = await mkdtemp(join(tmpdir(), "codenta-push-verify-"));
	const copy = join(scratch, "index");
	try {
		await copyFile(index, copy);
		const tree = (await git(top, ["add", "-A"], copy)) === undefined ? undefined : await git(top, ["write-tree"], copy);
		return tree === undefined ? undefined : { top, tree, untracked: new Set(untracked.split("\0").filter(path => path !== "")) };
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
};

const headMatchesBesidesUncommittedNewFiles = async ({ top, tree, untracked }: VerifiedContent, headTree: string): Promise<boolean> => {
	const diff = await git(top, ["diff", "-z", "--no-renames", "--name-status", tree, headTree]);
	if (diff === undefined) return false;
	const fields = diff.split("\0").filter(field => field !== "");
	for (let i = 0; i < fields.length; i += 2) if (fields[i] !== "D" || !untracked.has(fields[i + 1])) return false;
	return true;
};

const scriptOf = (toolName: string, input: Record<string, unknown>): string | undefined => {
	const script = toolName === "bash" ? input.command : toolName === "eval" ? input.code : undefined;
	return typeof script === "string" ? script : undefined;
};

export default function codentaPushVerify(pi: ExtensionAPI): void {
	const verified: VerifiedContent[] = [];

	pi.on("tool_result", async (event, ctx) => {
		const script = event.isError ? undefined : scriptOf(event.toolName, event.input);
		const match = script === undefined ? null : verify.exec(script);
		if (script === undefined || match === null) return;
		const top = await checkoutOf(directoryOf(script, match.index, undefined, ctx.cwd));
		const content = top === undefined ? undefined : await verifiedContentOf(top);
		if (content !== undefined) verified.push(content);
	});

	pi.on("tool_call", async (event, ctx) => {
		const script = scriptOf(event.toolName, event.input);
		const match = script === undefined ? null : push.exec(script);
		if (script === undefined || match === null) return;
		const top = await checkoutOf(directoryOf(script, match.index, match[1], ctx.cwd));
		if (top === undefined) return;
		const headTree = await git(top, ["rev-parse", "HEAD^{tree}"]);
		for (const content of verified) {
			if (headTree !== undefined && content.top === top && (await headMatchesBesidesUncommittedNewFiles(content, headTree))) return;
		}
		const head = await git(top, ["rev-parse", "--short", "HEAD"]);
		return {
			block: true,
			reason: `codenta-web requires \`${verifyCommand}\` to pass before every push, and it has not passed in this session on the content of commit ${head}. Run it on this content, then push.`,
		};
	});
}
