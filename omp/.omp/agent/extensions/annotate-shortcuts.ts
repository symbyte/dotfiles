import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type BranchReview =
	| { ok: true; diff: string; label: string }
	| { ok: false; message: string; severity: "error" | "info" };

async function resolveBranchReview(pi: ExtensionAPI, cwd: string): Promise<BranchReview> {
	const git = (...args: string[]) => pi.exec("git", args, { cwd });
	const current = await git("rev-parse", "--abbrev-ref", "HEAD");
	if (current.code !== 0) {
		return { ok: false, message: current.stderr.trim() || "Could not resolve the current Git branch", severity: "error" };
	}
	const branch = current.stdout.trim();

	// Stacked PRs target their parent branch, not the default branch.
	let prBase = "";
	try {
		const pr = await pi.exec("gh", ["pr", "view", "--json", "baseRefName", "-q", ".baseRefName"], { cwd });
		if (pr.code === 0) prBase = pr.stdout.trim();
	} catch (error) {
		if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
	}
	let base: string;
	if (prBase) {
		const remoteBase = `origin/${prBase}`;
		const remote = await git("rev-parse", "--verify", "--quiet", remoteBase);
		base = remote.code === 0 ? remoteBase : prBase;
	} else {
		const originHead = await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD");
		base = originHead.code === 0 ? originHead.stdout.trim() : "";
		if (!base) {
			return { ok: false, message: "Could not determine a review base from a GitHub PR or origin/HEAD", severity: "error" };
		}
	}

	const common = await git("merge-base", base, "HEAD");
	if (common.code === 1) {
		return { ok: false, message: `No common history between ${base} and ${branch}`, severity: "error" };
	}
	if (common.code !== 0) {
		return { ok: false, message: common.stderr.trim() || `Could not resolve the merge base for ${base}`, severity: "error" };
	}
	const diff = await git("diff", common.stdout.trim(), "HEAD");
	if (diff.code !== 0) {
		return { ok: false, message: diff.stderr.trim() || "Could not read the branch diff", severity: "error" };
	}
	if (!diff.stdout) {
		return { ok: false, message: `No changes between ${base} and ${branch}`, severity: "info" };
	}
	return { ok: true, diff: diff.stdout, label: `Reviewing changes between \`${base}\` and \`${branch}\` (PR-style)` };
}

async function openAnnotation(
	ctx: ExtensionContext,
	source: Parameters<ExtensionContext["annotations"]["open"]>[0]["source"],
): Promise<void> {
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
			await openAnnotation(ctx, { kind: "diff", diff: review.diff, label: review.label });
		},
	});
}
