import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CallInfo } from "./types.ts";
import { presentCall } from "./views.ts";

const env = { cwd: "/repo", home: "/home/user" };

const call = (
	name: string,
	args: Record<string, unknown> = {},
	status: CallInfo["status"] = "completed",
	extra: Partial<CallInfo> = {},
): CallInfo => ({ name, args, status, ...extra });

describe("tool summary", () => {
	it("starts with the tool name", () => {
		assert.equal(presentCall(call("read", { path: "src/main.ts", offset: 10, limit: 20 }), env).summary, "read main.ts offset 10 limit 20");
		assert.equal(presentCall(call("bash", { command: "git status" }), env).summary, "bash git status");
		assert.equal(presentCall(call("write", { path: "src/a.ts", content: "a\nb\n" }), env).summary, "write a.ts +2");
		assert.equal(
			presentCall(call("edit", { path: "src/a.ts", oldText: "a\n", newText: "b\nc\n" }), env).summary,
			"edit a.ts +2 -1",
		);
		assert.equal(presentCall(call("grep", { pattern: "presentTool" }), env).summary, "grep presentTool");
		assert.equal(presentCall(call("find", { pattern: "package.json" }), env).summary, "find package.json");
		assert.equal(presentCall(call("ls", { path: "src" }), env).summary, "ls src");
		assert.equal(
			presentCall(
				call("codemode", {
					code: "// @options: {\"timeout_ms\": 5000}\n\nconst out = await tools.read({ path: \"a.ts\" });\nreturn out;",
				}),
				env,
			).summary,
			'codemode const out = await tools.read({ path: "a.ts" });',
		);
		assert.equal(presentCall(call("codemode", { code: " " }), env).summary, "codemode");
		assert.equal(presentCall(call("custom-tool"), env).summary, "custom-tool");
	});

	it("a SKILL.md read names its skill, and the detail keeps the path", () => {
		const view = presentCall(call("read", { path: "/repo/.agents/skills/gh-issue/SKILL.md", offset: 5 }), env);
		assert.equal(view.summary, "read gh-issue skill offset 5");
		assert.ok(view.detail.includes("/repo/.agents/skills/gh-issue/SKILL.md"));
		assert.equal(presentCall(call("read", { path: "SKILL.md" }), env).summary, "read SKILL.md");
	});

	it("an MCP call names its server, tool, and key arguments", () => {
		const navigate = presentCall(
			call("mcp__chrome-devtools__navigate_page", { url: "https://localhost:3000" }, "completed", { provider: "chrome-devtools" }),
			env,
		);
		assert.equal(navigate.summary, 'mcp chrome-devtools navigate_page url: "https://localhost:3000"');
		assert.equal(
			presentCall(call("mcp__chrome-devtools__take_snapshot", {}, "completed", { provider: "chrome-devtools" }), env).summary,
			"mcp chrome-devtools take_snapshot",
		);
	});

	it("the default summary inlines scalar arguments and collapses the rest", () => {
		const view = presentCall(
			call("search_docs", { library: "BUI", count: 3, exact: false, options: { locale: "en" }, tags: ["a", "b"] }),
			env,
		);
		assert.equal(view.summary, 'search_docs library: "BUI" count: 3 exact: false options: {…} tags: […]');
	});

	it("the default summary shortens long string arguments", () => {
		assert.equal(
			presentCall(call("web_search", { query: "x".repeat(120) }), env).summary,
			`web_search query: "${"x".repeat(59)}…"`,
		);
	});

	it("the bash summary keeps the effect and drops plumbing", () => {
		assert.equal(presentCall(call("bash", { command: "FOO=1 npm run build" }), env).summary, "bash npm run build");
		assert.equal(presentCall(call("bash", { command: "a && b && c && d" }), env).summary, "bash a && b && c …");
		assert.equal(presentCall(call("bash", { command: "cd /repo && git status" }), env).summary, "bash git status");
	});

	it("the bash detail keeps the full command", () => {
		const command = "git checkout feat/x 2>&1 && GIT_EDITOR=true git rebase -i main";
		assert.ok(presentCall(call("bash", { command }), env).detail.includes(command));
	});

	it("groupable calls carry a kind, a row label, and a header", () => {
		const write = presentCall(call("write", { path: "src/a.ts", content: "a\nb\n" }), env);
		assert.equal(write.group?.kind, "write");
		assert.equal(write.group?.label, "a.ts +2");
		assert.equal(write.group?.header(2), "write 2 files");
		const read = presentCall(call("read", { path: "src/main.ts", offset: 10 }), env);
		assert.equal(read.group?.label, "main.ts offset 10");
		assert.equal(read.group?.header(3), "read 3 files");
		const edit = presentCall(call("edit", { path: "src/a.ts", oldText: "a\n", newText: "b\nc\n" }), env);
		assert.equal(edit.group?.label, "a.ts +2 -1");
		assert.equal(presentCall(call("custom-tool"), env).group, undefined);
	});

	it("builtin views carry nerd font icons, and edit/write carry diff stats", () => {
		assert.equal(presentCall(call("read", { path: "a.ts" }), env).icon, "\uf0f6");
		assert.equal(presentCall(call("write", { path: "a.ts", content: "x\n" }), env).icon, "\uf040");
		assert.equal(presentCall(call("edit", { path: "a.ts", oldText: "a\n", newText: "b\n" }), env).icon, "\uf044");
		assert.equal(presentCall(call("bash", { command: "ls" }), env).icon, "\uf120");
		assert.equal(presentCall(call("grep", { pattern: "x" }), env).icon, "\uf002");
		assert.equal(presentCall(call("codemode", { code: "return 1" }), env).icon, "\uf121");
		assert.equal(presentCall(call("custom-tool"), env).icon, "\uf0ad");
		assert.deepEqual(presentCall(call("write", { path: "a.ts", content: "x\ny\n" }), env).stats, { added: 2, removed: 0 });
		assert.deepEqual(presentCall(call("edit", { path: "a.ts", oldText: "a\n", newText: "b\nc\n" }), env).stats, {
			added: 2,
			removed: 1,
		});
		assert.equal(presentCall(call("read", { path: "a.ts" }), env).stats, undefined);
	});

	it("edit counts a details diff when the args carry no edits", () => {
		const view = presentCall(
			call("edit", { path: "a.ts" }, "completed", { details: { diff: "--- a/a.ts\n+++ b/a.ts\n-old\n+new\n+more" } }),
			env,
		);
		assert.deepEqual(view.stats, { added: 2, removed: 1 });
		assert.equal(view.summary, "edit a.ts +2 -1");
	});

	it("summaries split into styled parts: name, command or target, args", () => {
		assert.deepEqual(presentCall(call("bash", { command: "git checkout feat/x 2>&1 && git rebase -i main" }), env).parts, [
			{ text: "BASH", role: "name" },
			{ text: " git", role: "command" },
			{ text: " checkout feat/x", role: "args" },
			{ text: " && ", role: "args" },
			{ text: "git", role: "command" },
			{ text: " rebase -i main", role: "args" },
		]);
		assert.deepEqual(presentCall(call("read", { path: "src/main.ts", offset: 10 }), env).parts, [
			{ text: "READ", role: "name" },
			{ text: " main.ts", role: "target" },
			{ text: " offset 10", role: "args" },
		]);
		assert.deepEqual(presentCall(call("edit", { path: "src/a.ts", oldText: "a", newText: "b" }), env).parts, [
			{ text: "EDIT", role: "name" },
			{ text: " a.ts", role: "target" },
		]);
		assert.deepEqual(
			presentCall(call("mcp__chrome-devtools__navigate_page", { url: "https://x" }, "completed", { provider: "chrome-devtools" }), env).parts,
			[
				{ text: "MCP", role: "name" },
				{ text: " chrome-devtools navigate_page", role: "target" },
				{ text: ' url: "https://x"', role: "args" },
			],
		);
	});

	it("a codemode script lists its nested calls in the detail", () => {
		const view = presentCall(
			call("codemode", { code: "await tools.bash({ command: 'x' });" }, "completed", {
				output: "Script completed in 0.1s\n\ndone",
				details: {
					calls: [
						{ name: "read", status: "ok", durationMs: 12 },
						{ name: "bash", status: "error", durationMs: 30, error: "Command exited with code 7\ntail" },
					],
				},
			}),
			env,
		);
		assert.equal(view.summary, "codemode await tools.bash({ command: 'x' });");
		assert.ok(view.detail.includes("2 nested call(s):"));
		assert.ok(view.detail.includes("✓ read 0.01s"));
		assert.ok(view.detail.includes("✗ bash 0.03s — Command exited with code 7"));
		assert.ok(!view.detail.includes("tail"));
	});

	it("keeps the call target in the detail", () => {
		const read = presentCall(call("read", { path: "src/main.ts" }, "error"), env);
		assert.ok(read.detail.includes("src/main.ts"));
		const edit = presentCall(call("edit", { path: "src/a.ts", oldText: "a", newText: "b" }), env);
		assert.ok(edit.detail.includes("@@ replacement 1 @@"));
		assert.ok(edit.detail.includes("- a"));
		assert.ok(edit.detail.includes("+ b"));
	});

	it("code-carrying views mark their blocks with a language", () => {
		const bash = presentCall(call("bash", { command: "ls" }), env);
		assert.equal(bash.detailBlocks?.[0].lang, "bash");
		const codemode = presentCall(call("codemode", { code: "return 1" }), env);
		assert.equal(codemode.detailBlocks?.[0].lang, "javascript");
		const edit = presentCall(call("edit", { path: "a.ts", oldText: "a", newText: "b" }), env);
		assert.equal(edit.detailBlocks?.at(-1)?.lang, "diff");
		// Views without code carry no blocks; the card renders the flat detail.
		const read = presentCall(call("read", { path: "a.ts" }), env);
		assert.equal(read.detailBlocks, undefined);
	});
});
