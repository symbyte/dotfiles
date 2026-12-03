import { describe, expect, test } from "bun:test";
import { type Case, codeAround, judge, readVerdicts } from "../judge.ts";

describe("reading the reviewer's reply", () => {
	test("keeps well-formed verdicts and drops the rest", () => {
		const reply = `Here you go:
[{"id": 0, "keep": true},
 {"id": 1, "keep": false, "rule": "narrates", "reason": "Restates the call."},
 {"id": 2, "keep": false, "rule": "vibes", "reason": "Unknown rule."},
 {"id": 3, "keep": false, "rule": "ticket"},
 {"id": 9, "keep": true},
 {"id": 0, "keep": false, "rule": "ticket", "reason": "A second verdict for id 0."}]`;
		expect([...readVerdicts(reply, 4)]).toEqual([
			[0, { keep: true }],
			[1, { keep: false, rule: "narrates", reason: "Restates the call." }],
		]);
	});

	test.each([["no JSON", "I think they are fine."], ["broken JSON", '[{"id": 0, "keep": tru']])("%s gives no verdicts", (_label, reply) => {
		expect(readVerdicts(reply, 1).size).toBe(0);
	});
});

const cases = (count: number): Case[] =>
	Array.from({ length: count }, (_, index) => ({ key: `k${index}`, path: "a.ts", line: index + 1, text: `comment ${index}`, code: "" }));

test("every comment is sent once, 25 to a call, and verdicts come back by key", async () => {
	const sent: number[] = [];
	const verdicts = await judge(async (_system, user) => {
		const ids = [...user.matchAll(/^### id (\d+):/gm)].map(match => Number(match[1]));
		sent.push(ids.length);
		return JSON.stringify(ids.map(id => ({ id, keep: false, rule: "narrates", reason: "r" })));
	}, cases(30));
	expect(sent.sort()).toEqual([25, 5]);
	expect(verdicts.size).toBe(30);
	expect(verdicts.get("k29")).toEqual({ keep: false, rule: "narrates", reason: "r" });
});

test("a failed call leaves its comments unjudged without losing the other batch", async () => {
	let calls = 0;
	const verdicts = await judge(async () => {
		calls++;
		if (calls === 1) throw new Error("rate limited");
		return JSON.stringify(Array.from({ length: 5 }, (_, id) => ({ id, keep: true })));
	}, cases(30));
	expect(verdicts.has("k0")).toBe(false);
	expect(verdicts.get("k25")).toEqual({ keep: true });
});

test("the reviewer sees the comment's lines marked among the code around them", () => {
	const text = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n");
	expect(codeAround(text, 5, 6).split("\n")).toEqual([
		"     2 line 2",
		"     3 line 3",
		"     4 line 4",
		">    5 line 5",
		">    6 line 6",
		...Array.from({ length: 8 }, (_, index) => `    ${String(index + 7).padStart(2)} line ${index + 7}`),
	]);
});
