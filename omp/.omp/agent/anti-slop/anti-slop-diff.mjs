#!/usr/bin/env node
// Runs the vendored anti-slop rules only on lines the current branch adds, so a
// trial of the rules never asks for fixes to code that predates it.
//
// "Added" means added or rewritten relative to the merge-base with the remote's
// default branch, counting uncommitted and untracked files.
//
// Usage: anti-slop-diff [--base <ref>] [--log <source>] [file...]
//   No files: every changed source file in the repository of the cwd.
//   --log:    append each finding to findings.jsonl, tagged with <source>.
// Exit: 0 clean, 1 findings, 2 usage or tool failure.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const home = dirname(fileURLToPath(import.meta.url));
const oxlint = join(home, 'node_modules', '.bin', 'oxlint');
const config = join(home, 'oxlintrc.json');
// `home` resolves into the dotfiles checkout; keep collected data out of it.
const findingsLog = join(homedir(), '.omp', 'agent', 'anti-slop', 'findings.jsonl');
const sourceFile = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
const baseCandidates = ['origin/HEAD', 'origin/main', 'origin/master', '@{upstream}'];

const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

const tryGit = (cwd, args) => {
  try {
    return git(cwd, args).trim();
  } catch {
    return undefined;
  }
};

const parseArgs = (argv) => {
  const files = [];
  let base;
  let logSource;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base') base = argv[++i];
    else if (arg === '--log') logSource = argv[++i];
    else if (arg === '--json') json = true;
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    else files.push(resolve(arg));
  }
  if (base === '' || logSource === '') throw new Error('--base and --log need a value');
  return { files, base, logSource, json };
};

/** The commit the branch's own changes start from; undefined before the first commit. */
const resolveBase = (root, explicit) => {
  if (explicit) return tryGit(root, ['rev-parse', '--verify', `${explicit}^{commit}`]) ?? fail(`unknown ref ${explicit}`);
  if (tryGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']) === undefined) return undefined;
  for (const candidate of baseCandidates) {
    const mergeBase = tryGit(root, ['merge-base', 'HEAD', candidate]);
    if (mergeBase) return mergeBase;
  }
  return 'HEAD';
};

const fail = (message) => {
  throw new Error(message);
};

const changedFiles = (root, base) => {
  const tracked = base ? git(root, ['diff', '--name-only', '--diff-filter=AMR', base]).split('\n') : [];
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard']).split('\n');
  return [...tracked, ...untracked].filter((path) => sourceFile.test(path)).map((path) => join(root, path));
};

/** Line numbers (1-based) the working tree adds to `file` relative to `base`; `all` for a new file. */
const addedLines = (root, base, file) => {
  const path = relative(root, file);
  const known = base && tryGit(root, ['cat-file', '-e', `${base}:${path}`]) !== undefined;
  if (!known) return 'all';
  const lines = new Set();
  const diff = git(root, ['diff', '-U0', '--no-color', '--no-ext-diff', base, '--', path]);
  for (const match of diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    for (let line = start; line < start + count; line++) lines.add(line);
  }
  return lines;
};

const lint = (root, files) => {
  const run = spawnSync(oxlint, ['-c', config, '--disable-nested-config', '--format', 'json', ...files], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  if (run.status !== 0 && run.status !== 1) throw new Error(`oxlint exited ${run.status}: ${run.stderr.trim()}`);
  return JSON.parse(run.stdout).diagnostics;
};

const findingsFor = (root, base, files) => {
  const added = new Map(files.map((file) => [file, addedLines(root, base, file)]));
  const inScope = [...added].filter(([, lines]) => lines === 'all' || lines.size > 0).map(([file]) => file);
  if (inScope.length === 0) return [];
  return lint(root, inScope).flatMap((diagnostic) => {
    const file = resolve(root, diagnostic.filename);
    const label = diagnostic.labels[0]?.span;
    const lines = added.get(file);
    if (!label || !lines || (lines !== 'all' && !lines.has(label.line))) return [];
    return [{ root, file, line: label.line, column: label.column, rule: diagnostic.code, message: diagnostic.message, help: diagnostic.help }];
  });
};

const repoRoot = (path) => tryGit(statSync(path).isDirectory() ? path : dirname(path), ['rev-parse', '--show-toplevel']);

const logEntries = (findings) => {
  const fileLines = new Map();
  return findings.map((finding) => {
    if (!fileLines.has(finding.file)) fileLines.set(finding.file, readFileSync(finding.file, 'utf8').split('\n'));
    const snippet = fileLines.get(finding.file)[finding.line - 1]?.trim() ?? '';
    const fingerprint = createHash('sha1').update(`${finding.file}\0${finding.rule}\0${snippet}`).digest('hex').slice(0, 12);
    return { repo: finding.root, file: relative(finding.root, finding.file), line: finding.line, rule: finding.rule, message: finding.message, snippet, fingerprint };
  });
};

const format = (finding) => {
  const location = `${relative(process.cwd(), finding.file) || finding.file}:${finding.line}:${finding.column}`;
  return `${location}  ${finding.rule}  ${finding.message}${finding.help ? `\n    help: ${finding.help}` : ''}`;
};

const main = () => {
  const { files, base, logSource, json } = parseArgs(process.argv.slice(2));
  const byRoot = new Map();
  if (files.length === 0) {
    const root = repoRoot(process.cwd()) ?? fail('not inside a git repository');
    byRoot.set(root, changedFiles(root, resolveBase(root, base)));
  }
  for (const file of files.filter((path) => sourceFile.test(path) && existsSync(path))) {
    const root = repoRoot(file);
    if (root) byRoot.set(root, [...(byRoot.get(root) ?? []), file]);
  }
  const findings = [...byRoot].flatMap(([root, rootFiles]) => findingsFor(root, resolveBase(root, base), rootFiles));
  if (findings.length === 0) return 0;
  const entries = json || logSource ? logEntries(findings) : [];
  if (logSource) {
    const at = new Date().toISOString();
    appendFileSync(findingsLog, `${entries.map((entry) => JSON.stringify({ at, source: logSource, ...entry })).join('\n')}\n`);
  }
  const output = json
    ? JSON.stringify(findings.map((finding, index) => ({ entry: entries[index], report: format(finding) })))
    : findings.map(format).join('\n');
  process.stdout.write(`${output}\n`);
  return 1;
};

try {
  process.exitCode = main();
} catch (error) {
  process.stderr.write(`anti-slop-diff: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
