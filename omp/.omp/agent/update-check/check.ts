import { join } from "node:path";

export type GuardrailSuite = {
	name: string;
	cwd: string;
	command: readonly [string, ...string[]];
	showStdinRedirect?: true;
};

export type SuiteResult =
	| { kind: "passed" }
	| { kind: "failed"; reason: string; stdout: string; stderr: string }
	| { kind: "timed-out"; stdout: string; stderr: string };

type Failure = { suite: GuardrailSuite; result: Exclude<SuiteResult, { kind: "passed" }> };

const timeoutMs = 120_000;

export function guardrailSuites(agentDir: string): GuardrailSuite[] {
	const deltaDir = join(agentDir, "extensions", "delta-diffs");
	return [
		...["comment-policy", "react-effect-ban", "delegate-code", "session-baseline", "nested-agents-md", "push-verify"]
			.map((name): GuardrailSuite => ({ name, cwd: join(agentDir, name), command: ["bun", "test"] })),
		{ name: "delta-diffs cache", cwd: deltaDir, command: ["bun", "test", "test/cache.test.ts"] },
		{
			name: "delta-diffs verify",
			cwd: deltaDir,
			command: [
				"omp", "--no-extensions", "--trusted-extension", join(deltaDir, "test", "verify.ts"),
				"--no-session", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title", "--mode", "rpc",
			],
			showStdinRedirect: true,
		},
	];
}

function quote(word: string): string {
	return /^[a-zA-Z0-9_./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function formatFailure({ suite, result }: Failure): string {
	const reason = result.kind === "timed-out" ? `timed out after ${timeoutMs / 1000} s` : result.reason;
	const redirect = suite.showStdinRedirect ? " </dev/null" : "";
	return `${suite.name} (${reason}): cd ${quote(suite.cwd)} && ${suite.command.map(quote).join(" ")}${redirect}`;
}

export async function checkUpdate(options: {
	version: string;
	lastVerified: string | null;
	suites: readonly GuardrailSuite[];
	runSuite: (suite: GuardrailSuite, timeoutMs: number) => Promise<SuiteResult>;
	reportFailures: (notice: string, failures: readonly Failure[]) => void;
	writeStamp: (contents: string) => Promise<void>;
}): Promise<void> {
	if (options.lastVerified?.trim() === options.version) return;

	const failures: Failure[] = [];
	for (const suite of options.suites) {
		const result = await options.runSuite(suite, timeoutMs);
		if (result.kind !== "passed") failures.push({ suite, result });
	}
	if (failures.length > 0) {
		const notice = [`omp ${options.version} guardrail checks failed:`, ...failures.map(formatFailure)].join("\n");
		options.reportFailures(notice, failures);
	}
	await options.writeStamp(`${options.version}\n`);
}
