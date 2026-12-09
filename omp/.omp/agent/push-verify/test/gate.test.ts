import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPushGate } from "../gate";

const verifyCommand = "pnpm run fix && pnpm run typecheck && pnpm run test";

let root: string;
let repo: string;

const git = (...args: string[]) => execFileSync("git", ["--no-pager", "-C", repo, ...args], { encoding: "utf8" }).trim();
const write = (path: string, content = "content\n") => writeFileSync(join(repo, path), content);
const commit = (path: string) => {
  git("add", "--", path);
  git("commit", "-qm", path);
};
const bash = (command = verifyCommand, toolCallId = "verification") => ({ toolName: "bash", toolCallId, input: { command } });
const cell = (code: string, language = "py") => ({ toolName: "eval", toolCallId: "verification", input: { code, language } });
const passing = { isError: false, details: { trace: { status: 0 } } };
const evalResult = (cmd: string, code: number, isError = code !== 0) => ({
  isError,
  details: { cells: [{ status: isError ? "error" : "complete", exitCode: isError ? 1 : 0, statusEvents: [{ op: "run", cmd, code }] }] },
});
const finish = async (gate = createPushGate()) => {
  await gate.toolCall(bash(), repo);
  await gate.toolResult({ ...bash(), ...passing });
  return gate;
};
const push = (gate = createPushGate(), command = "git push") => gate.toolCall(bash(command, "push"), repo);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "push-verify-test-"));
  repo = join(root, "checkout");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Push Gate Test");
  git("remote", "add", "origin", "git@example.invalid:codenta-ai/codenta-web.git");
  write("app.ts");
  commit("app.ts");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("reports the exact command and requires a finished foreground run in any Codenta checkout", async () => {
  const result = await push();
  expect(result?.block).toBe(true);
  expect(result?.reason).toContain(verifyCommand);
  expect(result?.reason).toContain("finished foreground run");
  expect(result?.reason).toMatch(/Name this refusal under \*\*Failed steps:\*\* in your final reply\.$/);
  git("remote", "set-url", "origin", "git@example.invalid:another/codenta-web.git");
  expect(await push()).toBeUndefined();
});

test("finds a Codenta push remote even when origin is a different repository", async () => {
  git("remote", "set-url", "origin", "git@example.invalid:another/codenta-web.git");
  git("remote", "set-url", "--add", "--push", "origin", "git@example.invalid:codenta-ai/codenta-web.git");
  expect((await push())?.block).toBe(true);
});

test.each([
  ["background status with output before the notice", { isError: false, details: { trace: { status: 0 }, async: { state: "running", jobId: "test", type: "bash" } }, content: [{ type: "text", text: "passed some steps\n[backgrounded as test]" }] }],
  ["foreground nonzero status", { isError: false, details: { exitCode: 4, trace: { status: 4 } } }],
  ["foreground tool error", { isError: true, details: { exitCode: 0 } }],
])("does not grant a pass for %s", async (_, result) => {
  const gate = createPushGate();
  await gate.toolCall(bash(), repo);
  await gate.toolResult({ ...bash(), ...result });
  expect((await push(gate))?.block).toBe(true);
});

test.each([
  ["exit code printed by a later command", `${verifyCommand}; echo 'exit $?'`],
  ["shell fallback masks failure", `${verifyCommand} || true`],
  ["search for the command as text", `rg '${verifyCommand}' somewhere`],
  ["another package script", `${verifyCommand}:commit-scopes`],
  ["filtered test run", `${verifyCommand} --filter x`],
  ["pipe can mask failure", `${verifyCommand} | tail -3`],
  ["substitution in an output redirect", `${verifyCommand} > $(echo log)`],
])("does not grant a pass for %s", async (_, command) => {
  const gate = createPushGate();
  await gate.toolCall(bash(command), repo);
  await gate.toolResult({ ...bash(command), ...passing });
  expect((await push(gate))?.block).toBe(true);
});

test.each([
  ["exact", verifyCommand],
  ["leading directory and environment, with output redirects", `cd ./checkout && export CI=1 && set -o pipefail; ${verifyCommand} > ../output 2>&1`],
  ["redirects on a grouped chain", `(${verifyCommand}) &> ../output`],
])("grants a foreground shell pass: %s", async (_, command) => {
  const gate = createPushGate();
  await gate.toolCall(bash(command), command.startsWith("cd") ? root : repo);
  await gate.toolResult({ ...bash(command), ...passing });
  expect(await push(gate)).toBeUndefined();
});

test.each([
  ["Python", `sh("cd ./checkout && ${verifyCommand}", timeout=2400)`, "py"],
  ["JavaScript", `await sh("cd ./checkout && ${verifyCommand}", 2400)`, "js"],
])("grants a pass for one %s shell call with a relative cd at the start of the string", async (_, code, language) => {
  const gate = createPushGate();
  const event = cell(code, language);
  await gate.toolCall(event, root);
  await gate.toolResult({ ...event, ...evalResult(`cd ./checkout && ${verifyCommand}`, 0) });
  expect(await push(gate)).toBeUndefined();
});

test.each([
  ["caught shell error", `try:\n    sh("${verifyCommand}")\nexcept Exception:\n    print("FAIL")`, 7, false],
  ["uncaught shell error", `sh("${verifyCommand}")`, 7, true],
  ["multiple calls", `sh("${verifyCommand}"); sh("true")`, 0, false],
])("does not grant an eval pass for %s", async (_, code, exitCode, isError) => {
  const gate = createPushGate();
  const event = cell(code);
  await gate.toolCall(event, repo);
  await gate.toolResult({ ...event, ...evalResult(verifyCommand, exitCode, isError) });
  expect((await push(gate))?.block).toBe(true);
});

