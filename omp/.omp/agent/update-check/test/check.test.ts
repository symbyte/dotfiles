import { expect, test } from "bun:test";
import { checkUpdate, guardrailSuites, type SuiteResult } from "../check";

const agentDir = "/home/test user/.omp/agent";
const version = "19.4.9";
const passed: SuiteResult = { kind: "passed" };

test("an already checked version starts no suites and leaves the stamp alone", async () => {
	const unexpected = () => { throw new Error("An already checked version must not start work"); };
	await checkUpdate({
		version,
		lastVerified: "19.4.9\n",
		suites: guardrailSuites(agentDir),
		runSuite: unexpected,
		reportFailures: unexpected,
		writeStamp: unexpected,
	});
});

test("a new version runs every guardrail sequentially and stamps only after the last exits", async () => {
	const events: string[] = [];
	await checkUpdate({
		version,
		lastVerified: "19.4.8\n",
		suites: guardrailSuites(agentDir),
		async runSuite(suite, timeoutMs) {
			const cwd = suite.cwd.slice(agentDir.length + 1);
			const label = `${cwd}: ${suite.command.join(" ")}`;
			expect(timeoutMs).toBe(120_000);
			events.push(`start ${label}`);
			await Promise.resolve();
			events.push(`exit ${label}`);
			return passed;
		},
		reportFailures: () => { throw new Error("Successful suites must not alert the user"); },
		async writeStamp(contents) { events.push(`stamp ${contents}`); },
	});

	const commands = [
		"comment-policy: bun test",
		"react-effect-ban: bun test",
		"delegate-code: bun test",
		"session-baseline: bun test",
		"nested-agents-md: bun test",
		"push-verify: bun test",
		"extensions/delta-diffs: bun test test/cache.test.ts",
		`extensions/delta-diffs: omp --no-extensions --trusted-extension ${agentDir}/extensions/delta-diffs/test/verify.ts --no-session --no-skills --no-rules --no-context-files --no-lsp --no-title --mode rpc`,
	];
	expect(events).toEqual([...commands.flatMap(command => [`start ${command}`, `exit ${command}`]), "stamp 19.4.9\n"]);
});

test("a failing suite's name, rerun command, and captured output are reported before stamping", async () => {
	const events: unknown[] = [];
	await checkUpdate({
		version,
		lastVerified: null,
		suites: guardrailSuites(agentDir),
		async runSuite(suite) {
			return suite.name === "comment-policy"
				? { kind: "failed", reason: "exit code 1", stdout: "test output", stderr: "failure details" }
				: passed;
		},
		reportFailures(notice, failures) {
			events.push(notice, failures.map(failure => failure.result));
		},
		async writeStamp(contents) { events.push(contents); },
	});

	expect(events).toEqual([
		"omp 19.4.9 guardrail checks failed:\ncomment-policy (exit code 1): cd '/home/test user/.omp/agent/comment-policy' && bun test",
		[{ kind: "failed", reason: "exit code 1", stdout: "test output", stderr: "failure details" }],
		"19.4.9\n",
	]);
});

test("a timed-out suite is reported along with other failures without suppressing the stamp", async () => {
	const events: string[] = [];
	await checkUpdate({
		version,
		lastVerified: null,
		suites: guardrailSuites(agentDir),
		async runSuite(suite) {
			if (suite.name === "react-effect-ban") return { kind: "timed-out", stdout: "", stderr: "" };
			if (suite.name === "delta-diffs verify") return { kind: "failed", reason: "exit code 1", stdout: "", stderr: "" };
			return passed;
		},
		reportFailures(notice) { events.push(notice); },
		async writeStamp(contents) { events.push(contents); },
	});

	expect(events).toEqual([
		"omp 19.4.9 guardrail checks failed:\n"
			+ "react-effect-ban (timed out after 120 s): cd '/home/test user/.omp/agent/react-effect-ban' && bun test\n"
			+ `delta-diffs verify (exit code 1): cd '${agentDir}/extensions/delta-diffs' && omp --no-extensions --trusted-extension '${agentDir}/extensions/delta-diffs/test/verify.ts' --no-session --no-skills --no-rules --no-context-files --no-lsp --no-title --mode rpc </dev/null`,
		"19.4.9\n",
	]);
});

test("an interrupted run leaves the previous stamp so the next start retries", async () => {
	let stamp = "19.4.8\n";
	await expect(checkUpdate({
		version,
		lastVerified: stamp,
		suites: guardrailSuites(agentDir),
		async runSuite(suite) {
			if (suite.name === "session-baseline") throw new Error("interrupted");
			return passed;
		},
		reportFailures: () => { throw new Error("An incomplete run must not report a result"); },
		async writeStamp(contents) { stamp = contents; },
	})).rejects.toThrow("interrupted");

	expect(stamp).toBe("19.4.8\n");
});
