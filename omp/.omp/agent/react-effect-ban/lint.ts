import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { Scanner, Source } from "../session-baseline/baseline.ts";

// node_modules is installed next to the real files in dotfiles, not next to the stow links.
const home = realpathSync(import.meta.dir);
const oxlint = join(home, "node_modules", ".bin", "oxlint");
const config = join(home, "oxlintrc.json");

const sourceFile = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

export type Finding = {
	/** `use`: code that calls or passes an effect hook. `load`: code holding the React module as a value. `unparsable`: the file could not be checked. */
	readonly kind: "use" | "load" | "unparsable";
	/** The flagged code with formatting differences removed, to recognize the same code after a reformat or a move. */
	readonly key: string;
	readonly line: number;
	readonly column: number;
	readonly excerpt: string;
};

type OxlintReport = {
	readonly diagnostics: readonly {
		readonly filename: string;
		readonly code?: string;
		readonly labels: readonly { readonly span: { readonly offset: number; readonly length: number; readonly line: number; readonly column: number } }[];
	}[];
};

// Inline directives would let the checked code switch the rules off; lint copies where they are inert.
const inertDirectives = (text: string): string => text.replace(/\b(eslint|oxlint)-(disable|enable)/g, "$1_$2");

const normalize = (code: string): string =>
	code.replace(/\s+/g, "").replace(/[;,](?=[)\]}])/g, "").replaceAll("'", '"');

/** Ban findings for each source, in input order. */
export const lint = async (sources: readonly Source[]): Promise<Finding[][]> => {
	if (sources.length === 0) return [];
	const dir = await mkdtemp(join(tmpdir(), "react-effect-ban-"));
	try {
		const files = sources.map((source, index) => `${index}${extname(source.name)}`);
		await Promise.all(files.map((file, index) => writeFile(join(dir, file), inertDirectives(sources[index].text))));
		const run = Bun.spawn([oxlint, "-c", config, "--disable-nested-config", "--format", "json", ...files], {
			cwd: dir,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(run.stdout).text(),
			new Response(run.stderr).text(),
			run.exited,
		]);
		if (exitCode !== 0 && exitCode !== 1) throw new Error(`oxlint exited ${exitCode}: ${stderr.trim()}`);
		// SAFETY: the shape of oxlint 1.95's `--format json` output, pinned in package.json.
		const report = JSON.parse(stdout) as OxlintReport;
		const bytes = sources.map(source => Buffer.from(source.text));
		const findings = sources.map((): Finding[] => []);
		for (const diagnostic of report.diagnostics) {
			const index = files.indexOf(diagnostic.filename);
			const span = diagnostic.labels[0]?.span;
			if (index < 0 || span === undefined) continue;
			// Spans are UTF-8 byte offsets.
			const code = bytes[index].subarray(span.offset, span.offset + span.length).toString();
			const kind =
				diagnostic.code === "react-effect-ban(no-effect-use)" ? "use"
				: diagnostic.code === "react-effect-ban(no-module-load)" ? "load"
				: "unparsable";
			findings[index].push({
				kind,
				key: kind === "unparsable" ? kind : normalize(code),
				line: span.line,
				column: span.column,
				excerpt: code.split("\n")[0].trim(),
			});
		}
		return findings;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
};

/** Effect code is matched anywhere in a repository, so moving an effect is not adding one. */
export const effectScanner: Scanner<Finding> = { isSource: path => sourceFile.test(path), scan: lint, movable: finding => finding.kind === "use", revises: () => false };
