import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { parseReviewDiffSnapshot } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/diff";

type AnnotationSource = Parameters<ExtensionContext["annotations"]["open"]>[0]["source"];

type BranchReview =
	| { ok: true; source: AnnotationSource }
	| { ok: false; message: string; severity: "error" | "info" };

const MAX_PATCH_CHARACTERS = 50_000;
const MAX_PATCH_FILES = 20;

async function resolveBranchReview(pi: ExtensionAPI, cwd: string): Promise<BranchReview> {
	try {
		const pr = await pi.exec("gh", ["pr", "view", "--json", "url", "--jq", ".url"], { cwd });
		const ref = pr.stdout.trim();
		if (pr.code === 0 && ref) return { ok: true, source: { kind: "pr", ref } };
	} catch (error) {
		if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
	}

	const git = (...args: string[]) => pi.exec("git", ["--no-pager", ...args], { cwd });
	const current = await git("rev-parse", "--abbrev-ref", "HEAD");
	if (current.code !== 0) {
		return { ok: false, message: current.stderr.trim() || "Could not resolve the current Git branch", severity: "error" };
	}
	const branch = current.stdout.trim();

	const originHead = await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD");
	const base = originHead.code === 0 ? originHead.stdout.trim() : "";
	if (!base) {
		return { ok: false, message: "Could not determine a review base from origin/HEAD", severity: "error" };
	}

	const common = await git("merge-base", base, "HEAD");
	if (common.code === 1) {
		return { ok: false, message: `No common history between ${base} and ${branch}`, severity: "error" };
	}
	if (common.code !== 0) {
		return { ok: false, message: common.stderr.trim() || `Could not resolve the merge base for ${base}`, severity: "error" };
	}
	const diff = await git("diff", "--no-ext-diff", "--no-color", common.stdout.trim(), "HEAD");
	if (diff.code !== 0) {
		return { ok: false, message: diff.stderr.trim() || "Could not read the branch diff", severity: "error" };
	}
	if (!diff.stdout) {
		return { ok: false, message: `No changes between ${base} and ${branch}`, severity: "info" };
	}
	if (diff.stdout.length > MAX_PATCH_CHARACTERS || parseReviewDiffSnapshot(diff.stdout).files.length > MAX_PATCH_FILES) {
		return {
			ok: false,
			message: "This branch diff is too large for local review (limit: 50,000 characters or 20 files). Open a pull request or annotate a smaller patch.",
			severity: "info",
		};
	}
	const label = `Reviewing changes between \`${base}\` and \`${branch}\` (PR-style)`;
	return { ok: true, source: { kind: "diff", diff: diff.stdout, label } };
}

async function openAnnotation(ctx: ExtensionContext, source: AnnotationSource): Promise<void> {
	try {
		await ctx.annotations.open({ source });
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
	}
}

export default function annotateShortcuts(pi: ExtensionAPI): void {
	pi.registerShortcut("alt+shift+a", {
		description: "Annotate the latest assistant reply",
		handler: ctx => openAnnotation(ctx, { kind: "last" }),
	});
	pi.registerShortcut("alt+shift+d", {
		description: "Annotate the current branch's changes (PR-style)",
		handler: async ctx => {
			const review = await resolveBranchReview(pi, ctx.sessionManager.getCwd?.() ?? ctx.cwd);
			if (!review.ok) {
				ctx.ui.notify(review.message, review.severity);
				return;
			}
			await openAnnotation(ctx, review.source);
		},
	});
}
