import type { ContextEvent, ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { appliedAstFiles } from "./ast-preview.ts";
import type { Finding, Located } from "./baseline.ts";
import { writingTools, type SessionFindings } from "./tracker.ts";

const handoffLead = "A subagent you started added these. Send the fix back to an implementer.\n";

const hasTaskCompletion = (messages: ContextEvent["messages"]): boolean => messages.some(message => {
	if (message.role !== "custom" || message.customType !== "async-result") return false;
	const { details } = message;
	return typeof details === "object" && details !== null && "jobs" in details && Array.isArray(details.jobs)
		&& details.jobs.some(job => job?.type === "task");
});

type ReportOptions<F extends Finding> = {
	readonly customType: string;
	readonly added: SessionFindings<F>["added"];
	readonly addedAfterWrite?: SessionFindings<F>["addedAfterWrite"];
	readonly message: (findings: readonly Located<F>[], cwd: string) => string;
	readonly skipFailedWrites?: boolean;
};

export const reportSessionFindings = <F extends Finding>(pi: ExtensionAPI, options: ReportOptions<F>): void => {
	let reported = new Map<string, number>();
	const reset = () => reported.clear();
	pi.on("session_start", reset);
	pi.on("session_switch", reset);

	pi.on("tool_result", async (event, ctx) => {
		const handoff = ctx.agent.kind === "main" && (event.toolName === "task" || event.toolName === "wait");
		if (!handoff && !writingTools.has(event.toolName) && event.toolName !== "resolve") return;
		if (!handoff && (event.toolName === "resolve" || (options.skipFailedWrites && event.isError)) && appliedAstFiles(event).length === 0) return;
		let findings = await (!handoff && options.addedAfterWrite ? options.addedAfterWrite(event) : options.added());
		if (handoff) {
			const current = new Map<string, number>();
			findings = findings.filter(({ path, kind, key }) => {
				const identity = `${path}\0${kind}\0${key}`;
				const count = (current.get(identity) ?? 0) + 1;
				current.set(identity, count);
				return count > (reported.get(identity) ?? 0);
			});
			reported = current;
		}
		if (findings.length > 0) return { additionalContext: `${handoff ? handoffLead : ""}${options.message(findings, ctx.cwd)}` };
	});

	pi.on("context", async ({ messages }, ctx) => {
		if (ctx.agent.kind !== "main" || !hasTaskCompletion(messages)) return;
		const findings = await options.added();
		if (findings.length === 0) return;
		const content = `${handoffLead}${options.message(findings, ctx.cwd)}`;
		return { messages: [...messages, { role: "custom", customType: options.customType, content, display: false, timestamp: Date.now() }] };
	});
};
