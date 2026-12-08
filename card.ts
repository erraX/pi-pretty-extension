/**
 * The tool-call card: one hairline-bounded block per model request.
 *
 * One card for the calls of one model request: no header — the block itself
 * is the request. The top hairline carries the request number right-aligned
 * (`#3`, dim), plus a ▸ while collapsed detail waits. One self-sufficient
 * row per call leads with the lead glyph — the tool's icon, swapped for the
 * spinner while the call runs and for ✗ when it fails — and ends with its
 * duration. Expanded, a call's detail hangs directly under its own row: a
 * short rule, the `start → end` time, then the highlighted blocks.
 *
 * Cards are transparent outside failures: a full-width hairline above and
 * below (a tone just off the background, the error color when the card
 * failed) and a quarter-block status stripe leading every row. A failed call
 * tints its rows with a faint error fill padded to the content width —
 * inside a merged card only the failed member's rows — while the hairlines
 * keep the pure error foreground.
 *
 * The theme reaches this module through CardTheme; pi's Theme is adapted in
 * index.ts, tests use a fake.
 */

import { clockLabel, clockRange, durationLabel } from "./time.ts";
import type { ToolSummaryPart, ToolView } from "./types.ts";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "./width.ts";

export type CallStatus = "running" | "completed" | "error";

/** The slice of the renderer's theme the card paints with. */
export interface CardTheme {
	appearance?: "dark" | "light";
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	fgLiteral(literal: string, text: string): string;
	bgLiteral(literal: string, text: string): string;
	/** Mix two theme colors, `amount` of the second into the first. */
	fgMix(first: string, second: string, amount: number, text: string): string;
	bold(text: string): string;
	/** Syntax-highlight one detail block; absent, blocks render in toolOutput. */
	highlight?(text: string, lang: string): string[];
}

/** One call inside a card: its view, its state, and its wall-clock span. */
export interface CardMember {
	status: CallStatus;
	view: ToolView;
	startedAt?: number;
	endedAt?: number;
}

/** Braille spinner cycle, shared by the running tool card and the composer. */
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * While a call runs, its card animates: the left accent breathes between the
 * theme accent and the card fill over one pulse cycle, and a spinning frame
 * takes the tool icon's slot.
 */
export const TOOL_RUN_PULSE_MS = 1600;
export const TOOL_RUN_FRAME_MS = 80;

function pulseAmount(at: number): number {
	const wave = (1 - Math.cos((2 * Math.PI * (at % TOOL_RUN_PULSE_MS)) / TOOL_RUN_PULSE_MS)) / 2;
	return 0.85 * wave;
}

function cardChrome(theme: CardTheme, status: CallStatus, width: number, at: number) {
	const color = status === "error" ? "error" : status === "running" ? "muted" : "toolTitle";
	const contentWidth = Math.max(1, width - 2);
	// A failed row fills with a faint error tint, padded to the content
	// width so the fill reads as one panel.
	const fill = theme.appearance === "light" ? "okhsl(25 50% 93%)" : "okhsl(25 25% 15%)";
	const stripe = (rowStatus: CallStatus) =>
		rowStatus === "running"
			? theme.fgMix("accent", "borderMuted", pulseAmount(at), "▎")
			: theme.fg(rowStatus === "error" ? "error" : "success", "▎");
	// The stripe indents one cell to the body-text column; the content keeps
	// the composer/user-message text column. A row paints with the status it is
	// given — the card's own, or a merged member's — and tints when that status
	// is an error; a caller passes tinted: false to keep a row chrome-level.
	const row = (content: string, rowStatus: CallStatus = status, tinted = rowStatus === "error") => {
		const body = truncateToWidth(content, Math.max(1, contentWidth - 1), "");
		if (!tinted) return " " + stripe(rowStatus) + body;
		const padded = body + " ".repeat(Math.max(0, contentWidth - 1 - visibleWidth(body)));
		return theme.bgLiteral(fill, " " + stripe(rowStatus) + padded);
	};
	const track = theme.appearance === "light" ? "okhsl(248 3% 90%)" : "okhsl(237 7% 33%)";
	const hairline = status === "error" ? theme.fg("error", "─".repeat(width)) : theme.fgLiteral(track, "─".repeat(width));
	// The top hairline carries the card's dim tag right-aligned between the
	// dashes — the request number, plus a ▸ while collapsed detail waits. An
	// empty tag is the plain hairline.
	const edge = (tag: string) => {
		if (!tag) return hairline;
		const dashes = (count: number) =>
			status === "error" ? theme.fg("error", "─".repeat(count)) : theme.fgLiteral(track, "─".repeat(count));
		const left = Math.max(0, width - visibleWidth(tag) - 3);
		return truncateToWidth(dashes(left) + theme.fg("dim", ` ${tag}`) + dashes(2), width, "");
	};
	return {
		color,
		contentWidth,
		row,
		top: hairline,
		bottom: hairline,
		edge,
		rule: (tinted?: boolean) => row(theme.fg("borderMuted", "─".repeat(contentWidth)), status, tinted),
	};
}

/** Role colors for a structured summary: the name recedes, the command or target leads, the args stay grey. */
function partColor(status: CallStatus, role: ToolSummaryPart["role"]): string {
	if (role === "name") return "dim";
	if (status === "error") return "error";
	if (role === "args") return "toolOutput";
	return status === "running" ? "muted" : "toolTitle";
}

