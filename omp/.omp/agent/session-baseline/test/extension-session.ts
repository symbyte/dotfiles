import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { Finding, Scanner } from "../baseline.ts";
import { trackSession } from "../tracker.ts";

type ToolInput = {
	readonly path?: string;
	readonly paths?: readonly string[];
	readonly input?: string;
	readonly content?: string;
	readonly command?: string;
	readonly reason?: string;
	readonly ops?: readonly { readonly pat: string; readonly out: string }[];
};
type TestMessage = {
	readonly role: "custom";
	readonly customType: string;
	readonly content: string;
	readonly timestamp: number;
	readonly display: boolean;
	readonly details?: { readonly jobs: readonly { readonly jobId: string; readonly type: "task" | "bash"; readonly status: "completed" }[] };
};
type AstFiles = { readonly applied: boolean; readonly files: readonly string[]; readonly cwd?: string };
type AstResolve = { readonly action: "apply" | "discard"; readonly sourceToolName: "ast_edit"; readonly sourceResultDetails?: AstFiles };
export type TestResultDetails = AstFiles | AstResolve | {
	readonly toolCommands: readonly { readonly tool: "resolve" | "reject"; readonly mode: "execute"; readonly exitCode: number; readonly inner: AstResolve }[];
};
type TestEvent = { readonly toolName?: string; readonly input?: ToolInput; readonly toolCallId?: string; readonly isError?: boolean; readonly messages?: TestMessage[]; readonly details?: TestResultDetails };
type TestBranch = { type: string; customType: string; data: unknown }[];
type TestContext = {
	readonly cwd: string;
	readonly agent: { readonly kind: "main" | "sub"; readonly id: string };
	readonly sessionManager: { readonly getBranch: () => TestBranch; readonly getSessionFile: () => string | undefined };
};
type HookResult = { readonly decision: "block"; readonly reason: string } | { readonly additionalContext: string } | { readonly messages: TestMessage[] } | void;
type Handler = (event: TestEvent, ctx: TestContext) => HookResult | Promise<HookResult>;

export const testSession = <F extends Finding>(
	cwd: string,
	scanner: Scanner<F>,
	kind: "main" | "sub" = "main",
	sessionFile?: string,
	hook?: (api: ExtensionAPI) => void,
) => {
	const handlers = new Map<string, Handler[]>();
	const branch: TestBranch = [];
	const warnings: string[] = [];
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		appendEntry: (customType: string, data: Parameters<ExtensionAPI["appendEntry"]>[1]) => branch.push({ type: "custom", customType, data }),
		logger: { warn: (message: string) => warnings.push(message) },
	};
	const ctx = { cwd, agent: { kind, id: kind }, sessionManager: { getBranch: () => branch, getSessionFile: () => sessionFile } };
	const fire = async (name: string, event: TestEvent): Promise<HookResult[]> => {
		const results = [];
		for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
		return results;
	};
	let callId = 0;
	const findings = trackSession(pi, scanner, "test.baseline");
	hook?.(pi as ExtensionAPI);
	return {
		start: () => fire("session_start", {}),
		resume: () => fire("session_switch", {}),
		call: (toolName: string, input: ToolInput) => fire("tool_call", { toolName, input, toolCallId: String(++callId) }),
		result: (toolName: string, details?: TestResultDetails, isError = false) => fire("tool_result", { toolName, toolCallId: String(callId), isError, details }),
		context: (messages: TestMessage[]) => fire("context", { messages }),
		stop: () => fire("session_stop", {}),
		warnings,
		added: findings.added,
		reported: async () => (await findings.added()).map(finding => `${finding.path}: ${finding.excerpt}`),
	};
};
