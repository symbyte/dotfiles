export type DeltaRender = readonly string[] | Promise<readonly string[] | undefined> | undefined;

type CacheEntry = { lines: readonly string[] | undefined; bytes: number };

const patchLimit = 256 * 1024;
const cacheLimit = 16 * 1024 * 1024;
const outputLimit = cacheLimit / 2;
const timeout = 3_000;
const concurrency = 4;

async function runDelta(patch: string, width: number, cwd: string, cancelled: AbortSignal): Promise<string | undefined> {
	if (cancelled.aborted) return;
	try {
		const child = Bun.spawn([
			"delta", "--paging=never", `--width=${width}`, "--line-fill-method=spaces", "--detect-dark-light=never",
		], {
			cwd, stdin: new Blob([patch]), stdout: "pipe", stderr: "ignore",
			env: { ...process.env, COLUMNS: String(width) },
		});
		const reader = child.stdout.getReader();
		const deadline = AbortSignal.any([cancelled, AbortSignal.timeout(timeout)]);
		const stop = () => {
			child.kill(9);
			void reader.cancel().catch(() => {});
		};
		deadline.addEventListener("abort", stop, { once: true });
		let exited = false;
		try {
			const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
			let bytes = 0;
			let output = "";
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				bytes += chunk.value.byteLength;
				if (bytes > outputLimit) return;
				output += decoder.decode(chunk.value, { stream: true });
			}
			const status = await child.exited;
			exited = true;
			if (status !== 0 || deadline.aborted) return;
			return output + decoder.decode();
		} finally {
			deadline.removeEventListener("abort", stop);
			if (!exited && !deadline.aborted) stop();
			reader.releaseLock();
		}
	} catch {
		return;
	}
}

export function createDeltaCache(repaint: () => void, fitLine: (line: string, width: number) => string) {
	const ready = new Map<string, CacheEntry>();
	const pending = new Map<string, Promise<readonly string[] | undefined>>();
	let controller = new AbortController();
	let cacheBytes = 0;
	let atCapacity = false;

	function render(patch: string, width: number, cwd: string): DeltaRender {
		if (!patch || patch.length > patchLimit || width < 1) return;
		width = Math.floor(width);
		const key = `${cwd}\0${width}\0${patch}`;
		const hit = ready.get(key);
		if (hit) {
			ready.delete(key);
			ready.set(key, hit);
			return hit.lines;
		}
		const existing = pending.get(key);
		if (existing) return existing;
		if (Buffer.byteLength(patch) > patchLimit) return;
		if (pending.size >= concurrency) {
			atCapacity = true;
			return;
		}

		const { signal } = controller;
		const job = Promise.resolve().then(async () => {
			const output = await runDelta(patch, width, cwd, signal);
			if (signal.aborted) return;
			let bytes = 2 * key.length;
			let lines: string[] | undefined;
			if (output !== undefined && bytes + 2 * output.length <= cacheLimit) {
				bytes += 2 * output.length;
				lines = output.split("\n");
				if (lines.at(-1) === "") lines.pop();
				let yieldAt = performance.now() + 8;
				for (let index = 0; index < lines.length; index++) {
					lines[index] = fitLine(lines[index]!, width);
					if (index % 256 === 255 && performance.now() >= yieldAt) {
						await Bun.sleep(0);
						if (signal.aborted) return;
						yieldAt = performance.now() + 8;
					}
				}
			}
			while (cacheBytes + bytes > cacheLimit && ready.size) {
				const first = ready.keys().next().value!;
				cacheBytes -= ready.get(first)!.bytes;
				ready.delete(first);
			}
			ready.set(key, { lines, bytes });
			cacheBytes += bytes;
			return lines;
		}).finally(() => {
			if (signal.aborted) return;
			pending.delete(key);
			if (ready.get(key)?.lines || atCapacity) {
				atCapacity = false;
				repaint();
			}
		});
		pending.set(key, job);
		return job;
	}

	return {
		render,
		clear() {
			controller.abort();
			controller = new AbortController();
			pending.clear();
			ready.clear();
			cacheBytes = 0;
			atCapacity = false;
			repaint();
		},
	};
}