/**
 * The row's lead slot: one width-1 glyph plus two spaces in every state — the
 * tool's nerd font icon once settled, a spinning frame while the call runs,
 * ✗ when it failed. The glyph swaps in place, so a running or failed row and
 * its settled neighbours share one text column.
 */
function leadGlyph(theme: CardTheme, status: CallStatus, view: ToolView, at: number): string {
	// Two spaces after the glyph: one column reads cramped next to the wide ink.
	if (status === "running") return theme.fg("accent", `${SPINNER_FRAMES[Math.floor(at / TOOL_RUN_FRAME_MS) % SPINNER_FRAMES.length]}  `);
	if (status === "error") return theme.fg("error", "✗  ");
	return view.icon ? theme.fg("accent", `${view.icon}  `) : "";
}

/**
 * The summary's styled content: the lead glyph, then the text — structured
 * parts in their role colors when the view provides them, the plain summary
 * otherwise. Trailing diff counts (`+2 -1`) leave the summary color for the
 * diff added/removed colors.
 */
function summaryContent(theme: CardTheme, status: CallStatus, color: string, view: ToolView, text: string, at: number): string {
	const icon = leadGlyph(theme, status, view, at);
	let counts = "";
	if (view.stats) {
		const suffix = ` +${view.stats.added}${view.stats.removed > 0 ? ` -${view.stats.removed}` : ""}`;
		if (text.endsWith(suffix)) {
			text = text.slice(0, -suffix.length);
			counts = ` ${theme.fg("toolDiffAdded", `+${view.stats.added}`)}`;
			if (view.stats.removed > 0) counts += ` ${theme.fg("toolDiffRemoved", `-${view.stats.removed}`)}`;
		}
	}
	if (view.parts) {
		const body = view.parts.map((part) => theme.fg(partColor(status, part.role), part.text)).join("");
		return `${icon}${body}${counts}`;
	}
	return `${icon}${theme.fg(color, text)}${counts}`;
}

/** The Ctrl+O time row: `14:32:05 → 14:32:47`, just the start while the call runs. */
function timeLabel(member: CardMember): string | undefined {
	if (member.startedAt === undefined) return undefined;
	if (member.endedAt === undefined) return clockLabel(new Date(member.startedAt), true);
	return clockRange(new Date(member.startedAt), new Date(member.endedAt), true);
}

/** The collapsed row's trailing duration, dim: ` (42s)`, ticking up from the start while the call runs. */
function durationSuffix(theme: CardTheme, member: CardMember, at: number): string {
	if (member.startedAt === undefined) return "";
	return theme.fg("dim", ` (${durationLabel((member.endedAt ?? at) - member.startedAt)})`);
}

/**
 * The expanded detail as painted rows. A view's `detailBlocks` mark their
 * code with a language for the syntax highlighter; a view without blocks
 * renders its flat detail in `toolOutput`. Blocks keep their blank separator
 * line, matching the joined detail.
 */
function detailRows(theme: CardTheme, view: ToolView, width: number): string[] {
	const blocks = view.detailBlocks ?? [{ text: view.detail.trim() }];
	const rows: string[] = [];
	for (const block of blocks) {
		if (rows.length > 0) rows.push("");
		const painted = block.lang && theme.highlight
			? theme.highlight(block.text, block.lang)
			: block.text.split("\n").map((line) => theme.fg("toolOutput", line));
		for (const line of painted) {
			rows.push(...wrapTextWithAnsi(line, width));
		}
	}
	return rows;
}

/**
 * One card for the calls of one model request. Members render in call order;
 * a member without a request number renders the same layout, just without
 * the `#n` tag. The group status is running when any member runs, else error
 * when any failed.
 */
export function drawToolGroup(
	theme: CardTheme,
	members: readonly CardMember[],
	expanded: boolean,
	width: number,
	at: number,
	request?: number,
): readonly string[] {
	const status: CallStatus = members.some((member) => member.status === "running")
		? "running"
		: members.some((member) => member.status === "error")
			? "error"
			: "completed";
	const chrome = cardChrome(theme, status, width, at);
	const hasDetail = members.some((member) => timeLabel(member) !== undefined || member.view.detail.trim().length > 0);
	const tag = `${request !== undefined ? `#${request}` : ""}${!expanded && hasDetail ? " ▸" : ""}`.trim();
	const lines = [chrome.edge(tag)];
	for (const member of members) {
		const label = member.view.group?.label || member.view.summary;
		const suffix = durationSuffix(theme, member, at);
		const body = truncateToWidth(
			summaryContent(theme, member.status, chrome.color, member.view, label, at),
			Math.max(1, chrome.contentWidth - 1 - visibleWidth(suffix)),
			"…",
		);
		lines.push(chrome.row(body + suffix, member.status));
		if (!expanded) continue;
		const time = timeLabel(member);
		const detail = member.view.detail.trim();
		if (!time && !detail) continue;
		lines.push(chrome.rule(member.status === "error"));
		if (time) lines.push(chrome.row(theme.fg("dim", time), member.status));
		for (const row of detailRows(theme, member.view, chrome.contentWidth - 1)) {
			lines.push(chrome.row(row, member.status));
		}
	}
	lines.push(chrome.bottom);
	return lines;
}
