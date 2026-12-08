import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { editedPaths } from "../../session-baseline/tracker.ts";

// Trial of the anti-slop rules on code the agent writes: after each edit or
// write, lint the touched source files, report only lines the branch adds, and
// log every finding so the rules' value can be judged later.

const trialDirectory = join(homedir(), ".omp", "agent", "anti-slop");
const checker = join(trialDirectory, "anti-slop-diff.mjs");
const findingsLog = join(trialDirectory, "findings.jsonl");
const sourceFile = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

const guidance =
	"The anti-slop trial rules (personal, not this repository's lint) flagged lines you added:";
const instruction =
	"Fix these in the code you wrote. If a finding is wrong for this code, leave it and say why in your reply. Never add disable comments, extra type assertions or `unknown` widening to silence one.";

type Resolution = {
	readonly action: string;
	readonly sourceToolName: string;
	readonly sourceResultDetails?: { readonly applied: boolean; readonly files: string[] };
};
type ShellDetails = {
	readonly toolCommands?: readonly {
		readonly tool: string;
		readonly mode: string;
		readonly exitCode: number;
		readonly inner?: Resolution;
	}[];
};

const appliedAstPaths = (result: Resolution | undefined): string[] => {
	if (result?.action !== "apply" || result.sourceToolName !== "ast_edit" || !result.sourceResultDetails?.applied) return [];
	return editedPaths("ast_edit", { paths: result.sourceResultDetails.files });
};

const changedPaths = (event: ToolResultEvent): string[] => {
	if (event.toolName === "ast_edit") return [];
	if (event.toolName === "resolve") return appliedAstPaths(event.details as Resolution | undefined);
	if (event.toolName === "bash") {
		const commands = (event.details as ShellDetails | undefined)?.toolCommands;
		return commands?.flatMap(command =>
			command.tool === "resolve" && command.mode === "execute" && command.exitCode === 0 ? appliedAstPaths(command.inner) : []
		) ?? [];
	}
	return editedPaths(event.toolName, event.input);
};

const toAbsolute = (path: string, cwd: string): string => {
	const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
	return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
};

type CheckResult = { readonly status: number | null; readonly stdout: string; readonly stderr: string };
type CheckedFinding = { readonly entry: { readonly fingerprint: string }; readonly report: string };

const runChecker = (files: readonly string[], cwd: string): Promise<CheckResult> => {
	const { promise, resolve: done } = Promise.withResolvers<CheckResult>();
	execFile("node", [checker, "--json", ...files], { cwd, encoding: "utf8", timeout: 25_000 }, (error, stdout, stderr) => {
		const status = error === null ? 0 : typeof error.code === "number" ? error.code : null;
		done({ status, stdout, stderr: stderr || (error?.message ?? "") });
	});
	return promise;
};

export default function antiSlop(pi: ExtensionAPI): void {
	let seen = new Set<string>();
	const reset = () => { seen = new Set(); };
	pi.on("session_start", reset);
	pi.on("session_switch", reset);
	pi.on("tool_result", async (event, ctx) => {
		if (event.isError) return;
		const files = [...new Set(changedPaths(event).flatMap(path => sourceFile.test(path) ? [toAbsolute(path, ctx.cwd)] : []))];
		if (files.length === 0) return;

		const session = seen;
		const run = await runChecker(files, ctx.cwd);
		if (session !== seen || run.status === 0) return;
		if (run.status !== 1) {
			pi.logger.warn("anti-slop check failed", { stderr: run.stderr });
			return;
		}

		const findings: CheckedFinding[] = JSON.parse(run.stdout);
		const fresh = new Map<string, CheckedFinding>();
		for (const finding of findings) {
			const { fingerprint } = finding.entry;
			if (!session.has(fingerprint) && !fresh.has(fingerprint)) fresh.set(fingerprint, finding);
		}
		if (fresh.size === 0) return;

		const at = new Date().toISOString();
		const entries = [];
		const reports = [];
		for (const { entry, report } of fresh.values()) {
			entries.push(JSON.stringify({ at, source: "hook", ...entry }));
			reports.push(report);
		}
		appendFileSync(findingsLog, `${entries.join("\n")}\n`);
		for (const fingerprint of fresh.keys()) session.add(fingerprint);
		return { additionalContext: `${guidance}\n${reports.join("\n")}\n${instruction}` };
	});
}
