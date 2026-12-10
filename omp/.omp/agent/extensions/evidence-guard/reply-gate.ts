import type { AssistantMessage } from "@oh-my-pi/pi-ai";

type Reply = Pick<AssistantMessage, "timestamp" | "content" | "stopReason">;

const isFinalAnswer = (reply: Reply) =>
	reply.stopReason !== "aborted" && reply.stopReason !== "error" && !reply.content.some(part => part.type === "toolCall");

export function createReplyGate() {
	let liveSince = Number.POSITIVE_INFINITY;
	const held = new Set<number>();
	const released = new Set<number>();
	const rejected = new Set<number>();
	const release = (timestamp: number) => {
		held.delete(timestamp);
		released.add(timestamp);
		return [timestamp];
	};
	return {
		goLive(now: number) {
			liveSince = now;
		},
		hides(reply: Reply) {
			return reply.timestamp >= liveSince && !released.has(reply.timestamp) && isFinalAnswer(reply);
		},
		ended(reply: Reply): number[] {
			if (reply.timestamp < liveSince) return [];
			if (!isFinalAnswer(reply)) return release(reply.timestamp);
			if (!rejected.has(reply.timestamp)) held.add(reply.timestamp);
			return [];
		},
		reject(timestamp: number) {
			rejected.add(timestamp);
			held.delete(timestamp);
		},
		settle(): number[] {
			return [...held].flatMap(release);
		},
	};
}
