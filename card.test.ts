import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type CardMember, type CardTheme, SPINNER_FRAMES, TOOL_RUN_FRAME_MS, drawToolGroup } from "./card.ts";
import { visibleWidth } from "./width.ts";

/** ANSI codes per color role, so tests can assert who paints what. */
const CODES: Record<string, number> = {
	dim: 90,
	muted: 91,
	toolTitle: 92,
	toolOutput: 93,
	toolDiffAdded: 94,
	toolDiffRemoved: 95,
	accent: 96,
	success: 32,
	error: 31,
	borderMuted: 97,
};
const paint = (code: number, text: string) => `\x1b[${code}m${text}\x1b[39m`;

const theme = (appearance: "dark" | "light" = "dark"): CardTheme => ({
	appearance,
	fg: (color, text) => paint(CODES[color] ?? 39, text),
	bg: (color, text) => paint(CODES[color] ?? 49, text),
	fgLiteral: (_literal, text) => paint(38, text),
	bgLiteral: (_literal, text) => `\x1b[48;5;52m${text}\x1b[49m`,
	fgMix: (_a, _b, _amount, text) => paint(36, text),
	bold: (text) => `\x1b[1m${text}\x1b[22m`,
	highlight: (text) => text.split("\n").map((line) => paint(45, line)),
});

const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
const member = (view: Partial<CardMember["view"]>, status: CardMember["status"] = "completed", times: Partial<CardMember> = {}): CardMember => ({
	status,
	view: { summary: "bash git status", detail: "", icon: "\uf120", ...view },
	...times,
});

const bash = (command: string): Partial<CardMember["view"]> => ({
	summary: `bash ${command}`,
	icon: "\uf120",
	parts: [
		{ text: "BASH", role: "name" },
		{ text: ` ${command}`, role: "command" },
	],
});

