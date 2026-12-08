import { parseSync } from "oxc-parser";

// Run as its own Bun process: omp's extension loader cannot load the parser's
// native binding, so `comments.ts` sends sources here on stdin.

export type ScriptComment = { readonly type: "Line" | "Block"; readonly value: string; readonly start: number; readonly end: number };
export type ScriptComments = { readonly comments: readonly ScriptComment[]; readonly readTo: number };

const parseAttempts = 100;

const commentsIn = (name: string, text: string): ScriptComments => {
	const found = new Map<number, ScriptComment>();
	let offset = 0;
	for (let attempt = 0; attempt < parseAttempts; attempt++) {
		const { program, errors, comments } = parseSync(name, offset === 0 ? text : text.slice(offset));
		for (const { type, value, start, end } of comments) found.set(offset + start, { type, value, start: offset + start, end: offset + end });
		const failedAt = errors[0]?.labels[0];
		if (program.body.length > 0 || failedAt === undefined) return { comments: [...found.values()], readTo: text.length };
		offset += Math.max(failedAt.end, 1);
		if (offset >= text.length) return { comments: [...found.values()], readTo: text.length };
	}
	return { comments: [...found.values()].filter(comment => comment.start < offset), readTo: offset };
};

const sources: readonly { readonly name: string; readonly text: string }[] = await Bun.stdin.json();
process.stdout.write(JSON.stringify(sources.map(source => commentsIn(source.name, source.text))));
