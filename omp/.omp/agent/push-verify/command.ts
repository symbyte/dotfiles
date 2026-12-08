import { homedir } from "node:os";
import { basename, resolve } from "node:path";

export const verifyCommand = "pnpm run fix && pnpm run typecheck && pnpm run test";

export type ToolInput = {
  toolName: string;
  input: { command?: unknown; code?: unknown; language?: unknown; async?: unknown; notify?: unknown; name?: unknown };
};

const word = String.raw`(?:'[^'\n]*'|"[^"$\\\x60\n]*"|[\w./~:+@%,=-])+`;
const prefix = new RegExp(String.raw`^(?:cd[ \t]+(${word})[ \t]*&&|export[ \t]+[A-Za-z_]\w*=(?:${word})?[ \t]*&&|set[ \t]+-o[ \t]+pipefail[ \t]*;)[ \t\n]*`);
const tests = verifyCommand.split(" && ").map(phase => phase.replaceAll(" ", "[ \\t]+")).join(String.raw`\s*&&\s*`);
const redirect = String.raw`(?:(?:[0-9]*>>?|&>>?)[ \t]*${word}|[0-9]*>&[ \t]*[0-9]+)`;
const verification = new RegExp(String.raw`^(?:${tests}|\(\s*${tests}\s*\)|\{\s+${tests}[ \t]*;\s*\})(?:[ \t]*${redirect})*$`);
const stringToken = String.raw`"(?:\\[^\n]|[^"\\\n])*"|'(?:\\[^\n]|[^'\\\n])*'|\x60(?:\\[^\n]|[^\x60\\\n])*\x60`;
const evalCall = new RegExp(String.raw`^(await\s+)?sh\(\s*(${stringToken})\s*(?:,\s*(?:(timeout)\s*=\s*)?\d+\s*)?,?\)$`);

function evalString(token: string): string | undefined {
  if (/\\(?!["'`\\])/.test(token) || (token.startsWith("`") && token.includes("${"))) return undefined;
  return token.slice(1, -1).replace(/\\(["'`\\])/g, "$1");
}

function pathIn(directory: string, path: string): string {
  return resolve(directory, path.replace(/^~(?=\/|$)/, homedir()));
}

function removeQuotes(path: string): string {
  return path.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double);
}

type ToolCommand = { kind: "bash"; script: string; foreground: boolean } | { kind: "eval"; script: string; javascript: boolean };

export function commandOf({ toolName, input }: ToolInput): ToolCommand | undefined {
  if (toolName === "bash" && typeof input.command === "string") {
    return { kind: "bash", script: input.command, foreground: !input.async && !input.notify && !input.name };
  }
  if (toolName === "eval" && typeof input.code === "string") {
    return { kind: "eval", script: input.code, javascript: input.language === "js" };
  }
}

export function verificationOf(tool: ToolCommand, cwd: string): { cwd: string; command: string } | undefined {
  let command: string | undefined;
  if (tool.kind === "bash" && tool.foreground) {
    command = tool.script;
  } else if (tool.kind === "eval") {
    const match = evalCall.exec(tool.script.trim());
    if (!match || (tool.javascript ? match[3] : match[1] || match[2].startsWith("`"))) return undefined;
    command = evalString(match[2]);
  }
  if (command === undefined) return undefined;
  let script = command.trim();
  for (let match = prefix.exec(script); match; match = prefix.exec(script)) {
    if (match[1]) cwd = pathIn(cwd, removeQuotes(match[1]));
    script = script.slice(match[0].length);
  }
  if (verification.test(script)) return { cwd, command };
}

type Push = { kind: "git"; cwd: string; args: string[]; configuration: string[] } | { kind: "stack"; cwd: string };
const shellTokens = /([\d]*(?:>>?|<)&?\d*|&>>?|&&|\|\||[\n;|&()])|((?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\;|&()<>])+)/g;

function* shellCommands(script: string): Generator<string[]> {
  let args: string[] = [];
  let skipFile = false;
  for (const [, operator, arg] of script.matchAll(shellTokens)) {
    if (operator && /[<>]/.test(operator)) {
      skipFile = !/\d$/.test(operator);
    } else if (operator) {
      if (args.length) yield args;
      args = [];
      skipFile = false;
    } else if (skipFile) {
      skipFile = false;
    } else {
      args.push(removeQuotes(arg).replace(/\\(.)/g, "$1"));
    }
  }
  if (args.length) yield args;
}

function* shellPushes(script: string, cwd: string): Generator<Push> {
  for (const args of shellCommands(script)) {
    let i = 0;
    while (/^(?:then|else|do|if|!|\{|command|exec|env|[A-Za-z_]\w*=.*)$/.test(args[i] ?? "")) i++;
    const executable = basename(args[i++] ?? "");
    if (executable === "cd" && args[i]) {
      cwd = pathIn(cwd, args[i] === "--" && args[i + 1] ? args[i + 1] : args[i]);
    } else if (executable === "git") {
      let directory = cwd;
      const configuration = [];
      while (args[i]?.startsWith("-")) {
        const option = args[i++];
        if (option === "-C") directory = pathIn(directory, args[i++] ?? "");
        else if (option.startsWith("-C")) directory = pathIn(directory, option.slice(2));
        else if (option === "-c" || option === "--config-env") configuration.push(option, args[i++] ?? "");
        else if (option.startsWith("-c")) configuration.push("-c", option.slice(2));
        else if (option.startsWith("--config-env=")) configuration.push(option);
        else if (["--git-dir", "--work-tree", "--namespace", "--super-prefix", "--exec-path", "--attr-source"].includes(option)) i++;
      }
      if (args[i] === "push") yield { kind: "git", cwd: directory, args: args.slice(i + 1), configuration };
    } else if ((executable === "gh" && args[i] === "stack" && /^(submit|sync|push)$/.test(args[i + 1] ?? "")) || (executable === "gt" && args[i] === "submit")) {
      yield { kind: "stack", cwd };
    } else if (/^(?:sh|bash|zsh)$/.test(executable) && args[i] === "-c" && args[i + 1]) {
      yield* shellPushes(args[i + 1], cwd);
    }
  }
}

export function* pushesIn(tool: ToolCommand, cwd: string): Generator<Push> {
  if (tool.kind === "bash") {
    yield* shellPushes(tool.script, cwd);
  } else {
    const calls = new RegExp(String.raw`\bsh(?:\(\s*(${stringToken})|(\x60[^\x60]*\x60))`, "g");
    for (const [, literal, template] of tool.script.matchAll(calls)) {
      const script = evalString(literal ?? template);
      if (script !== undefined) yield* shellPushes(script, cwd);
    }
  }
}
