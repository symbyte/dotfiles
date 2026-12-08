import { VERSION, type ExtensionAPI, type ExtensionContext, type SessionStartEvent } from "@oh-my-pi/pi-coding-agent";
import { spawn } from "bun";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkUpdate, guardrailSuites, type GuardrailSuite, type SuiteResult } from "../update-check/check";

async function readStamp(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		return null;
	}
}

async function acquireLock(fd: number, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	const lock = spawn(["flock", "3"], { signal, stdio: ["ignore", "ignore", "pipe", fd] });
	const [code, stderr] = await Promise.all([lock.exited, new Response(lock.stderr).text()]);
	signal.throwIfAborted();
	if (code !== 0) throw new Error(stderr.trim() || `flock exited with code ${code}`);
}

async function runSuite(suite: GuardrailSuite, timeoutMs: number, signal: AbortSignal): Promise<SuiteResult> {
	signal.throwIfAborted();
	const [command, ...args] = suite.command;
	try {
		const child = spawn([command === "omp" ? process.execPath : command, ...args], {
			cwd: suite.cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const stop = () => {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) child.kill("SIGKILL");
			}
		};
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
		signal.addEventListener("abort", stop, { once: true });
		try {
			const [code, stdout, stderr] = await Promise.all([
				child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
			]);
			signal.throwIfAborted();
			if (timedOut) return { kind: "timed-out", stdout, stderr };
			if (code === 0) return { kind: "passed" };
			const reason = child.signalCode ? `signal ${child.signalCode}` : `exit code ${code}`;
			return { kind: "failed", reason, stdout, stderr };
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", stop);
		}
	} catch (error) {
		signal.throwIfAborted();
		return { kind: "failed", reason: String(error), stdout: "", stderr: "" };
	}
}

async function verifyUpdate(pi: ExtensionAPI, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	const agentDir = join(homedir(), ".omp", "agent");
	const checkDir = join(agentDir, "update-check");
	const stamp = join(checkDir, "last-verified");
	if ((await readStamp(stamp))?.trim() === VERSION || signal.aborted) return;

	await mkdir(checkDir, { recursive: true });
	const lock = await open(join(checkDir, "lock"), "a");
	try {
		await acquireLock(lock.fd, signal);
		await checkUpdate({
			version: VERSION,
			lastVerified: await readStamp(stamp),
			suites: guardrailSuites(agentDir),
			runSuite: (suite, timeoutMs) => runSuite(suite, timeoutMs, signal),
			reportFailures(notice, failures) {
				for (const { suite, result } of failures) {
					pi.logger.warn("OMP update guardrail suite failed", { version: VERSION, suite: suite.name, ...result });
				}
				ctx.ui.notify(notice, "error");
			},
			async writeStamp(contents) {
				const tempStamp = `${stamp}.tmp`;
				await writeFile(tempStamp, contents);
				await rename(tempStamp, stamp);
				pi.logger.info("OMP update guardrail check complete", { version: VERSION });
			},
		});
	} finally {
		await lock.close();
	}
}

export default function updateCheck(pi: ExtensionAPI): void {
	let active: AbortController | undefined;
	pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
		if (ctx.mode !== "tui" || ctx.agent.kind !== "main" || !ctx.hasUI || active) return;
		const controller = new AbortController();
		active = controller;
		void verifyUpdate(pi, ctx, controller.signal).catch(error => {
			if (controller.signal.aborted) return;
			pi.logger.warn("OMP update guardrail check did not complete", { version: VERSION, error: String(error) });
			ctx.ui.notify(`omp ${VERSION} guardrail check did not complete and will retry next start: ${error}`, "error");
		}).finally(() => { active = undefined; });
	});
	pi.on("session_shutdown", () => { active?.abort(); });
}
