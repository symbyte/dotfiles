import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { backgroundWriteRefusal, delegationRefusal } from "../gate.ts";

describe("the top-level session cannot change code", () => {
	test("a hashline edit to a TypeScript file is refused, naming the file", () => {
		const reason = delegationRefusal("main", "edit", { input: "*** Begin Patch\n[apps/web/foo.tsx#2A2A]\nPUT 1.=1:\n+x\n*** End Patch\n" });
		expect(reason).toContain("apps/web/foo.tsx");
		expect(reason).toContain("implementer");
	});

	test("a write to a TypeScript file is refused", () => {
		expect(delegationRefusal("main", "write", { path: "src/a.ts", content: "" })).toContain("src/a.ts");
	});

	test("a Vue component write is refused", () => {
		expect(delegationRefusal("main", "write", { path: "src/Screen.vue", content: "<template />" })).toContain("src/Screen.vue");
	});

	test("a new extensionless script with a shebang is refused", () => {
		const reason = delegationRefusal("main", "write", { path: "run", content: "#!/bin/sh\nexit 0\n" });
		expect(reason).toContain("change to run was refused");
		expect(reason).toContain(".vue");
		expect(reason).toContain(".yml");
		expect(reason).toContain("shebang");
	});

	test("an ast_edit over a directory is refused", () => {
		expect(delegationRefusal("main", "ast_edit", { paths: ["src"], ops: [] })).toContain("src");
	});

	test("only the code files of a mixed edit are named", () => {
		const reason = delegationRefusal("main", "edit", { input: "[README.md#1111]\nPUT 1.=1:\n+x\n[src/b.ts#2222]\nPUT 1.=1:\n+y\n" });
		expect(reason).toContain("src/b.ts");
		expect(reason).not.toContain("README.md");
	});
});

describe("the top-level session can still write meta files", () => {
	test.each([
		["markdown", "write", { path: "PLAN.md", content: "" }],
		["an internal URL", "write", { path: "local://x.md", content: "" }],
		["JSON", "edit", { input: "[package.json#AB12]\nPUT 1.=1:\n+{}\n" }],
		["text", "write", { path: "notes.txt", content: "" }],
		["YAML", "write", { path: "secrets.yml", content: "enabled: false\n" }],
		["TOML", "write", { path: "tool.toml", content: "enabled = false\n" }],
		["INI", "write", { path: "tool.ini", content: "enabled = false\n" }],
		["Git ignore rules", "write", { path: ".gitignore", content: "cache/\n" }],
		["EditorConfig", "write", { path: ".editorconfig", content: "root = true\n" }],
		["Dockerfile", "write", { path: "Dockerfile", content: "FROM scratch\n" }],
		["Makefile", "write", { path: "Makefile", content: "all:\n" }],
	])("%s", (_case, toolName, input) => {
		expect(delegationRefusal("main", toolName, input)).toBeUndefined();
	});

	test("tools that do not write files are not refused", () => {
		expect(delegationRefusal("main", "read", { path: "src/a.ts" })).toBeUndefined();
	});
});

describe("brief output in a kickoff session", () => {
	const homeState = join(homedir(), ".local", "state");
	let previousStateHome: string | undefined;

	beforeEach(() => {
		previousStateHome = process.env.XDG_STATE_HOME;
		delete process.env.XDG_STATE_HOME;
	});

	afterEach(() => {
		if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = previousStateHome;
	});

	test.each([
		["an absolute brief HTML path", join(homeState, "brief", "ENG-1.html")],
		["a home-relative brief HTML path", "~/.local/state/brief/ENG-1.html"],
		["a nested brief HTML path relative to the working directory", "brief/nested/ENG-1.html"],
	])("allows a write to %s", (_case, path) => {
		expect(delegationRefusal("main", "write", { path, content: "" }, homeState)).toBeUndefined();
	});

	test.each([
		["HTML in another state folder", join(homeState, "other", "x.html")],
		["HTML in a sibling folder with the same prefix", join(homeState, "brief-old", "x.html")],
		["HTML reached by traversing out of the brief folder", `${homeState}/brief/../other/x.html`],
	])("still refuses a write to %s", (_case, path) => {
		expect(delegationRefusal("main", "write", { path, content: "" }, homeState)).toContain(`change to ${path} was refused`);
	});

	test("XDG_STATE_HOME moves the brief exemption out of the default state folder", () => {
		process.env.XDG_STATE_HOME = join(homedir(), "custom-state");
		const customPage = join(process.env.XDG_STATE_HOME, "brief", "ENG-1.html");
		const defaultPage = join(homeState, "brief", "ENG-1.html");
		expect(delegationRefusal("main", "write", { path: customPage, content: "" })).toBeUndefined();
		expect(delegationRefusal("main", "write", { path: defaultPage, content: "" })).toContain(`change to ${defaultPage} was refused`);
	});

	test("allows a background Bash redirection to a brief page", () => {
		expect(backgroundWriteRefusal("bash", { command: "printf x > ~/.local/state/brief/ENG-1.html", async: true }, homeState)).toBeUndefined();
	});

	test("still refuses a background Bash redirection to a similarly named sibling folder", () => {
		expect(backgroundWriteRefusal("bash", { command: "printf x > brief-old/x.html", async: true }, homeState)).toContain("change to brief-old/x.html was refused");
	});
});

test("a subagent can change code", () => {
	expect(delegationRefusal("sub", "edit", { input: "[src/a.ts#8B8A]\nPUT 1.=1:\n+x\n" })).toBeUndefined();
});
