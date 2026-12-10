import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

type Reply = Pick<AssistantMessage, "timestamp" | "content" | "stopReason">;
type RunEnd = { willContinue?: boolean; awaitingAsyncWork?: boolean };

export const stopHookContinuation = "session-stop-continuation";

const isFinalAnswer = (reply: Reply) =>
	reply.stopReason !== "aborted" && reply.stopReason !== "error" && !reply.content.some(part => part.type === "toolCall");

export function createReplyGate() {
	let liveSince = Number.POSITIVE_INFINITY;
	let paused = false;
	const held = new Set<number>();
	const released = new Set<number>();
	const refused = new Set<number>();
	const releaseHeld = () => {
		const timestamps = [...held];
		for (const timestamp of timestamps) released.add(timestamp);
		held.clear();
		return timestamps;
	};
	return {
		restore(entries: readonly SessionEntry[]) {
			paused = false;
			held.clear();
			released.clear();
			refused.clear();
			let lastFinal: number | undefined;
			for (const entry of entries) {
				if (entry.type === "message") {
					lastFinal = entry.message.role === "assistant" && isFinalAnswer(entry.message) ? entry.message.timestamp : undefined;
				} else if (entry.type === "custom_message") {
					if (entry.customType === stopHookContinuation && lastFinal !== undefined) refused.add(lastFinal);
					else if (entry.attribution !== "user") continue;
					lastFinal = undefined;
				}
			}
		},
		goLive(now: number) {
			liveSince = now;
		},
		hides(reply: Reply) {
			if (refused.has(reply.timestamp)) return true;
			return reply.timestamp >= liveSince && !released.has(reply.timestamp) && isFinalAnswer(reply);
		},
		ended(reply: Reply): number[] {
			if (reply.timestamp < liveSince) return [];
			const unrefused = paused ? releaseHeld() : [];
			paused = false;
			if (!isFinalAnswer(reply)) {
				released.add(reply.timestamp);
				return [...unrefused, reply.timestamp];
			}
			held.add(reply.timestamp);
			return unrefused;
		},
		runEnded({ willContinue, awaitingAsyncWork }: RunEnd): number[] {
			paused = Boolean(willContinue && !awaitingAsyncWork);
			return paused ? [] : releaseHeld();
		},
		otherMessage(customType: string | undefined): number[] {
			if (customType !== stopHookContinuation) return [];
			paused = false;
			for (const timestamp of held) refused.add(timestamp);
			held.clear();
			return [];
		},
	};
}
