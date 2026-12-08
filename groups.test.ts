import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildGroups, parseMcp, resultText } from "./groups.ts";

const user = (id: string) => ({ type: "message", id, message: { role: "user", content: "hi" } });
const assistant = (id: string, ...calls: [string, string][]) => ({
	type: "message",
	id,
	message: {
		role: "assistant",
		timestamp: 1000,
		content: calls.map(([callId, name]) => ({ type: "toolCall", id: callId, name, arguments: { command: "ls" } })),
	},
});
const result = (id: string, callId: string, isError = false, timestamp = 2000, durationMs = 500) => ({
	type: "message",
	id,
	message: {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text: "out" }],
		isError,
		timestamp,
		durationMs,
	},
});

describe("buildGroups", () => {
	it("groups one assistant message's calls into a request-numbered card", () => {
		const { byId } = buildGroups(
			[user("u1"), assistant("a1", ["c1", "bash"], ["c2", "edit"]), result("r1", "c1"), result("r2", "c2")],
			{ idle: true, liveStarts: new Map() },
		);
		const one = byId.get("c1");
		const two = byId.get("c2");
		assert.equal(one?.group.request, 1);
		assert.equal(two?.group.request, 1);
		assert.deepEqual(
			one?.group.members.map((m) => m.id),
			["c1", "c2"],
		);
		assert.equal(one?.group.members[0]?.id, "c1");
		assert.equal(one?.member.status, "completed");
		assert.equal(one?.member.endedAt, 2000);
	});

	it("numbers requests per turn and resets at the next user message", () => {
		const { byId } = buildGroups(
			[
				user("u1"),
				assistant("a1", ["c1", "bash"]),
				result("r1", "c1"),
				assistant("a2", ["c2", "bash"]),
				result("r2", "c2"),
				user("u2"),
				assistant("a3", ["c3", "bash"]),
			],
			{ idle: false, liveStarts: new Map() },
		);
		assert.equal(byId.get("c1")?.group.request, 1);
		assert.equal(byId.get("c2")?.group.request, 2);
		assert.equal(byId.get("c3")?.group.request, 1);
	});

	it("marks a failed result and settles a resultless call when idle", () => {
		const entries = [user("u1"), assistant("a1", ["c1", "bash"], ["c2", "bash"]), result("r1", "c1", true)];
		const idle = buildGroups(entries, { idle: true, liveStarts: new Map() });
		assert.equal(idle.byId.get("c1")?.member.status, "error");
		assert.equal(idle.byId.get("c2")?.member.status, "error");
		const busy = buildGroups(entries, { idle: false, liveStarts: new Map() });
		assert.equal(busy.byId.get("c2")?.member.status, "running");
	});

	it("derives wall-clock spans from the result, preferring live starts", () => {
		const entries = [user("u1"), assistant("a1", ["c1", "bash"]), result("r1", "c1", false, 10_000, 1500)];
		const replayed = buildGroups(entries, { idle: true, liveStarts: new Map() });
		assert.equal(replayed.byId.get("c1")?.member.startedAt, 8500);
		const live = buildGroups(entries, { idle: true, liveStarts: new Map([["c1", 8000]]) });
		assert.equal(live.byId.get("c1")?.member.startedAt, 8000);
	});
});

describe("helpers", () => {
	it("resultText joins the text blocks", () => {
		assert.equal(
			resultText({ content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }], isError: false, timestamp: 0 }),
			"a\nb",
		);
		assert.equal(resultText(undefined), undefined);
	});

	it("parseMcp parses the server and tool out of the name", () => {
		assert.deepEqual(parseMcp("mcp__chrome-devtools__take_snapshot"), { server: "chrome-devtools", tool: "take_snapshot" });
		assert.deepEqual(parseMcp("mcp__dev_radius__search"), { server: "dev_radius", tool: "search" });
		assert.equal(parseMcp("bash"), undefined);
	});
});
