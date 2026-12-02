import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// Trial of the anti-slop rules on code the agent writes: after each edit or
// write, lint the touched source files, report only lines the branch adds, and
// log every finding so the rules' value can be judged later.

const checker = join(homedir(), ".omp", "agent", "anti-slop", "anti-slop-diff.mjs");
const sourceFile = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
const internalUrl = /^[a-z][a-z0-9+.-]*:\/\//i;

const guidance =
	"The anti-slop trial rules (personal, not this repository's lint) flagged lines you added:";
const instruction =
	"Fix these in the code you wrote. If a finding is wrong for this code, leave it and say why in your reply. Never add disable comments, extra type assertions or `unknown` widening to silence one.";

const editedPaths = (input: Record<string, unknown>): string[] => {
	const paths = Array.isArray(input.paths) ? input.paths : [input.path];
	return paths.filter((path): path is string => typeof path === "string");
};

const toAbsolute = (path: string, cwd: string): string => {
	const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
	return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
};

type CheckResult = { readonly status: number | null; readonly stdout: string; readonly stderr: string };

const runChecker = (files: readonly string[], cwd: string): Promise<CheckResult> => {
	const { promise, resolve: done } = Promise.withResolvers<CheckResult>();
	execFile("node", [checker, "--log", "hook", ...files], { cwd, encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
		const status = error === null ? 0 : typeof error.code === "number" ? error.code : null;
		done({ status, stdout, stderr: stderr || (error?.message ?? "") });
	});
	return promise;
};

export default function antiSlop(pi: ExtensionAPI): void {
	pi.on("tool_result", async (event, ctx) => {
		if (event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
		const files = editedPaths(event.input)
			.filter(path => sourceFile.test(path) && !internalUrl.test(path))
			.map(path => toAbsolute(path, ctx.cwd));
		if (files.length === 0) return;

		const run = await runChecker(files, ctx.cwd);
		if (run.status === 1) return { additionalContext: `${guidance}\n${run.stdout.trim()}\n${instruction}` };
		if (run.status !== 0) pi.logger.warn("anti-slop check failed", { stderr: run.stderr });
	});
}
