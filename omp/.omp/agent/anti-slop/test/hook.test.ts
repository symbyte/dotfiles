import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import antiSlop from "../../hooks/post/anti-slop.ts";

const file = "fixture.ts";
const first = 'Reflect.get({}, "first");';
const second = 'Reflect.get({}, "second");';
const rule = "anti-slop(no-reflect-get)";
const edit = { toolName: "edit", input: { path: file } };

type ToolEvent = { toolName: string; input: { path?: string; paths?: string[]; command?: string; reason?: string }; details?: object };
type ToolResult = { additionalContext: string } | undefined;
type Handler = (event: ToolEvent, ctx: { cwd: string }) => ToolResult | Promise<ToolResult>;
type LoggedFinding = { file: string; line: number; rule: string; snippet: string; source: string; fingerprint: string };
type Observation = { report?: string; log: LoggedFinding[] };

const driveHook = async (scenario: string): Promise<Observation[]> => {
  const cwd = process.cwd();
  const logPath = join(homedir(), ".omp", "agent", "anti-slop", "findings.jsonl");
  const handlers = new Map<string, Handler>();
  antiSlop({
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    logger: { warn: (message: string, details: { stderr: string }) => { throw new Error(`${message}: ${details.stderr}`); } },
  } as Parameters<typeof antiSlop>[0]);
  const observe = async (event: ToolEvent): Promise<Observation> => {
    const result = await handlers.get("tool_result")?.(event, { cwd });
    const log = existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    return { report: result?.additionalContext, log };
  };
  const write = (...lines: string[]) => writeFileSync(join(cwd, file), `${lines.join("\n")}\n`);
  const start = (kind: string) => handlers.get(kind)?.(edit, { cwd });
  await start("session_start");

  if (scenario !== "session") {
    write(first);
    const staged = await observe({ toolName: "ast_edit", input: { paths: [file] }, details: { applied: false, files: [file] } });
    write(second);
    const resolution = { action: "apply", reason: "apply the rewrite", sourceToolName: "ast_edit", sourceResultDetails: { applied: true, files: [file] } };
    const applied = await observe(scenario === "resolve" ? {
      toolName: "resolve", input: { reason: "apply the rewrite" }, details: resolution,
    } : {
      toolName: "bash", input: { command: "resolve apply the rewrite" }, details: {
        toolCommands: [{ tool: "resolve", mode: "execute", exitCode: 0, inner: resolution }],
      },
    });
    return [staged, applied];
  }
  write(first);
  const initial = await observe(edit);
  write("", first);
  const moved = await observe(edit);
  write("", first, second);
  const added = await observe(edit);
  await start("session_switch");
  const switched = await observe(edit);
  await start("session_start");
  return [initial, moved, added, switched, await observe(edit)];
};

const runScenario = (scenario: string): Observation[] => {
  const sandbox = mkdtempSync(join(tmpdir(), "anti-slop-hook-"));
  try {
    const cwd = join(sandbox, "repo");
    const trial = join(sandbox, ".omp", "agent", "anti-slop");
    mkdirSync(cwd);
    mkdirSync(trial, { recursive: true });
    symlinkSync(join(import.meta.dir, "..", "anti-slop-diff.mjs"), join(trial, "anti-slop-diff.mjs"));
    execFileSync("git", ["--no-pager", "init", "-q"], { cwd });
    return JSON.parse(execFileSync(process.execPath, [import.meta.path], {
      cwd, env: { ...process.env, HOME: sandbox, ANTI_SLOP_TEST_SCENARIO: scenario }, encoding: "utf8", timeout: 4_000,
    }));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
};

const scenario = process.env.ANTI_SLOP_TEST_SCENARIO;
if (scenario !== undefined) {
  console.log(JSON.stringify(await driveHook(scenario)));
} else {
  test("reports and logs a fingerprint once until the session changes", () => {
    const [initial, moved, added, switched, restarted] = runScenario("session");
    expect(initial.report).toContain(`${file}:1:1  ${rule}`);
    expect(initial.log).toEqual([expect.objectContaining({ file, line: 1, rule, snippet: first, source: "hook" })]);
    expect(moved.report).toBeUndefined();
    expect(moved.log).toEqual(initial.log);
    expect(added.report).toContain(`${file}:3:1  ${rule}`);
    expect(added.report).not.toContain(`${file}:2:1`);
    expect(added.log).toEqual([...initial.log, expect.objectContaining({ file, line: 3, snippet: second })]);
    expect(added.log[1].fingerprint).not.toBe(initial.log[0].fingerprint);
    expect(switched.report).toContain(`${file}:2:1  ${rule}`);
    expect(switched.report).toContain(`${file}:3:1  ${rule}`);
    expect(switched.log.slice(2).map(finding => finding.fingerprint)).toEqual(added.log.map(finding => finding.fingerprint));
    expect(restarted.report).toBe(switched.report);
    expect(restarted.log.slice(4).map(finding => finding.fingerprint)).toEqual(added.log.map(finding => finding.fingerprint));
  });

  test.each(["resolve", "bash"])("checks an AST edit only after it is applied through %s", scenario => {
    const [staged, applied] = runScenario(scenario);
    expect(staged.report).toBeUndefined();
    expect(staged.log).toEqual([]);
    expect(applied.report).toContain(`${file}:1:1  ${rule}`);
    expect(applied.log).toEqual([expect.objectContaining({ file, line: 1, snippet: second })]);
  });
}
