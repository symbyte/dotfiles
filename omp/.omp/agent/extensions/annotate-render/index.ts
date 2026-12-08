import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { Review } from "./review";

// omp 19.3 has no extension hook for the /annotate overlay's rows. Its terminal painter
// hands over the live review model, whose sourceSyntax() supplies each source line's
// spans; this adapter wraps that painter and replaces the spans only. Rows, note anchors,
// keys and the prompt omp builds from the notes are unchanged.
if (!Review.install()) throw new Error("annotate-render: omp's omp.annotationReview painter is not registered; recheck after the omp upgrade");

export default function annotateRender(pi: ExtensionAPI): void {
	pi.setLabel("Annotate rendering");
	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent.kind === "main") Review.cwd = ctx.cwd;
	});
	pi.on("session_switch", (_event, ctx) => {
		if (ctx.agent.kind === "main") Review.cwd = ctx.cwd;
	});
}
