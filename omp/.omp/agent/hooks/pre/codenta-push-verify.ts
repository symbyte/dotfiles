import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// codenta-web's AGENTS.md says "Before pushing: Always run pnpm run fix && pnpm
// run typecheck && pnpm run test", and scored sessions kept pushing without it. A
// push from a codenta-web checkout (main or a worktree under it) is blocked until
// that command has passed in this session at the commit being pushed.

const repo = resolve(homedir(), "projects/codenta/codenta-web");
const verifyCommand = "pnpm run fix && pnpm run typecheck && pnpm run test";
const verify = /pnpm\s+(?:run\s+)?fix\b[\s\S]*pnpm\s+(?:run\s+)?typecheck\b[\s\S]*pnpm\s+(?:run\s+)?test\b/;
const push = /\bgit(?:\s+-C\s+("[^"]+"|'[^']+'|\S+))?\s+push\b/;
const cd = /(?:^|&&|;|\n|\()\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/g;

/** A shell word as a path: quotes stripped, a leading `~` expanded. */
const pathWord = (word: string): string => word.replace(/^(["'])(.*)\1$/, "$2").replace(/^~(?=\/|$)/, homedir());

const git = (dir: string, ...args: string[]): Promise<string | undefined> => {
	const { promise, resolve: done } = Promise.withResolvers<string | undefined>();
	execFile("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 10_000 }, (error, stdout) =>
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

/** `<toplevel>@<HEAD>` for a codenta-web checkout, or undefined outside one. */
const checkoutAt = async (dir: string): Promise<string | undefined> => {
	const top = await git(dir, "rev-parse", "--show-toplevel");
	if (top === undefined || (top !== repo && !top.startsWith(`${repo}/`))) return undefined;
	const head = await git(dir, "rev-parse", "HEAD");
	return head === undefined ? undefined : `${top}@${head}`;
};

const scriptOf = (toolName: string, input: Record<string, unknown>): string | undefined => {
	const script = toolName === "bash" ? input.command : toolName === "eval" ? input.code : undefined;
	return typeof script === "string" ? script : undefined;
};

export default function codentaPushVerify(pi: ExtensionAPI): void {
	const verified = new Set<string>();

	pi.on("tool_result", async (event, ctx) => {
		const script = event.isError ? undefined : scriptOf(event.toolName, event.input);
		const match = script === undefined ? null : verify.exec(script);
		if (script === undefined || match === null) return;
		const checkout = await checkoutAt(directoryOf(script, match.index, undefined, ctx.cwd));
		if (checkout !== undefined) verified.add(checkout);
	});

	pi.on("tool_call", async (event, ctx) => {
		const script = scriptOf(event.toolName, event.input);
		const match = script === undefined ? null : push.exec(script);
		if (script === undefined || match === null) return;
		const checkout = await checkoutAt(directoryOf(script, match.index, match[1], ctx.cwd));
		if (checkout === undefined || verified.has(checkout)) return;
		return {
			block: true,
			reason: `codenta-web requires \`${verifyCommand}\` to pass before every push, and it has not passed in this session at commit ${checkout.slice(-40, -32)}. Run it at this commit, then push.`,
		};
	});
}
