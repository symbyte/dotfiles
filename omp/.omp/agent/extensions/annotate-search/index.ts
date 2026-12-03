import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ReviewSearch } from "./review";

// omp 19.4 has no extension hook for the /annotate overlay's keys or rows; this hooks
// its review model so `/` and `?` search the lines it shows and Ctrl+D and its friends
// scroll them, Vim-style.
if (!ReviewSearch.install()) throw new Error("annotate-search: omp's omp.annotationReview painter is not registered; recheck after the omp upgrade");

export default function annotateSearch(pi: ExtensionAPI): void {
	pi.setLabel("Annotate Vim keys");
}
