import { extname } from "node:path";
import { commentScanner } from "../comment-policy/comments.ts";
import { editedPaths } from "../session-baseline/tracker.ts";

const reachesCode = (toolName: string, path: string): boolean =>
	commentScanner.isSource(path) || (toolName === "ast_edit" && (extname(path) === "" || /[*?[{]/.test(path)));

export const codeTargets = (toolName: string, input: Record<string, unknown>): string[] => editedPaths(toolName, input).filter(path => reachesCode(toolName, path));

export const delegationRefusal = (agent: "main" | "sub", toolName: string, input: Record<string, unknown>): string | undefined => {
	const targets = agent === "main" ? codeTargets(toolName, input) : [];
	if (targets.length === 0) return undefined;
	return `The top-level session plans and delegates; code changes go to \`implementer\` subagents (~/.omp/agent/AGENTS.md), so this change to ${targets.join(", ")} was refused. Spawn an \`implementer\` with a spec instead: the goal, the files it may change, and the checks to run. That includes fixes the comment or React effect checks ask for. Markdown, JSON and text files, and internal URLs such as local://, stay writable here.`;
};