describe("drawToolGroup", () => {
	it("collapses to hairlines around one row per call, tagged #n ▸", () => {
		const lines = drawToolGroup(
			theme(),
			[
				member({ ...bash("git status"), detail: "git status" }, "completed", { startedAt: 1000, endedAt: 2500 }),
				member({ summary: "edit a.ts +2 -1", icon: "\uf044", parts: [{ text: "EDIT", role: "name" }, { text: " a.ts", role: "target" }], stats: { added: 2, removed: 1 } }),
			],
			false,
			60,
			5000,
			2,
		);
		assert.equal(lines.length, 4);
		assert.match(strip(lines[0]), /^─+ #2 ▸──$/);
		assert.equal(strip(lines[0]).length, 60);
		assert.equal(strip(lines[1]), " ▎\uf120  BASH git status (1.5s)");
		assert.equal(strip(lines[2]), " ▎\uf044  EDIT a.ts +2 -1");
		assert.match(strip(lines[3]), /^─+$/);
	});

	it("colors the summary parts by role and the diff counts separately", () => {
		const [_, row] = drawToolGroup(
			theme(),
			[member({ summary: "edit a.ts +2 -1", icon: "\uf044", parts: [{ text: "EDIT", role: "name" }, { text: " a.ts", role: "target" }], stats: { added: 2, removed: 1 } })],
			false,
			60,
			0,
			1,
		);
		assert.ok(row.includes(paint(CODES.dim, "EDIT")));
		assert.ok(row.includes(paint(CODES.toolTitle, " a.ts")));
		assert.ok(row.includes(paint(CODES.toolDiffAdded, "+2")));
		assert.ok(row.includes(paint(CODES.toolDiffRemoved, "-1")));
		assert.ok(row.includes(paint(CODES.success, "▎")));
	});

	it("expands a call's detail under its own row: rule, time, then the blocks", () => {
		const start = new Date();
		const startedAt = start.getTime() - 1500;
		const lines = drawToolGroup(
			theme(),
			[member({ ...bash("npm test"), detail: "npm test", detailBlocks: [{ text: "npm test", lang: "bash" }, { text: "42 passed" }] }, "completed", { startedAt, endedAt: startedAt + 1500 })],
			true,
			60,
			startedAt + 2000,
			1,
		);
		const plain = lines.map(strip);
		assert.equal(plain[0].includes("#1"), true);
		assert.equal(plain[0].includes("▸"), false);
		assert.equal(plain[1], ` ▎\uf120  BASH npm test (1.5s)`);
		assert.match(plain[2], /^ ▎─+$/);
		assert.match(plain[3], /^ ▎\d{2}:\d{2}:\d{2} → \d{2}:\d{2}:\d{2}$/);
		assert.equal(plain[4], " ▎npm test");
		// Blocks keep their blank separator line, matching the joined detail.
		assert.equal(plain[5], " ▎");
		assert.equal(plain[6], " ▎42 passed");
		assert.match(plain[7], /^─+$/);
		assert.ok(lines[4].includes(paint(45, "npm test")));
	});

	it("keeps only the start time on a running call's time row", () => {
		const startedAt = Date.now() - 3000;
		const lines = drawToolGroup(theme(), [member({ ...bash("npm test"), detail: "npm test" }, "running", { startedAt })], true, 60, startedAt + 3000, 1);
		const plain = lines.map(strip);
		const time = plain.find((line) => /^\d{2}:/.test(line.slice(2)));
		assert.ok(time);
		assert.equal(time!.includes("→"), false);
	});

	it("animates a running call: spinner in the lead slot, pulse stripe, ticking duration", () => {
		const at = TOOL_RUN_FRAME_MS * 3;
		const [, row] = drawToolGroup(theme(), [member(bash("npm test"), "running", { startedAt: 0 })], false, 60, at, 1);
		assert.ok(row.includes(paint(CODES.accent, `${SPINNER_FRAMES[3]}  `)));
		assert.ok(row.includes(paint(36, "▎")));
		assert.match(strip(row), /\(\d+\.\ds\)$/);
		const later = drawToolGroup(theme(), [member(bash("npm test"), "running", { startedAt: 0 })], false, 60, at + 1000, 1);
		assert.notEqual(strip(later[1]).match(/\((\d+\.\ds)\)$/)?.[1], strip(row).match(/\((\d+\.\ds)\)$/)?.[1]);
	});

	it("marks a failed call with ✗, error hairlines and a tinted row", () => {
		const lines = drawToolGroup(theme(), [member({ ...bash("npm test"), detail: "exited 1" }, "error", { startedAt: 0, endedAt: 1000 })], false, 60, 2000, 1);
		assert.ok(lines[0].includes(paint(CODES.error, "─".repeat(53))));
		assert.ok(lines[1].includes(paint(CODES.error, "✗  ")));
		assert.ok(lines[1].startsWith("\x1b[48;5;52m"));
		assert.ok(lines[2].includes(paint(CODES.error, "─".repeat(60))));
		assert.match(strip(lines[1]), /✗ {2}BASH npm test \(1\.0s\) +$/);
	});

	it("truncates a long row but keeps the duration suffix", () => {
		const command = `grep -rn console ${"x".repeat(200)}`;
		const [, row] = drawToolGroup(theme(), [member(bash(command), "completed", { startedAt: 0, endedAt: 42_000 })], false, 50, 50_000, 1);
		// The ellipsis may spare one cell; the suffix always survives the cut.
		assert.ok(visibleWidth(row) <= 50 && visibleWidth(row) >= 49);
		assert.ok(strip(row).endsWith(" (42s)"));
	});

	it("keeps one text column across running, failed and settled rows", () => {
		const rows = drawToolGroup(
			theme(),
			[
				member(bash("one"), "completed", { startedAt: 0, endedAt: 1 }),
				member(bash("two"), "running", { startedAt: 0 }),
				member(bash("three"), "error", { startedAt: 0, endedAt: 1 }),
			],
			false,
			60,
			100,
			1,
		);
		const starts = rows.slice(1, 4).map((row) => strip(row).indexOf("BASH"));
		assert.deepEqual(starts, [starts[0], starts[0], starts[0]]);
		assert.ok(starts[0] > 2);
	});

	it("renders an untagged card without a request number", () => {
		const lines = drawToolGroup(theme(), [member(bash("ls"))], false, 60, 0);
		assert.match(strip(lines[0]), /^─+$/);
	});
});
