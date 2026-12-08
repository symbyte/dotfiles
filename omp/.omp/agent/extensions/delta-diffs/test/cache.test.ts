import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeltaCache, type DeltaRender } from "../render-cache";

const patch = "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n";
const nativeRows = ["native old", "native new"];

async function withDelta(script: string | undefined, check: (cwd: string, install: (body: string) => void) => Promise<void>) {
	const cwd = mkdtempSync(join(tmpdir(), "omp-delta-cache-"));
	const path = process.env.PATH;
	const install = (body: string) => writeFileSync(join(cwd, "delta"), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	try {
		process.env.PATH = cwd;
		if (script !== undefined) install(script);
		await check(cwd, install);
	} finally {
		if (path === undefined) delete process.env.PATH;
		else process.env.PATH = path;
		rmSync(cwd, { recursive: true, force: true });
	}
}

function displayed(result: DeltaRender) {
	return result === undefined || result instanceof Promise ? nativeRows : result;
}

for (const { name, script } of [
	{ name: "a delta process sleeping past the deadline", script: "/bin/sleep 5\nprintf 'late delta rows\\n'" },
	{ name: "a missing delta executable", script: undefined },
	{ name: "a non-zero delta exit despite partial output", script: "printf 'incomplete delta rows\\n'\nexit 2" },
	{ name: "delta output larger than the cache can hold", script: "exec /usr/bin/head -c 8388609 /dev/zero" },
]) {
	test(`${name} leaves native rows after the attempt settles`, async () => {
		await withDelta(script, async (cwd, install) => {
			const cache = createDeltaCache(() => {}, line => line);
			const result = cache.render(patch, 80, cwd);
			expect(displayed(result)).toEqual(nativeRows);
			expect(await result).toBeUndefined();
			install("printf 'new delta rows\\n'");
			const afterFailure = cache.render(patch, 80, cwd);
			expect(afterFailure).toBeUndefined();
			expect(displayed(afterFailure)).toEqual(nativeRows);
			cache.clear();
			expect(await cache.render(patch, 80, cwd)).toEqual(["new delta rows"]);
		});
	}, 4_500);
}

test("a large eligible render returns native rows under 50 ms while delta sleeps", async () => {
	await withDelta("printf 'started' > started\nexec /bin/sleep 5", async cwd => {
		const cache = createDeltaCache(() => {}, line => line);
		const largePatch = patch + `+${"x".repeat(240 * 1024)}\n`;
		const started = Promise.withResolvers<void>();
		const watcher = watch(cwd, (_event, filename) => {
			if (filename === "started") started.resolve();
		});
		const start = performance.now();
		const result = cache.render(largePatch, 80, cwd);
		const elapsed = performance.now() - start;
		console.log(`Large delta render returned in ${elapsed.toFixed(2)} ms`);
		try {
			expect(elapsed).toBeLessThan(50);
			expect(result).toBeInstanceOf(Promise);
			expect(displayed(result)).toEqual(nativeRows);
			await Promise.race([started.promise, Promise.resolve(result).then(() => { throw new Error("Delta finished without starting"); })]);
		} finally {
			watcher.close();
			cache.clear();
			expect(await result).toBeUndefined();
		}
	});
});

test("patches over 256 KiB in UTF-8 bytes skip delta", async () => {
	await withDelta("printf 'unexpected delta rows\\n'", async cwd => {
		const cache = createDeltaCache(() => {}, line => line);
		const largePatch = patch + `+${"é".repeat(128 * 1024)}\n`;
		expect(cache.render(largePatch, 80, cwd)).toBeUndefined();
	});
});

test("a successful render replaces native rows and reuses the cached output", async () => {
	await withDelta("printf 'delta old\\ndelta new\\n'", async (cwd, install) => {
		const repaints: (readonly string[])[] = [];
		const cache = createDeltaCache(() => {
			repaints.push(displayed(cache.render(patch, 80, cwd)));
		}, line => line);
		const result = cache.render(patch, 80, cwd);
		expect(displayed(result)).toEqual(nativeRows);
		expect(await result).toEqual(["delta old", "delta new"]);
		expect(repaints).toContainEqual(["delta old", "delta new"]);
		install("exit 2");
		expect(cache.render(patch, 80, cwd)).toEqual(["delta old", "delta new"]);
	});
});

test("a diff deferred by busy workers retries after a failed worker releases capacity", async () => {
	await withDelta("if [ \"$COLUMNS\" = 84 ]; then printf 'delta rows\\n'; else exit 2; fi", async cwd => {
		const repaint = Promise.withResolvers<void>();
		const cache = createDeltaCache(repaint.resolve, line => line);
		const busy = [80, 81, 82, 83].map(width => cache.render(patch, width, cwd));
		expect(displayed(cache.render(patch, 84, cwd))).toEqual(nativeRows);
		await repaint.promise;
		expect(await cache.render(patch, 84, cwd)).toEqual(["delta rows"]);
		await Promise.all(busy);
	});
});
