import { parseSync } from "oxc-parser";

// Run as its own Bun process: omp's extension loader cannot load the parser's
// native binding, so `comments.ts` sends sources here on stdin.

const sources: readonly { readonly name: string; readonly text: string }[] = await Bun.stdin.json();
const comments = sources.map(source => parseSync(source.name, source.text).comments.map(({ type, value, start, end }) => ({ type, value, start, end })));
process.stdout.write(JSON.stringify(comments));
