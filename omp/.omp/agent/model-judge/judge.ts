import { completeSimple, parseJsonBody, parseRateLimitReason, type, type Api, type Model } from "@oh-my-pi/pi-ai";
import { classifyMessage, Flag, is } from "@oh-my-pi/pi-ai/error";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type JudgeFailure = { kind: "check_failed"; reason: string; retry: "none" | "same-model" | "usage-limit"; model?: string };
export type JudgeResult<Verdict extends string> = { kind: "verdict"; verdict: Verdict; model: string } | JudgeFailure;
type JudgeBudget = { deadlineAt: number; reportModel(model: string): void };
export type Judge<Evidence, Verdict extends string> = (evidence: Evidence, signal: AbortSignal, budget: JudgeBudget) => Promise<JudgeResult<Verdict>>;

const opus = { provider: "anthropic", id: "claude-opus-5-5", label: "Opus 5.5" } as const;
const sol = { provider: "openai-codex", id: "gpt-6.2-sol", label: "GPT-6.2 Sol" } as const;
type JudgeModel = typeof opus | typeof sol;
type JudgeCredentials = { kind: "ready"; model: Model<Api>; apiKey: string } | JudgeFailure;
const minimumFallbackMs = 4_000;
const providerErrorBody = type({ error: { message: "string" } });

function providerErrorText(text: string): string {
	const body = parseJsonBody(text);
	if (body) return providerErrorBody.allows(body) ? body.error.message : "";
	return text.replace(/ retry-after-ms=\d+$/, "");
}

async function judgeCredentials(ctx: ExtensionContext, route: JudgeModel, signal: AbortSignal): Promise<JudgeCredentials> {
	try {
		const model = ctx.models.resolve(`${route.provider}/${route.id}`);
		if (model?.provider !== route.provider || model.id !== route.id) {
			return { kind: "check_failed", reason: `${route.label} is not available`, retry: "none", model: route.label };
		}
		const apiKey = await ctx.modelRegistry.getApiKey(model, ctx.sessionManager.getSessionId(), { signal });
		if (apiKey) return { kind: "ready", model, apiKey };
		return { kind: "check_failed", reason: `No credential for ${route.label}`, retry: "none", model: route.label };
	} catch (error) {
		return { kind: "check_failed", reason: `Credential lookup failed: ${String(error)}`, retry: "none", model: route.label };
	}
}

function modelJudge<Verdict extends string>(ctx: ExtensionContext, route: JudgeModel, instructions: string, labels: readonly Verdict[], complete: typeof completeSimple): Judge<object, Verdict> {
	let credentials: Promise<JudgeCredentials> | undefined;
	return async (evidence, signal, budget) => {
		budget.reportModel(route.label);
		const auth = await (credentials ??= judgeCredentials(ctx, route, signal));
		if (signal.aborted) return { kind: "check_failed", reason: "The judge request was cancelled", retry: "none", model: route.label };
		if (auth.kind === "check_failed") return auth;
		if (route === sol && budget.deadlineAt - performance.now() < minimumFallbackMs) {
			return { kind: "check_failed", reason: `Not enough time remains for ${sol.label}`, retry: "none", model: route.label };
		}
		const prompt = `${instructions}\n\n${JSON.stringify(evidence)}`;
		const retry = new AbortController();
		const requestSignal = AbortSignal.any([signal, retry.signal]);
		const failure = (reason: string, next: JudgeFailure["retry"]): JudgeFailure => ({
			kind: "check_failed", reason: reason.replaceAll(auth.apiKey, "[redacted]"), retry: next, model: route.label,
		});
		try {
			const result = await complete(auth.model, {
				messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
			}, {
				apiKey: auth.apiKey,
				reasoning: "low",
				maxTokens: 24,
				signal: requestSignal,
				acceptEmptyResponse: true,
				onProviderRetry: ({ reason }) => retry.abort(reason),
				onDiscardedAttempt: (_message, reason) => retry.abort(`${route.label} discarded its first reply: ${reason}`),
			});
			if (requestSignal.aborted || result.stopReason !== "stop") {
				const reason = retry.signal.aborted ? String(retry.signal.reason) : signal.aborted ? "The judge request was cancelled" : result.errorMessage ?? `${route.label} stopped with ${result.stopReason}`;
				const quota = route === opus && !requestSignal.aborted && result.stopReason === "error" &&
					is(classifyMessage(result), Flag.UsageLimit) &&
					parseRateLimitReason(providerErrorText(result.errorClassificationMessage ?? reason)) === "QUOTA_EXHAUSTED";
				return failure(reason, quota ? "usage-limit" : signal.aborted ? "none" : "same-model");
			}
			const text = result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("").trim();
			const lastLine = text.slice(text.lastIndexOf("\n") + 1).trim();
			const verdict = labels.find(label => label === lastLine);
			if (verdict !== undefined) return { kind: "verdict", verdict, model: route.label };
			return failure(`${route.label} did not return a valid verdict`, "same-model");
		} catch (error) {
			const cause = retry.signal.aborted ? retry.signal.reason : error;
			const reason = cause instanceof Error ? cause.message : String(cause);
			return failure(reason, signal.aborted ? "none" : "same-model");
		}
	};
}

export function createModelJudge<Verdict extends string>(ctx: ExtensionContext, instructions: string, labels: readonly Verdict[], complete = completeSimple): Judge<object, Verdict> {
	const primary = modelJudge(ctx, opus, instructions, labels, complete);
	const fallback = modelJudge(ctx, sol, instructions, labels, complete);
	return async (evidence, signal, budget) => {
		const result = await primary(evidence, signal, budget);
		if (result.kind !== "check_failed" || result.retry !== "usage-limit" || signal.aborted) return result;
		if (budget.deadlineAt - performance.now() < minimumFallbackMs) {
			return { ...result, reason: `Claude reached its usage limit. Not enough time remains for ${sol.label}`, retry: "none" };
		}
		const decision = await fallback(evidence, signal, budget);
		return decision.kind === "check_failed" ? { ...decision, retry: "none" } : decision;
	};
}

async function judgeOnce<Evidence, Verdict extends string>(judge: Judge<Evidence, Verdict>, evidence: Evidence, signal: AbortSignal, budget: JudgeBudget): Promise<JudgeResult<Verdict>> {
	try {
		return await judge(evidence, signal, budget);
	} catch (error) {
		return { kind: "check_failed", reason: error instanceof Error ? error.message : String(error), retry: "same-model" };
	}
}

export async function judgeWithRetry<Evidence, Verdict extends string>(judge: Judge<Evidence, Verdict>, evidence: Evidence, signal: AbortSignal, budget: JudgeBudget) {
	const started = performance.now();
	const result = await judgeOnce(judge, evidence, signal, budget);
	const finished = performance.now();
	if (result.kind !== "check_failed" || result.retry !== "same-model" || signal.aborted || budget.deadlineAt - finished <= finished - started) return result;
	return judgeOnce(judge, evidence, signal, budget);
}
