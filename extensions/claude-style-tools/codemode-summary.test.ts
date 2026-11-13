import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatSummary } from "./bash-summary.ts";
import { callLabel, callsFromCode, fields, type NestedCall, summarizeCodemode } from "./codemode-summary.ts";

const sum = (code: string, calls?: NestedCall[]) => formatSummary(summarizeCodemode(code, calls).groups);
const call = (name: string, args: unknown, extra: Partial<NestedCall> = {}): NestedCall => ({
	name,
	args: typeof args === "string" ? args : JSON.stringify(args),
	status: "ok",
	...extra,
});

describe("from nested calls", () => {
	it("speaks the bash-summary vocabulary", () => {
		const calls = [
			call("read", { path: ".agents/skills/web-ui/SKILL.md" }),
			call("read", { path: "src/app/api.ts", offset: 10, limit: 40 }),
			call("bash", { command: "cd apps/web && git status --short" }),
			call("edit", { path: "src/x.ts", edits: [] }),
		];
		assert.equal(sum("", calls), "read web-ui/SKILL.md, app/api.ts:10-49; git status; edit x.ts");
	});
	it("folds chrome devtools into browser with counts", () => {
		const calls = [
			call("mcp__chrome_devtools__navigate_page", { pageId: 1, type: "url", url: "http://localhost:4000/settings?x=1" }),
			call("mcp__chrome_devtools__take_snapshot", { pageId: 1 }),
			call("mcp__chrome_devtools__click", { pageId: 1, uid: "3_1" }),
			call("mcp__chrome_devtools__take_snapshot", { pageId: 1 }),
			call("mcp__chrome_devtools__click", { pageId: 1, uid: "3_2" }),
			call("mcp__chrome_devtools__navigate_page", { pageId: 1, type: "reload" }),
		];
		assert.equal(formatSummary(summarizeCodemode("", calls).groups, undefined, 4, 4), "browser open localhost:4000/settings, snapshot ×2, click ×2, reload");
	});
	it("names tools proxied through an MCP gateway", () => {
		const calls = [
			call("mcp__gateway__call_readonly_tool", { name: "docs_search", arguments: { query: "deploy checklist", _user_goal: "x" } }),
			call("mcp__gateway__call_readonly_tool", { name: "docs_search", arguments: { query: "rollback" } }),
		];
		assert.equal(sum("", calls), 'docs search "deploy checklist", "rollback"');
		assert.equal(sum("", [call("mcp__gateway__search_tools", { query: "tickets" })]), 'gateway tools "tickets"');
		assert.equal(sum("", [call("mcp__web_search__web_search", { query: "pi codemode" })]), 'web search "pi codemode"');
	});
	it("handles previews cut at 200 chars", () => {
		const cut = '{"command":"git status --short; rg -n \\"foo\\" src; python3 release-notes.jso...';
		assert.deepEqual(fields(cut).command, 'git status --short; rg -n "foo" src; python3 release-notes.jso');
		assert.equal(sum("", [call("bash", cut)]), 'git status; search "foo"');
	});
	it("labels model calls and unknown tools", () => {
		assert.equal(sum("", [call("classify", "openai/gpt-5-mini")]), "model classify gpt-5-mini");
		assert.equal(sum("", [call("subagent", { agent: "scout", task: "find the renderer" })]), "subagent scout");
	});
	it("labels one call", () => {
		assert.equal(callLabel(call("edit", { path: "a/b/c.ts" })), "edit c.ts");
		assert.equal(callLabel(call("mcp__chrome_devtools__take_snapshot", { pageId: 1 })), "browser snapshot");
	});
});

describe("from the script source (call row, before any result)", () => {
	it("reads literal and computed fields", () => {
		const code = [
			"const b = 'apps/web/src/billing/';",
			"const [a, c] = await Promise.all([",
			"  tools.read({ path: b + 'by-state.tsx', offset: 1, limit: 80 }),",
			"  tools.read({ path: `${b}breakdown.tsx` }),",
			"]);",
			'await tools.bash({ command: "pnpm nx test web billing" });',
		].join("\n");
		assert.deepEqual(callsFromCode(code)[0], { name: "read", args: '{"path":"apps/web/src/billing/by-state.tsx","offset":1,"limit":80}' });
		assert.equal(sum(code), "read by-state.tsx:1-80, breakdown.tsx; nx test web");
	});
	it("leaves out values it cannot know", () => {
		assert.equal(sum("for (const p of files) await tools.read({ path: dir + p });"), "read");
	});
	it("falls back to the first statement when no tool is called", () => {
		assert.equal(sum("// @options: {\"timeout_ms\": 1000}\nconst xs = [1, 2, 3];\nreturn xs.map((x) => x * 2);"), "js const xs = [1, 2, 3]");
	});
	it("prefers the finished calls over the source", () => {
		assert.equal(sum("await tools.read({ path: p })", [call("read", { path: "real.ts" })]), "read real.ts");
	});
});
