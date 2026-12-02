import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// Trial of the anti-slop rules on code the agent writes: after each edit or
// write, lint the touched source files, report only lines the branch adds, and
// log every finding so the rules' value can be judged later. The same config
// also enforces permanent bans from AGENTS.md; those findings get a stricter
// instruction because, unlike a trial rule, a ban is never wrong for the code.

const checker = join(homedir(), ".omp", "agent", "anti-slop", "anti-slop-diff.mjs");
const sourceFile = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
const internalUrl = /^[a-z][a-z0-9+.-]*:\/\//i;

// Rules in oxlintrc.json that enforce the React effects ban in AGENTS.md.
const banRules: Record<string, true> = {
	"eslint(no-restricted-imports)": true,
	"eslint(no-restricted-properties)": true,
};

const trialGuidance =
	"The anti-slop trial rules (personal, not this repository's lint) flagged lines you added:";
const trialInstruction =
	"Fix these in the code you wrote. If a finding is wrong for this code, leave it and say why in your reply. Never add disable comments, extra type assertions or `unknown` widening to silence one.";
const banGuidance = "A permanent ban from the user's AGENTS.md flagged lines you added:";
const banInstruction =
	"Replace each of these with an alternative before you continue; one always exists, so do not stop to ask the user. A ban finding is never left in place with an explanation, never silenced with a disable comment, and never the subject of a request for an exception. Only if you have ruled out every alternative: remove the effect anyway, leave that piece unbuilt, finish the rest, and in your final reply say what the code needs and why each alternative fails.";

// anti-slop-diff prints one block per finding: `path:line:col  rule  message`,
// then indented `help:` lines.
const findingBlockStart = /\n(?=\S)/;
const findingRule = /:\d+:\d+ {2}(\S+) {2}/;

const feedback = (stdout: string): string => {
	const { ban, trial } = Object.groupBy(stdout.trim().split(findingBlockStart), block =>
		banRules[findingRule.exec(block)?.[1] ?? ""] === true ? "ban" : "trial",
	);
	return [
		ban && `${banGuidance}\n${ban.join("\n")}\n${banInstruction}`,
		trial && `${trialGuidance}\n${trial.join("\n")}\n${trialInstruction}`,
	]
		.filter((section): section is string => section !== undefined)
		.join("\n\n");
};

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
		if (run.status === 1) return { additionalContext: feedback(run.stdout) };
		if (run.status !== 0) pi.logger.warn("anti-slop check failed", { stderr: run.stderr });
	});
}