test.each([
  "git --no-pager push",
  "git -c push.default=current push",
  "git --no-pager -C ./checkout push",
  "gh stack submit",
  "gh stack sync",
  "gh stack push",
  "gt submit",
])("gates %s", async command => {
  const gate = createPushGate();
  const event = bash(command);
  expect((await gate.toolCall(event, command.includes(" -C ") ? root : repo))?.block).toBe(true);
});

test("gates a push inside an eval shell string with a relative cd", async () => {
  const result = await createPushGate().toolCall(cell('sh("cd ./checkout && git --no-pager push")'), root);
  expect(result?.block).toBe(true);
});

test("ignores commands that only print push text", async () => {
  expect(await push(createPushGate(), "printf 'git push'")).toBeUndefined();
  expect(await createPushGate().toolCall(cell('print("git push")'), repo)).toBeUndefined();
});

test("requires each explicit refspec's source tree, even when HEAD already passed", async () => {
  const gate = await finish();
  git("switch", "-qc", "other");
  write("app.ts", "different\n");
  commit("app.ts");
  git("switch", "-q", "main");
  expect((await push(gate, "git push origin HEAD +refs/heads/other:other"))?.block).toBe(true);
  expect((await push(gate, "git push origin unknown:other"))?.block).toBe(true);
  git("switch", "-q", "other");
  await finish();
  expect(await push(gate, "git push origin HEAD +main:other")).toBeUndefined();
  git("switch", "-qc", "unverified-head");
  write("app.ts", "another change\n");
  commit("app.ts");
  expect(await push(gate, "git push origin other:other")).toBeUndefined();
  git("remote", "add", "backup", "git@example.invalid:codenta-ai/codenta-web.git");
  expect(await push(gate, "git push --repo unused backup other:other")).toBeUndefined();
  git("config", "remote.origin.push", "other:other");
  expect(await push(gate, "git push --repo origin")).toBeUndefined();
});

test.each(["gh stack submit", "gh stack sync", "gh stack push", "gt submit"])("checks branches ahead of upstream and unpublished non-default branches for %s", async command => {
  const gate = createPushGate();
  git("switch", "-qc", "current");
  write("app.ts", "current\n");
  commit("app.ts");
  await finish();
  git("switch", "-qc", "other");
  write("app.ts", "other\n");
  commit("app.ts");
  git("switch", "-q", "current");
  expect((await push(gate, command))?.block).toBe(true);
  git("config", "branch.other.remote", "origin");
  git("config", "branch.other.merge", "refs/heads/main");
  expect((await push(gate, command))?.block).toBe(true);
  git("switch", "-q", "other");
  await finish();
  expect(await push(gate, command)).toBeUndefined();
});

test("does not require the default branch without an upstream or a branch caught up to its upstream", async () => {
  git("branch", "published");
  git("branch", "--set-upstream-to=origin/main", "published");
  git("switch", "-qc", "feature");
  write("app.ts", "feature\n");
  commit("app.ts");
  const gate = await finish();
  expect(await push(gate, "gh stack submit")).toBeUndefined();
});

test("requires verified trees for all-branch, matching, and configured refspec pushes", async () => {
  const gate = await finish();
  git("switch", "-qc", "other");
  write("app.ts", "other\n");
  commit("app.ts");
  git("switch", "-q", "main");
  expect((await push(gate, "git push --all origin"))?.block).toBe(true);
  expect((await push(gate, "git push origin :"))?.block).toBe(true);
  expect((await push(gate, "git -c push.default=matching push"))?.block).toBe(true);
  expect((await push(gate, "git -c remote.origin.push=refs/heads/other:refs/heads/other push"))?.block).toBe(true);
  expect((await push(gate, "git push -ocommand=send origin other:other"))?.block).toBe(true);
  git("config", "remote.origin.push", "refs/heads/other:refs/heads/other");
  expect((await push(gate))?.block).toBe(true);
});

test("shares verification across agent instances and linked worktrees", async () => {
  await finish();
  expect(await push()).toBeUndefined();
  const worktree = join(root, "linked");
  git("worktree", "add", "-qb", "linked", worktree);
  expect(await createPushGate().toolCall(bash("git push"), worktree)).toBeUndefined();
});

test("does not grant a pass when HEAD contents change during the command", async () => {
  const gate = createPushGate();
  await gate.toolCall(bash(), repo);
  write("app.ts", "parallel change\n");
  commit("app.ts");
  await gate.toolResult({ ...bash(), ...passing });
  expect((await push(gate))?.block).toBe(true);
});

test("does not grant a pass if a tool result has no matching tool call", async () => {
  const gate = createPushGate();
  await gate.toolCall(bash(verifyCommand, "different-call"), repo);
  await gate.toolResult({ ...bash(), ...passing });
  expect((await push(gate))?.block).toBe(true);
});

test.each(["ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "sql", "prisma", "yml", "yaml"])("does not let a verified but uncommitted .%s file fall out of the push", async extension => {
  write(`left-out.${extension}`);
  await finish();
  expect((await push())?.block).toBe(true);
  commit(`left-out.${extension}`);
  expect(await push()).toBeUndefined();
});

test("allows benign untracked files to be absent from the pushed tree, even across sessions", async () => {
  write(" notes.md");
  write("draft.txt");
  await finish();
  expect(await push()).toBeUndefined();
  commit("draft.txt");
  expect(await push()).toBeUndefined();
  write("app.ts", "not verified\n");
  commit("app.ts");
  expect((await push())?.block).toBe(true);
});
