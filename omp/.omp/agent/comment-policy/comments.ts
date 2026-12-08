import { realpathSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { Finding, Scanner, Source } from "../session-baseline/baseline.ts";
import type { ScriptComments } from "./script-comments.ts";

// Finds every comment in a source file without judging it. JavaScript and
// TypeScript go through a real parser, Python through its own tokenizer; other
// languages through a lexer that knows each one's comment and string syntax,
// so a `#` or `//` inside a string is never taken for a comment.

export type Comment = Finding & {
	readonly kind: "comment";
	readonly endLine: number;
	/** The comment's words without its markers, as a reader sees them. */
	readonly text: string;
};

/** A comment as found, before tool directives are dropped and adjacent line comments are joined. */
type Raw = {
	readonly start: number;
	readonly end: number;
	/** The marker for a line comment (`//`, `#`, ...); undefined for a block comment or docstring. */
	readonly marker: string | undefined;
	readonly text: string;
};

type Quoted = {
	readonly open: string;
	readonly close: string;
	/** `\\` or `` ` ``: the character that escapes the next one. */
	readonly escape?: string;
	/** The close written twice stands for itself (SQL `''`, C# `@""`). */
	readonly doubled?: boolean;
};

type Syntax = {
	/** Line comment markers. */
	readonly line: readonly string[];
	/** A line marker starts a comment only at the start of a word, as `#` does in a shell. */
	readonly wordStart?: boolean;
	readonly block: readonly (readonly [string, string])[];
	readonly nestedBlocks?: boolean;
	readonly strings: readonly Quoted[];
	/** `'` opens a character literal only when one closes it right after, so Rust lifetimes and apostrophes don't open strings. */
	readonly charLiterals?: boolean;
	readonly heredocs?: boolean;
	/** PostgreSQL `$tag$ ... $tag$`. */
	readonly dollarQuotes?: boolean;
	/** Rust `r#"..."#`. */
	readonly rawStrings?: boolean;
	/** Zig `\\` multiline string lines. */
	readonly lineStrings?: boolean;
};

const backslash = (open: string, close = open): Quoted => ({ open, close, escape: "\\" });
const plain = (open: string, close = open): Quoted => ({ open, close });
const doubled = (open: string, close = open): Quoted => ({ open, close, doubled: true });

const cFamily: Syntax = { line: ["///", "//!", "//"], block: [["/*", "*/"]], strings: [backslash('"""'), backslash('"')], charLiterals: true };
const hash: Syntax = { line: ["#"], wordStart: true, block: [], strings: [backslash('"'), plain("'")] };
const shell: Syntax = { ...hash, strings: [plain("$'", "'"), backslash('"'), plain("'"), plain("`")], heredocs: true };

const syntaxes = {
	c: cFamily,
	go: { ...cFamily, strings: [backslash('"'), plain("`")] },
	rust: { ...cFamily, nestedBlocks: true, rawStrings: true, strings: [backslash('"')] },
	zig: { ...cFamily, block: [], lineStrings: true, strings: [backslash('"')] },
	csharp: {
		line: ["///", "//"],
		block: [["/*", "*/"]],
		strings: [plain('"""'), doubled('$@"', '"'), doubled('@$"', '"'), doubled('@"', '"'), backslash('$"', '"'), backslash('"')],
		charLiterals: true,
	},
	css: { line: [], block: [["/*", "*/"]], strings: [backslash('"'), backslash("'")] },
	scss: { line: ["//"], block: [["/*", "*/"]], strings: [backslash('"'), backslash("'")] },
	slashes: { line: ["///", "//"], block: [["/*", "*/"]], strings: [backslash('"')] },
	graphql: { line: ["#"], block: [], strings: [backslash('"""'), backslash('"')] },
	python: { ...hash, wordStart: false, strings: [backslash('"""'), backslash("'''"), backslash('"'), backslash("'")] },
	shell,
	hash,
	yaml: { ...hash, strings: [backslash('"'), doubled("'")] },
	toml: { ...hash, wordStart: false, strings: [backslash('"""'), plain("'''"), backslash('"'), plain("'")] },
	lineHash: { line: ["#"], wordStart: true, block: [], strings: [] },
	ini: { line: [";", "#"], wordStart: true, block: [], strings: [] },
	nix: { line: ["#"], block: [["/*", "*/"]], strings: [plain("''"), backslash('"')] },
	hcl: { line: ["#", "//"], block: [["/*", "*/"]], strings: [backslash('"')] },
	powershell: { line: ["#"], wordStart: true, block: [["<#", "#>"]], strings: [plain("@'", "'@"), { open: '@"', close: '"@', escape: "`" }, doubled("'"), { open: '"', close: '"', escape: "`" }] },
	sql: { line: ["--"], block: [["/*", "*/"]], strings: [doubled("'"), doubled('"')], dollarQuotes: true },
	lua: {
		line: ["--"],
		block: [["--[==[", "]==]"], ["--[=[", "]=]"], ["--[[", "]]"]],
		strings: [plain("[==[", "]==]"), plain("[=[", "]=]"), plain("[[", "]]"), backslash('"'), backslash("'")],
	},
	haskell: { line: ["--"], block: [["{-", "-}"]], nestedBlocks: true, strings: [backslash('"')], charLiterals: true },
	lisp: { line: [";"], block: [], strings: [backslash('"')] },
	markup: { line: [], block: [["<!--", "-->"]], strings: [] },
} satisfies Record<string, Syntax>;

type Language = keyof typeof syntaxes | "script";

const each = (names: readonly string[], language: Language): (readonly [string, Language])[] => names.map(name => [name, language]);

const byExtension = new Map<string, Language>([
	...each(["c", "h", "cc", "cpp", "cxx", "hpp", "hh", "m", "mm", "java", "kt", "kts", "scala", "swift", "dart", "proto", "groovy", "gradle"], "c"),
	...each(["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"], "script"),
	["go", "go"],
	["rs", "rust"],
	["zig", "zig"],
	["cs", "csharp"],
	["css", "css"],
	...each(["scss", "less"], "scss"),
	...each(["prisma", "kdl", "jsonc", "json5"], "slashes"),
	...each(["graphql", "gql"], "graphql"),
	...each(["py", "pyi"], "python"),
	...each(["sh", "bash", "zsh", "ksh", "fish", "envrc", "mk"], "shell"),
	...each(["rb", "r", "pl", "pm", "tcl", "cmake", "ex", "exs", "jl", "nim", "cr"], "hash"),
	...each(["yml", "yaml"], "yaml"),
	["toml", "toml"],
	...each(["ini", "cfg"], "ini"),
	["nix", "nix"],
	...each(["tf", "hcl"], "hcl"),
	...each(["ps1", "psm1"], "powershell"),
	["sql", "sql"],
	["lua", "lua"],
	...each(["hs", "elm"], "haskell"),
	...each(["el", "clj", "cljs", "cljc", "edn", "lisp", "scm", "rkt", "fnl"], "lisp"),
	...each(["html", "htm", "xml", "svg", "xhtml"], "markup"),
]);

const byName = new Map<string, Language>([
	...each(["Makefile", "makefile", "GNUmakefile", ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".zshenv", ".profile", ".envrc"], "shell"),
	...each(["Brewfile", "Gemfile", "Rakefile"], "hash"),
	...each([".gitignore", ".dockerignore", ".prettierignore", ".npmignore", ".eslintignore", ".gitattributes", "Dockerfile", "Containerfile", ".editorconfig"], "lineHash"),
]);

const languageOf = (name: string): Language | undefined => {
	const file = basename(name);
	return byName.get(file) ?? (file.startsWith("Dockerfile.") ? "lineHash" : byExtension.get(extname(file).slice(1).toLowerCase()));
};

const generated = /@generated|DO NOT EDIT|<auto-generated|autogenerated by|automatically generated/i;

// Tool directives read like comments but are instructions to a compiler, linter or editor.
const directive =
	/^\s*(?:-*@|@ts-(?:expect-error|ignore|nocheck|check|self-types)|(?:eslint|oxlint|jshint|tslint|biome|deno-lint|deno-fmt|stylelint|markdownlint)[-:]|prettier-ignore|dprint-ignore|(?:istanbul|c8|v8)\s+ignore|@vite-ignore|webpack[A-Z]|#?(?:end)?region\b|@license|@preserve|[#@]__(?:PURE|NO_SIDE_EFFECTS)__|@jsx|@refresh\b|@(?:vitest|jest)-environment|<(?:reference|amd-module)\s|type:\s*ignore|noqa\b|pragma\b|(?:pylint|mypy|pyright|ruff|isort|pyrefly|swiftlint|cspell|spell-checker|codespell|typos):|fmt:\s*(?:off|on|skip)|nosec\b|shellcheck\s|-\*-|vim?:|ex:|go:[a-z]|\+build\b|nolint\b|NOLINT|clang-format|ReSharper\s|language=|yaml-language-server:|@formatter:|[#@]\s*source(?:Mapping)?URL=|SPDX-License-Identifier|(?:-\*-\s*)?coding[:=]|keep-sorted|NOSONAR|syntax=|escape=|check=)/;

/** The comment's words: markers stripped, a JSDoc-style leading `*` dropped from each line. */
const words = (body: string): string =>
	body
		.split("\n")
		.map(line => line.replace(/^\s*\*(?!\/)\s?/, "").trimEnd())
		.join("\n")
		.trim();

/** Runs `command` with `stdin` and returns its stdout. */
const output = async (command: readonly string[], stdin: string): Promise<string> => {
	const run = Bun.spawn([...command], { stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
	if (exitCode !== 0) throw new Error(`${command[0]} exited ${exitCode}: ${stderr.trim()}`);
	return stdout;
};

// node_modules is installed next to the real files in dotfiles, not next to the stow links.
const scriptParser = join(realpathSync(import.meta.dir), "script-comments.ts");

const scriptTail: Syntax = { line: ["//"], block: [["/*", "*/"]], strings: [backslash('"'), backslash("'"), backslash("`")] };

const scriptComments = async (sources: readonly Source[]): Promise<Raw[][]> => {
	if (sources.length === 0) return [];
	const bun = Bun.which("bun");
	if (bun === null) throw new Error("bun is not on PATH, so JavaScript and TypeScript comments cannot be read");
	// SAFETY: the shape `script-comments.ts` prints.
	const parsed = JSON.parse(await output([bun, scriptParser], JSON.stringify(sources))) as readonly ScriptComments[];
	return parsed.map(({ comments, readTo }, index) => [
		...comments.map(comment => ({
			start: comment.start,
			end: comment.end,
			marker: comment.type === "Line" ? "//" : undefined,
			text: words(comment.type === "Line" ? comment.value.replace(/^\//, "") : comment.value.replace(/^\*/, "")),
		})),
		...lexComments(scriptTail, sources[index].text.slice(readTo)).map(raw => ({ ...raw, start: readTo + raw.start, end: readTo + raw.end })),
	]);
};

const startsWith = (text: string, at: number, token: string): boolean => text.startsWith(token, at);

/** Where the string opened by `quoted` at `at` ends. */
const stringEnd = (text: string, at: number, quoted: Quoted): number => {
	for (let index = at + quoted.open.length; index < text.length; index++) {
		if (quoted.escape !== undefined && text[index] === quoted.escape) {
			index++;
			continue;
		}
		if (!startsWith(text, index, quoted.close)) continue;
		if (quoted.doubled && startsWith(text, index + quoted.close.length, quoted.close)) {
			index += quoted.close.length * 2 - 1;
			continue;
		}
		return index + quoted.close.length;
	}
	return text.length;
};

const blockEnd = (text: string, at: number, open: string, close: string, nested: boolean): number => {
	let depth = 1;
	for (let index = at + open.length; index < text.length; index++) {
		if (nested && startsWith(text, index, open)) {
			depth++;
			index += open.length - 1;
		} else if (startsWith(text, index, close)) {
			depth--;
			if (depth === 0) return index + close.length;
			index += close.length - 1;
		}
	}
	return text.length;
};

const lineEnd = (text: string, at: number): number => {
	const end = text.indexOf("\n", at);
	return end < 0 ? text.length : end;
};

// The shell's metacharacters: `#` after one of them starts a word, so `${#x}` and `$#` stay code.
const wordBoundary = /[\s;|&()<>]/;
const identifier = /[A-Za-z0-9_]/;
const charLiteral = /'(?:\\[^']{1,10}|[^\\'\n])'/y;
const heredoc = /<<(-|~)?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/y;
const dollarQuote = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;
const rawString = /r(#*)"/y;

const lexComments = (syntax: Syntax, text: string): Raw[] => {
	const found: Raw[] = [];
	const lineMarkers = [...syntax.line].sort((a, b) => b.length - a.length);
	const blocks = [...syntax.block].sort((a, b) => b[0].length - a[0].length);
	const strings = [...syntax.strings].sort((a, b) => b.open.length - a.open.length);
	const pendingHeredocs: { readonly tag: string; readonly indented: boolean }[] = [];

	for (let index = 0; index < text.length; ) {
		const char = text[index];
		if (char === "\n") {
			index++;
			// Heredoc bodies start on the line after the one that opened them.
			for (const { tag, indented } of pendingHeredocs.splice(0)) {
				while (index < text.length) {
					const end = lineEnd(text, index);
					const line = text.slice(index, end);
					index = Math.min(end + 1, text.length);
					if ((indented ? line.trimStart() : line) === tag) break;
				}
			}
			continue;
		}

		const block = blocks.find(([open]) => startsWith(text, index, open));
		if (block !== undefined) {
			const end = blockEnd(text, index, block[0], block[1], syntax.nestedBlocks === true);
			const inner = text.slice(index + block[0].length, Math.max(index + block[0].length, end - block[1].length));
			found.push({ start: index, end, marker: undefined, text: words(inner) });
			index = end;
			continue;
		}

		const marker = lineMarkers.find(candidate => startsWith(text, index, candidate));
		if (marker !== undefined && (!syntax.wordStart || index === 0 || wordBoundary.test(text[index - 1]))) {
			const end = lineEnd(text, index);
			// A shebang is an instruction to the system, not a comment.
			if (!(index === 0 && startsWith(text, index, "#!"))) found.push({ start: index, end, marker, text: words(text.slice(index + marker.length, end)) });
			index = end;
			continue;
		}

		if (syntax.lineStrings && startsWith(text, index, "\\\\")) {
			index = lineEnd(text, index);
			continue;
		}

		if (syntax.rawStrings && char === "r" && (index === 0 || !identifier.test(text[index - 1]))) {
			rawString.lastIndex = index;
			const raw = rawString.exec(text);
			if (raw !== null) {
				const close = `"${raw[1]}`;
				const end = text.indexOf(close, index + raw[0].length);
				index = end < 0 ? text.length : end + close.length;
				continue;
			}
		}

		if (syntax.dollarQuotes && char === "$") {
			dollarQuote.lastIndex = index;
			const tag = dollarQuote.exec(text);
			if (tag !== null) {
				const end = text.indexOf(tag[0], index + tag[0].length);
				index = end < 0 ? text.length : end + tag[0].length;
				continue;
			}
		}

		if (syntax.heredocs && char === "<" && !startsWith(text, index, "<<<")) {
			heredoc.lastIndex = index;
			const opened = heredoc.exec(text);
			if (opened !== null) {
				pendingHeredocs.push({ tag: opened[3], indented: opened[1] !== undefined });
				index += opened[0].length;
				continue;
			}
		}

		if (syntax.charLiterals && char === "'") {
			charLiteral.lastIndex = index;
			const literal = charLiteral.exec(text);
			index += literal === null ? 1 : literal[0].length;
			continue;
		}

		const quoted = strings.find(candidate => startsWith(text, index, candidate.open));
		if (quoted !== undefined) {
			index = stringEnd(text, index, quoted);
			continue;
		}
		index++;
	}
	return found;
};

/**
 * Python's own tokenizer finds `#` comments and its parser finds docstrings. Offsets go back in UTF-16 units,
 * as JavaScript strings index; tokenize counts columns in characters, ast in UTF-8 bytes.
 */
const pythonProgram = `
import ast, io, json, sys, tokenize
u16 = lambda s: len(s.encode("utf-16-le")) // 2
out = []
for text in json.load(sys.stdin):
    try:
        lines = io.StringIO(text).readlines()
        starts = [0]
        for line in lines:
            starts.append(starts[-1] + u16(line))
        at_char = lambda row, col: starts[row - 1] + u16(lines[row - 1][:col]) if row <= len(lines) else starts[-1]
        at_byte = lambda row, col: starts[row - 1] + u16(lines[row - 1].encode()[:col].decode()) if row <= len(lines) else starts[-1]
        found = []
        for token in tokenize.generate_tokens(io.StringIO(text).readline):
            if token.type == tokenize.COMMENT:
                found.append({"start": at_char(*token.start), "end": at_char(*token.end), "marker": "#", "body": token.string[1:]})
        for node in ast.walk(ast.parse(text)):
            if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.body:
                first = node.body[0]
                if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                    found.append({"start": at_byte(first.lineno, first.col_offset), "end": at_byte(first.end_lineno, first.end_col_offset), "marker": None, "body": ast.get_docstring(node) or ""})
        out.append(found)
    except (SyntaxError, tokenize.TokenError, ValueError):
        out.append(None)
json.dump(out, sys.stdout)
`;

type PythonComment = { readonly start: number; readonly end: number; readonly marker: string | null; readonly body: string };

const pythonComments = async (texts: readonly string[]): Promise<(Raw[] | undefined)[]> => {
	if (texts.length === 0) return [];
	// SAFETY: the shape `pythonProgram` above prints.
	const parsed = JSON.parse(await output(["python3", "-c", pythonProgram], JSON.stringify(texts))) as (readonly PythonComment[] | null)[];
	return parsed.map(found => found?.map(comment => ({ start: comment.start, end: comment.end, marker: comment.marker ?? undefined, text: words(comment.body) })));
};

const lineStarts = (text: string): number[] => {
	const starts = [0];
	for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
	return starts;
};

const lineOf = (starts: readonly number[], offset: number): number => {
	let low = 0;
	let high = starts.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if (starts[middle] <= offset) low = middle;
		else high = middle - 1;
	}
	return low;
};

/** Drops directives, then joins line comments that stand alone on consecutive lines in one column into one comment. */
const toComments = (text: string, raws: readonly Raw[]): Comment[] => {
	const starts = lineStarts(text);
	const comments: Comment[] = [];
	let previous: { readonly marker: string | undefined; readonly column: number; readonly standalone: boolean } | undefined;
	for (const raw of [...raws].sort((a, b) => a.start - b.start)) {
		if (raw.text === "" || directive.test(raw.text)) {
			previous = undefined;
			continue;
		}
		const line = lineOf(starts, raw.start);
		const column = raw.start - starts[line];
		const endLine = lineOf(starts, Math.max(raw.start, raw.end - 1));
		const standalone = text.slice(starts[line], raw.start).trim() === "";
		const last = comments.at(-1);
		if (
			last !== undefined &&
			previous !== undefined &&
			raw.marker !== undefined &&
			previous.marker === raw.marker &&
			previous.standalone &&
			standalone &&
			previous.column === column &&
			last.endLine === line
		) {
			const joined = `${last.text}\n${raw.text}`;
			comments[comments.length - 1] = { ...last, endLine: line + 1, text: joined, key: joined.replace(/\s+/g, " ") };
		} else {
			comments.push({
				kind: "comment",
				key: raw.text.replace(/\s+/g, " "),
				line: line + 1,
				column: column + 1,
				endLine: endLine + 1,
				excerpt: raw.text.split("\n")[0].slice(0, 120),
				text: raw.text,
			});
		}
		previous = { marker: raw.marker, column, standalone };
	}
	return comments;
};

/** The comments in each source, in input order. */
export const scan = async (sources: readonly Source[]): Promise<Comment[][]> => {
	const languages = sources.map(source => (generated.test(source.text.split("\n", 5).join("\n")) ? undefined : languageOf(source.name)));
	const indexesOf = (wanted: Language) => languages.flatMap((language, index) => (language === wanted ? [index] : []));
	const scriptIndexes = indexesOf("script");
	const pythonIndexes = indexesOf("python");
	const [fromScripts, fromPython] = await Promise.all([
		scriptComments(scriptIndexes.map(index => sources[index])),
		pythonComments(pythonIndexes.map(index => sources[index].text)),
	]);
	return sources.map((source, index) => {
		const language = languages[index];
		if (language === undefined) return [];
		const raws =
			language === "script" ? fromScripts[scriptIndexes.indexOf(index)]
			: language === "python" ? (fromPython[pythonIndexes.indexOf(index)] ?? lexComments(syntaxes.python, source.text))
			: lexComments(syntaxes[language], source.text);
		return toComments(source.text, raws);
	});
};

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];

const minimumSharedWordShare = 0.5;

export const revises = (before: Comment, after: Comment): boolean => {
	const beforeWords = wordsOf(before.text);
	const afterWords = wordsOf(after.text);
	const unshared = new Map<string, number>();
	for (const word of beforeWords) unshared.set(word, (unshared.get(word) ?? 0) + 1);
	let shared = 0;
	for (const word of afterWords) {
		const count = unshared.get(word) ?? 0;
		if (count === 0) continue;
		unshared.set(word, count - 1);
		shared += 1;
	}
	return shared >= minimumSharedWordShare * Math.max(beforeWords.length, afterWords.length, 1);
};

/** A comment that moves with its code to another file was moved, not added. */
export const commentScanner: Scanner<Comment> = { isSource: path => languageOf(path) !== undefined, scan, movable: () => true, revises };
