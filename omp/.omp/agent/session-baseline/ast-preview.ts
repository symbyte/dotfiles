import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ToolCallEvent, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";

type Result = Pick<ToolResultEvent, "toolName" | "details">;
type ObservedResult = Result & Pick<ToolResultEvent, "toolCallId" | "parentToolCallId">;
type ToolInput = ToolCallEvent["input"];

const url = /^[a-z][a-z0-9+.-]*:\/\//i;
export const isLocalPath = (path: string): boolean => !url.test(path);

export const absolutePath = (path: string, cwd: string): string =>
	resolve(cwd, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

const pendingApplyCommand = /^\s*resolve(?=\s|[;&|<>()]|$)/;
export const appliesPreview = (toolName: string, input: ToolInput): boolean =>
	toolName === "resolve" || (toolName === "bash" && typeof input.command === "string" && pendingApplyCommand.test(input.command));

const isResultObject = (value: Result["details"]): value is object => typeof value === "object" && value !== null;
const fileList = (value: Result["details"]): string[] =>
	Array.isArray(value) ? value.filter((path): path is string => typeof path === "string" && path !== "") : [];

const astResolution = (details: Result["details"]): readonly string[] | undefined => {
	if (!isResultObject(details) || !("sourceToolName" in details) || details.sourceToolName !== "ast_edit") return;
	if (!("action" in details)) return;
	if (details.action === "discard") return [];
	if (details.action !== "apply" || !("sourceResultDetails" in details)) return;
	const source = details.sourceResultDetails;
	return isResultObject(source) && "applied" in source && source.applied === true && "files" in source
		? fileList(source.files).filter(isLocalPath)
		: [];
};

const astResolutions = ({ toolName, details }: Result): (readonly string[])[] => {
	if (toolName === "resolve" || toolName === "reject") {
		const resolution = astResolution(details);
		return resolution === undefined ? [] : [resolution];
	}
	if (toolName !== "bash") return [];
	if (!isResultObject(details) || !("toolCommands" in details) || !Array.isArray(details.toolCommands)) return [];
	return details.toolCommands.flatMap(command => {
		if (command?.mode !== "execute" || (command.tool !== "resolve" && command.tool !== "reject")) return [];
		const resolution = astResolution(command.inner);
		return resolution === undefined ? [] : [resolution];
	});
};

export const appliedAstFiles = (event: Result): readonly string[] =>
	astResolutions(event).flat();

export const astPreviews = () => {
	const stacks = new Map<string, string[][]>();
	const completedByParent = new Map<string, number>();
	return {
		clear: () => {
			stacks.clear();
			completedByParent.clear();
		},
		pending: (agent: string): readonly string[] => stacks.get(agent)?.at(-1) ?? [],
		observe: (event: ObservedResult, cwd: string, agent: string): void => {
			const completedByChildren = completedByParent.get(event.toolCallId) ?? 0;
			if (completedByChildren > 0) completedByParent.delete(event.toolCallId);
			const stack = stacks.get(agent);
			if (event.toolName === "ast_edit") {
				const preview = event.details;
				if (!isResultObject(preview) || !("applied" in preview) || preview.applied !== false || !("files" in preview)) return;
				const files = fileList(preview.files);
				if (files.length === 0) return;
				const previewCwd = "cwd" in preview && typeof preview.cwd === "string" ? preview.cwd : cwd;
				const paths = files.filter(isLocalPath).map(path => absolutePath(path, previewCwd));
				if (stack === undefined) stacks.set(agent, [paths]);
				else stack.push(paths);
			} else if (stack !== undefined) {
				const completed = astResolutions(event).length - completedByChildren;
				if (completed <= 0) return;
				if (event.parentToolCallId !== undefined) {
					const parent = event.parentToolCallId;
					completedByParent.set(parent, (completedByParent.get(parent) ?? 0) + completed);
				}
				if (completed >= stack.length) stacks.delete(agent);
				else stack.length -= completed;
			}
		},
	};
};
