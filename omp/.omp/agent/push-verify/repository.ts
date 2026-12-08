import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Checkout = { top: string; ledger: string };
export type Snapshot = { tree: string; optionalPaths: string[] };
const objectId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const sourceFile = /\.(tsx?|jsx?|mjs|cjs|json|sql|prisma|ya?ml)$/i;

function git(dir: string, args: readonly string[], index?: string): Promise<string | undefined> {
  const { promise, resolve } = Promise.withResolvers<string | undefined>();
  const env = index === undefined ? process.env : { ...process.env, GIT_INDEX_FILE: index };
  execFile("git", ["--no-pager", "-C", dir, ...args], { encoding: "utf8", timeout: 10_000, env }, (error, stdout) =>
    resolve(error ? undefined : stdout.replace(/\n$/, "")),
  );
  return promise;
}

export async function checkoutOf(cwd: string): Promise<Checkout | undefined> {
  const [paths, remoteUrls] = await Promise.all([
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"]),
    git(cwd, ["config", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"]),
  ]);
  if (!paths || !remoteUrls?.split("\n").some(line => line.slice(line.indexOf(" ") + 1).includes("codenta-ai/codenta-web"))) return undefined;
  const [common, top] = paths.split("\n", 2);
  if (top) return { top, ledger: join(common, "codenta-push-verify") };
}

export async function snapshotOf({ top }: Checkout): Promise<Snapshot | undefined> {
  const [index, untracked] = await Promise.all([
    git(top, ["rev-parse", "--path-format=absolute", "--git-path", "index"]),
    git(top, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  if (index === undefined || untracked === undefined) return undefined;
  const scratch = await mkdtemp(join(tmpdir(), "codenta-push-verify-"));
  const copy = join(scratch, "index");
  try {
    await copyFile(index, copy);
    if (await git(top, ["add", "-A"], copy) === undefined) return undefined;
    const tree = await git(top, ["write-tree"], copy);
    if (tree && objectId.test(tree)) return { tree, optionalPaths: untracked.split("\0").filter(path => path && !sourceFile.test(path)) };
  } catch {
    return undefined;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function recordVerification({ ledger }: Checkout, { tree, optionalPaths }: Snapshot): Promise<void> {
  await mkdir(ledger, { recursive: true });
  if (optionalPaths.length > 0) {
    const directory = join(ledger, "untracked", tree);
    const paths = optionalPaths.join("\0");
    const profile = createHash("sha256").update(paths).digest("hex");
    await mkdir(directory, { recursive: true });
    const scratch = await mkdtemp(join(directory, "tmp-"));
    try {
      await writeFile(join(scratch, "paths"), paths);
      await rename(join(scratch, "paths"), join(directory, profile));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  await appendFile(join(ledger, "verified"), `${tree}\n`);
}

export async function unverifiedTrees({ top, ledger }: Checkout, trees: readonly string[]): Promise<string[]> {
  const contents = await readFile(join(ledger, "verified"), "utf8").catch(() => "");
  const verified = new Set(contents.split("\n").filter(tree => objectId.test(tree)));
  const unchecked = new Set(trees.filter(tree => !verified.has(tree)));
  if (!unchecked.size) return [];
  const allowances = join(ledger, "untracked");
  const snapshots = await readdir(allowances).catch(() => []);
  for (const tree of snapshots) {
    if (!verified.has(tree)) continue;
    const directory = join(allowances, tree);
    const profiles = await readdir(directory).catch(() => []);
    for (const target of unchecked) {
      const changes = await git(top, ["diff", "-z", "--no-renames", "--name-status", tree, target]);
      if (!changes) continue;
      const fields = changes.split("\0");
      const missing = fields.filter((_, i) => i % 2 === 1);
      if (fields.some((field, i) => i < fields.length - 1 && i % 2 === 0 && field !== "D") || missing.some(path => sourceFile.test(path))) continue;
      for (const profile of profiles) {
        if (profile.length !== 64 || !objectId.test(profile)) continue;
        const paths = await readFile(join(directory, profile), "utf8").catch(() => "");
        const allowed = new Set(paths.split("\0"));
        if (missing.every(path => allowed.has(path))) {
          unchecked.delete(target);
          break;
        }
      }
    }
    if (!unchecked.size) break;
  }
  return [...unchecked];
}

export async function stackTrees({ top }: Checkout): Promise<string[] | undefined> {
  const [defaultRef, branches] = await Promise.all([
    git(top, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]),
    git(top, ["for-each-ref", "--format=%(refname:strip=2)%09%(upstream)%09%(upstream:track)%09%(tree)", "refs/heads"]),
  ]);
  if (branches === undefined) return undefined;
  const defaultBranch = defaultRef?.replace(/^refs\/remotes\/origin\//, "");
  const trees = [];
  for (const line of branches.split("\n")) {
    if (!line) continue;
    const [branch, upstream, state, tree] = line.split("\t");
    if (state.startsWith("[ahead ") || (branch !== defaultBranch && (state === "[gone]" || !upstream))) {
      if (!objectId.test(tree)) return undefined;
      trees.push(tree);
    }
  }
  if (trees.length) return trees;
  const head = await git(top, ["rev-parse", "--verify", "HEAD^{tree}"]);
  if (head && objectId.test(head)) return [head];
}

export async function gitPushTrees({ top }: Checkout, args: readonly string[], configuration: readonly string[]): Promise<string[] | undefined> {
  const config = (...keys: string[]) => git(top, [...configuration, "config", ...keys]);
  let remote: string | undefined;
  const positional = [];
  let all = false;
  let tags = false;
  let mirror = false;
  let deletion = false;
  let parseOptions = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (parseOptions && arg === "--") parseOptions = false;
    else if (!parseOptions || !arg.startsWith("-")) positional.push(arg);
    else if (arg === "--repo") remote = args[++i];
    else if (arg.startsWith("--repo=")) remote = arg.slice("--repo=".length);
    else if (["--receive-pack", "--exec", "--push-option"].includes(arg)) i++;
    else if (arg === "--all" || arg === "--branches") all = true;
    else if (arg === "--mirror") mirror = true;
    else if (arg === "--tags") tags = true;
    else if (arg === "--delete") deletion = true;
    else if (/^-[^-]/.test(arg)) {
      const [flags, pushOption] = arg.slice(1).split(/o(.*)/s);
      if (pushOption === "") i++;
      if (flags.includes("d")) deletion = true;
    }
  }
  remote = positional.shift() ?? remote;
  if (!remote) {
    const branch = await git(top, ["symbolic-ref", "--short", "-q", "HEAD"]);
    remote = (branch && await config("--get", `branch.${branch}.pushRemote`)) ||
      await config("--get", "remote.pushDefault") ||
      (branch && await config("--get", `branch.${branch}.remote`)) || "origin";
  }

  const specs = deletion ? [] : positional;
  if (!deletion && specs.length === 0 && !all && !tags && !mirror) {
    const configured = await config("--get-all", `remote.${remote}.push`);
    if (configured) specs.push(...configured.split("\n"));
    else all = (await config("--get", "push.default")) === "matching";
  }
  if (!deletion && !mirror) mirror = (await config("--bool", "--get", `remote.${remote}.mirror`)) === "true";

  const sources = new Set<string>();
  const patterns = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i].replace(/^\+/, "");
    if (!spec || spec === ":") all = true;
    else if (spec === "tag" && i + 1 < specs.length) sources.add(`refs/tags/${specs[++i]}`);
    else {
      const source = spec.split(":", 1)[0];
      if (source.includes("*")) patterns.push(source);
      else if (source) sources.add(source);
    }
  }
  if (all || tags || mirror || patterns.length) {
    const refs = await git(top, ["for-each-ref", "--format=%(refname)", ...(mirror ? ["refs"] : ["refs/heads", "refs/tags"])]);
    if (refs === undefined) return undefined;
    const names = refs.split("\n").filter(Boolean);
    for (const pattern of patterns) {
      const matcher = new RegExp(`^${pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
      const matches = names.filter(name => matcher.test(name));
      if (!matches.length) return undefined;
      for (const name of matches) sources.add(name);
    }
    for (const name of names) {
      if (mirror || (all && name.startsWith("refs/heads/")) || (tags && name.startsWith("refs/tags/"))) sources.add(name);
    }
  }
  if (!sources.size) sources.add("HEAD");
  const trees = await Promise.all([...sources].map(ref => git(top, ["rev-parse", "--verify", "--end-of-options", `${ref}^{tree}`])));
  if (trees.every((tree): tree is string => tree !== undefined && objectId.test(tree))) return trees;
}
