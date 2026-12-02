import { describe, expect, test } from "bun:test";
import { lint } from "../lint.ts";

const kindsIn = async (text: string): Promise<string[]> =>
	(await lint([{ name: "case.tsx", text }]))[0].map(finding => finding.kind);

describe("flags every route to an effect hook", () => {
	test.each([
		["named import call", 'import { useEffect } from "react";\nuseEffect(() => {}, []);', ["use"]],
		["aliased import call", 'import { useEffect as run } from "react";\nrun(() => {});', ["use"]],
		["hook passed as a value", 'import { useLayoutEffect } from "react";\nconst hooks = [useLayoutEffect];', ["use"]],
		["useInsertionEffect", 'import { useInsertionEffect } from "react";\nuseInsertionEffect(() => {});', ["use"]],
		["useEffectEvent", 'import { useEffectEvent } from "react";\nconst onTick = useEffectEvent(() => {});', ["use"]],
		["member on any object", "window.React.useEffect(() => {});", ["use"]],
		["computed string member", 'Lib["useEffect"](() => {});', ["use"]],
		["computed template member", "Lib[`useLayoutEffect`](() => {});", ["use"]],
		["destructured from any object", "const { useEffect } = Lib;\nuseEffect(() => {});", ["use"]],
		["namespace import", 'import * as React from "react";', ["load"]],
		["default import", 'import React from "react";', ["load"]],
		["subpath import", 'import { useState } from "react/index.js";', ["load"]],
		["require", 'const R = require("react");', ["load"]],
		["createRequire result", 'const R = createRequire(import.meta.url)("react");', ["load"]],
		["dynamic import", 'const R = await import("react");', ["load"]],
		["re-export by name", 'export { useEffect } from "react";', ["load"]],
		["re-export all", 'export * from "react";', ["load"]],
		["eslint disable comment", "// eslint-disable-next-line\nwindow.React.useEffect(() => {});", ["use"]],
		["oxlint blanket disable", "/* oxlint-disable */\nLib.useEffect(() => {});", ["use"]],
		["destructured from require", 'const { useEffect } = require("react");', ["use", "load"]],
	])("%s", async (_case, code, expected) => {
		expect((await kindsIn(code)).sort()).toEqual([...expected].sort());
	});
});

describe("allows code that only depends on effects", () => {
	test.each([
		["library hook", 'import { useQuery } from "@tanstack/react-query";\nuseQuery({ queryKey: ["a"] });'],
		["codebase hook built on an effect", 'import { useInterval } from "./use-interval";\nuseInterval(() => {}, 1000);'],
		["other React hooks", 'import { useState, useSyncExternalStore } from "react";\nuseState(0);'],
		["type-only namespace import", 'import type * as React from "react";\nlet node: React.ReactNode;'],
		["type-only named import", 'import { type ReactNode } from "react";'],
		["shadowed name", 'import { useEffect } from "react";\nfunction f(useEffect: () => void) { useEffect(); }'],
	])("%s", async (_case, code) => {
		expect(await kindsIn(code)).toEqual([]);
	});
});

test("an unparsable file is reported instead of passing silently", async () => {
	expect(await kindsIn("const = ;")).toEqual(["unparsable"]);
});

test("keys ignore formatting and locate code after multi-byte text", async () => {
	const [[compact], [spread]] = await lint([
		{ name: "a.tsx", text: 'const s = "héllo";\nLib.useEffect(() => { go(); }, [a]);' },
		{ name: "b.tsx", text: "Lib.useEffect(\n  () => {\n    go()\n  },\n  [a,],\n);" },
	]);
	expect(compact.key).toBe(spread.key);
	expect(compact.excerpt).toBe("Lib.useEffect(() => { go(); }, [a])");
});
