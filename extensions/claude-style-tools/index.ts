/**
 * Compact, Claude Code-style tool rows for the built-in tools. Collapsed, a call is
 * one header line plus at most one output line:
 *
 *   ● Bash(uv run pytest -q tests/) · 48 lines · 11.5s
 *     ⎿  ===== 333 passed in 6.80s =====
 *   ● Bash(edit api-path.ts; write state.tsx; nx test web) · in apps/…/billing · 8.2s
 *   ● Read(src/app/settings.py:10-49) · 40 lines
 *   ● Update(src/app/history.py) · +12 −3
 *
 * - The summary (line count, matches, diff stats) sits on the header line.
 * - Bash keeps only the last non-empty output line; failed calls show a few red lines.
 * - Bash shows a one-line command as is. Chains, multi-line commands and inline
 *   scripts (`python3 - <<EOF`) show what they do instead (bash-summary.ts):
 *   files read/edited/written, searches, test and tool runs, git subcommands.
 *   A leading `cd <dir> &&` moves to the header as `· in ~/…/dir`, or disappears
 *   when <dir> is the cwd.
 * - Codemode hides the script and lists what its nested tool calls did, in the same
 *   words (codemode-summary.ts), plus the first output line or the first failed call:
 *     ● Codemode(read SKILL.md; browser open localhost:4000, snapshot ×2) · 1 failed · 3.1s
 *       ⎿  ✗ browser click: No element with uid 3_14
 * - ctrl+o (app.tools.expand) or a click shows the full command, output and diff.
 * - Same status background as pi's default panel (toolPendingBg / toolSuccessBg /
 *   toolErrorBg), without its blank top/bottom rows (PANEL_PADDING_Y).
 *
 * Render-only: uses pi.registerToolRenderer, so tool execution, prompt guidelines and
 * other extensions' tool overrides (pi-colours' bash) are untouched. Tools not in
 * SPECS keep their own rendering.
 *
 * The header needs the result, but pi draws the call slot before the result exists.
 * So the call slot draws the header while the tool runs, and once the result is final
 * the result slot draws header + body and the call slot renders nothing.
 */

import { relative, resolve } from "node:path";
import { homedir } from "node:os";
import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { formatReadLineRange, highlightCode, renderDiff } from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { formatSummary, type Summary, summarizeBash } from "./bash-summary.ts";
import { callLabel, type NestedCall, summarizeCodemode } from "./codemode-summary.ts";

/** Red lines shown for a failed call while collapsed. */
const ERROR_PREVIEW_LINES = 3;
/** Only show durations that are worth reading. */
const MIN_DURATION_MS = 1000;
/** Blank rows above/below each panel; pi's default panel uses 1. */
const PANEL_PADDING_Y = 0;

const BULLET = "●";
const SEP = " · ";
const GUTTER_FIRST = "  ⎿  ";
const GUTTER_REST = "     ";

type Ctx = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type Result = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];
type Args = any;

/** What a tool shows; every string may carry theme colours. */
interface Spec {
	title: string;
	/** Inside the parentheses; truncated to fit. `result` is set once the call has one. */
	target(args: Args, theme: Theme, ctx: Ctx, result?: Result): string;
	/** After the target, inside the parentheses; never truncated. */
	targetMore?(args: Args, theme: Theme, ctx: Ctx, result?: Result): string;
	/** First header extra, before the summary (bash: `in <dir>`). */
	where?(args: Args, theme: Theme, ctx: Ctx): string;
	/** Collapsed, successful result: header summary and at most a line or two of body. */
	collapsed(result: Result, theme: Theme, ctx: Ctx): { summary?: string; lines?: string[] };
	/** Expanded, successful result: full body (the header keeps the collapsed summary). */
	expanded(result: Result, theme: Theme, ctx: Ctx): string[];
	/** Expanded header: full multi-line target shown as plain body lines instead. */
	expandedPrelude?(args: Args, theme: Theme, ctx: Ctx): string[];
	/** Expanded header target when a prelude is shown; default none. */
	expandedTarget?(args: Args, theme: Theme, ctx: Ctx, result?: Result): string;
	/** Body while running (bash streams output). */
	partial?(result: Result, theme: Theme, ctx: Ctx): string[];
	/** Collapsed failure lines; defaults to the first few. */
	errorLines?(lines: string[]): string[];
	/** Failure text; defaults to the result text. */
	errorText?(result: Result): string;
	/** Expanded failure: lines between the prelude and the red failure text (codemode: its calls). */
	errorDetails?(result: Result, theme: Theme, ctx: Ctx): string[];
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

/** A component whose lines are computed for the actual width, cached per width. */
class Lines implements Component {
	private cache?: { width: number; lines: string[] };
	private readonly build: (width: number) => string[];
	constructor(build: (width: number) => string[]) {
		this.build = build;
	}
	render(width: number): string[] {
		if (this.cache?.width !== width) this.cache = { width, lines: this.build(width) };
		return this.cache.lines;
	}
	invalidate(): void {
		this.cache = undefined;
	}
}

const EMPTY = new Lines(() => []);

function stack(...parts: Component[]): Component {
	return new Lines((width) => parts.flatMap((p) => p.render(width)));
}

/** Fit one styled line into `width`: truncate when collapsed, wrap when expanded. */
function fit(line: string, width: number, wrap: boolean): string[] {
	if (width <= 0) return [""];
	return wrap ? wrapTextWithAnsi(line, width) : [truncateToWidth(line, width, "…")];
}

/** Status-coloured panel; horizontal padding follows the outputPad setting. */
function panel(theme: Theme, ctx: Ctx, content: Component): Component {
	const bg = ctx.isPartial ? "toolPendingBg" : ctx.isError ? "toolErrorBg" : "toolSuccessBg";
	const box = new Box(ctx.outputPad, PANEL_PADDING_Y, (text: string) => theme.bg(bg, text));
	box.addChild(content);
	return box;
}

/** `● Title(target more) · where · summary · 1.2s`; only the target is truncated. */
function header(theme: Theme, ctx: Ctx, title: string, target: string, more = "", summary = "", where = ""): Component {
	const bulletColor = ctx.isError ? "error" : ctx.isPartial ? "muted" : "success";
	const extras: string[] = [];
	if (where) extras.push(where);
	if (summary) extras.push(summary);
	if (ctx.durationMs !== undefined && ctx.durationMs >= MIN_DURATION_MS) {
		extras.push(theme.fg("dim", `${(ctx.durationMs / 1000).toFixed(1)}s`));
	} else if (ctx.isPartial && ctx.executionStarted) {
		extras.push(theme.fg("dim", "running"));
	}
	const head = `${theme.fg(bulletColor, BULLET)} ${theme.fg("toolTitle", theme.bold(title))}`;
	const tail = extras.map((e) => theme.fg("dim", SEP) + e).join("");

	return new Lines((width) => {
		if (!target) return [truncateToWidth(head + tail, width, "…")];
		const fixed = visibleWidth(head + more + tail) + 2; // 2 = "(" + ")"
		const shown = truncateToWidth(target, Math.max(8, width - fixed), "…");
		return [truncateToWidth(`${head}${theme.fg("dim", "(")}${shown}${more}${theme.fg("dim", ")")}${tail}`, width, "…")];
	});
}

/** Body lines under the `⎿` gutter; `plain` indents without the `⎿` (command text, not output). */
function body(lines: string[], wrap: boolean, plain = false): Component {
	if (lines.length === 0) return EMPTY;
	return new Lines((width) => {
		const inner = width - GUTTER_FIRST.length;
		const out: string[] = [];
		lines.forEach((line, i) => {
			fit(line, inner, wrap).forEach((part, j) => {
				out.push((i === 0 && j === 0 && !plain ? GUTTER_FIRST : GUTTER_REST) + part);
			});
		});
		return out;
	});
}

function renderersFor(spec: Spec): ToolRenderers {
	const head = (args: Args, theme: Theme, ctx: Ctx, summary = "", result?: Result) =>
		header(
			theme,
			ctx,
			spec.title,
			spec.target(args, theme, ctx, result),
			spec.targetMore?.(args, theme, ctx, result) ?? "",
			summary,
			spec.where?.(args, theme, ctx) ?? "",
		);

	/** Expanded header: with a prelude (full command or script) below it, or the plain header. */
	const expandedTop = (args: Args, theme: Theme, ctx: Ctx, summary: string, result: Result) => {
		const prelude = spec.expandedPrelude?.(args, theme, ctx) ?? [];
		if (!prelude.length) return head(args, theme, ctx, summary, result);
		const target = spec.expandedTarget?.(args, theme, ctx, result) ?? "";
		return stack(header(theme, ctx, spec.title, target, "", summary, spec.where?.(args, theme, ctx) ?? ""), body(prelude, true, true));
	};

	return {
		renderShell: "self",
		renderCall(args, theme, ctx) {
			// Once final, the result slot draws the header (with its summary).
			if (!ctx.isPartial) return EMPTY;
			return panel(theme, ctx, head(args, theme, ctx));
		},
		renderResult(result, opts, theme, ctx) {
			const args = ctx.args;
			if (opts.isPartial) {
				const lines = spec.partial?.(result, theme, ctx) ?? [];
				return lines.length ? panel(theme, ctx, body(lines, false)) : EMPTY;
			}
			if (ctx.isError) {
				const all = nonEmptyLines(spec.errorText?.(result) ?? textOf(result)).map((l) => theme.fg("error", l));
				if (!opts.expanded) {
					const lines = (spec.errorLines ?? ((l) => l.slice(0, ERROR_PREVIEW_LINES)))(all);
					return panel(theme, ctx, stack(head(args, theme, ctx, "", result), body(lines, false)));
				}
				const details = spec.errorDetails?.(result, theme, ctx) ?? [];
				return panel(theme, ctx, stack(expandedTop(args, theme, ctx, "", result), body([...details, ...all], true)));
			}
			const { summary = "", lines = [] } = spec.collapsed(result, theme, ctx);
			if (!opts.expanded) return panel(theme, ctx, stack(head(args, theme, ctx, summary, result), body(lines, false)));
			return panel(theme, ctx, stack(expandedTop(args, theme, ctx, summary, result), body(spec.expanded(result, theme, ctx), true)));
		},
	};
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textOf(result: Result): string {
	return result.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n");
}

function displayPath(raw: unknown, cwd: string): string {
	if (typeof raw !== "string" || !raw) return "…";
	const abs = resolve(cwd, raw);
	const rel = relative(cwd, abs);
	if (rel === "") return ".";
	if (!rel.startsWith("..")) return rel;
	const home = homedir();
	return abs.startsWith(home) ? `~${abs.slice(home.length)}` : abs;
}

function nonEmptyLines(text: string): string[] {
	return text.split("\n").filter((l) => stripTerminalSequences(l).trim() !== "");
}

function plural(n: number, word: string, many = `${word}s`): string {
	return `${n} ${n === 1 ? word : many}`;
}

const muted = (theme: Theme, s: string) => theme.fg("muted", s);
const output = (theme: Theme, lines: string[]) => lines.map((l) => theme.fg("toolOutput", l));

// ---------------------------------------------------------------------------
// Bash
// ---------------------------------------------------------------------------

const LEADING_CD = /^cd\s+("[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;)\s*/;

/** Split a leading `cd <dir> &&` (or `;`) off the command; `dir` is unset when it is the cwd. */
function splitCommand(args: Args, cwd: string): { dir?: string; lines: string[] } {
	const raw = String(args?.command ?? "").trim();
	const m = raw.match(LEADING_CD);
	if (!m) return { lines: raw.split("\n") };
	const target = m[1].replace(/^(["'])(.*)\1$/, "$2").replace(/^~(?=\/|$)/, homedir());
	const abs = resolve(cwd, target);
	return { dir: abs === resolve(cwd) ? undefined : abs, lines: raw.slice(m[0].length).trim().split("\n") };
}

const commandLines = (args: Args, cwd: string) => splitCommand(args, cwd).lines;

/** Summaries by command text; renders repeat for every frame and while args stream in. */
const summaries = new Map<string, Summary | undefined>();

function summaryOf(args: Args, cwd: string): Summary | undefined {
	const command = commandLines(args, cwd).join("\n");
	if (summaries.has(command)) return summaries.get(command);
	if (summaries.size >= 500) summaries.clear();
	const summary = summarizeBash(command);
	summaries.set(command, summary);
	return summary;
}

function summaryText(summary: Summary, theme: Theme): string {
	return formatSummary(summary.groups, {
		verb: (s) => s,
		object: (s) => theme.fg("accent", s),
		dim: (s) => theme.fg("dim", s),
	});
}

/** `~/.local/share/fnm/…/pi-coding-agent` → `~/…/pi-coding-agent`. */
function compactPath(abs: string, cwd: string): string {
	const parts = displayPath(abs, cwd).split("/");
	return parts.length > 3 ? `${parts[0]}/…/${parts.at(-1)}` : parts.join("/");
}

type BashDetails = { truncation?: { truncated?: boolean; totalLines?: number }; fullOutputPath?: string };

/** Output lines, without the "[Full output: …]" footer bash appends when truncating. */
function bashOutput(result: Result): string[] {
	const details = result.details as BashDetails | undefined;
	let out = stripTerminalSequences(textOf(result)).replace(/\r/g, "").trim();
	const path = details?.fullOutputPath;
	if (path && out.endsWith("]")) {
		const start = out.lastIndexOf("\n\n[");
		if (start !== -1 && out.slice(start).includes(path)) out = out.slice(0, start).trimEnd();
	}
	return out ? out.split("\n") : [];
}

const bash: Spec = {
	title: "Bash",
	target(args, theme, ctx) {
		const summary = summaryOf(args, ctx.cwd);
		return summary ? summaryText(summary, theme) : commandLines(args, ctx.cwd)[0] || "…";
	},
	targetMore: (args, theme, ctx) => {
		if (summaryOf(args, ctx.cwd)) return "";
		const extra = commandLines(args, ctx.cwd).length - 1;
		return extra > 0 ? theme.fg("dim", ` … +${extra}`) : "";
	},
	where: (args, theme, ctx) => {
		const { dir } = splitCommand(args, ctx.cwd);
		return dir ? theme.fg("dim", `in ${compactPath(dir, ctx.cwd)}`) : "";
	},
	collapsed(result, theme) {
		const all = bashOutput(result);
		const total = (result.details as BashDetails | undefined)?.truncation?.totalLines ?? all.length;
		const last = all.filter((l) => l.trim() !== "").at(-1);
		if (!last) return { summary: muted(theme, "no output") };
		return { summary: total > 1 ? muted(theme, plural(total, "line")) : "", lines: output(theme, [last]) };
	},
	expanded(result, theme) {
		const lines = output(theme, bashOutput(result));
		const path = (result.details as BashDetails | undefined)?.fullOutputPath;
		if (path) lines.push(theme.fg("warning", `[Full output: ${path}]`));
		return lines;
	},
	// Expanded: a summarized command keeps its summary in the header and shows the full
	// command below; a raw multi-line command moves entirely below the header.
	expandedPrelude(args, theme, ctx) {
		const lines = commandLines(args, ctx.cwd);
		return lines.length > 1 || summaryOf(args, ctx.cwd) ? lines.map((l) => theme.fg("dim", l)) : [];
	},
	expandedTarget(args, theme, ctx) {
		const summary = summaryOf(args, ctx.cwd);
		return summary ? summaryText(summary, theme) : "";
	},
	partial: (result, theme) => output(theme, bashOutput(result).filter((l) => l.trim() !== "").slice(-1)),
	// A failing command explains itself at the end ("… exited with code 1").
	errorLines: (lines) => lines.slice(-ERROR_PREVIEW_LINES),
};

// ---------------------------------------------------------------------------
// Read / Write / Edit
// ---------------------------------------------------------------------------

const pathTarget = (key: string) => (args: Args, theme: Theme, ctx: Ctx) =>
	theme.fg("accent", displayPath(args?.[key] ?? args?.file_path, ctx.cwd));

const read: Spec = {
	title: "Read",
	target: (args, theme, ctx) =>
		pathTarget("path")(args, theme, ctx) + theme.fg("warning", formatReadLineRange(args?.offset, args?.limit) ?? ""),
	collapsed(result, theme) {
		if (result.content.some((c) => c.type === "image")) return { summary: muted(theme, "image") };
		// Ignore the trailing newline and the "[N more lines in file. Use offset=…]" note.
		const text = textOf(result).replace(/\n*\[\d+ more lines in file\.[^\]]*\]\s*$/, "").replace(/\n+$/, "");
		const n = text ? text.split("\n").length : 0;
		const truncated = (result.details as { truncation?: { truncated?: boolean } } | undefined)?.truncation?.truncated;
		return { summary: muted(theme, plural(n, "line") + (truncated ? " (truncated)" : "")) };
	},
	expanded: (result, theme) => output(theme, textOf(result).split("\n")),
};

const contentLines = (ctx: Ctx) => String((ctx.args as Args)?.content ?? "").split("\n");

const write: Spec = {
	title: "Write",
	target: pathTarget("path"),
	collapsed: (_r, theme, ctx) => ({ summary: muted(theme, plural(contentLines(ctx).length, "line")) }),
	expanded: (_r, theme, ctx) => output(theme, contentLines(ctx)),
};

const diffOf = (result: Result) => (result.details as { diff?: string } | undefined)?.diff;

const edit: Spec = {
	title: "Update",
	target: pathTarget("path"),
	collapsed(result, theme) {
		const diff = diffOf(result);
		if (!diff) return { summary: muted(theme, "applied") };
		const lines = diff.split("\n");
		const added = lines.filter((l) => l.startsWith("+")).length;
		const removed = lines.filter((l) => l.startsWith("-")).length;
		return { summary: `${theme.fg("success", `+${added}`)} ${theme.fg("error", `−${removed}`)}` };
	},
	expanded: (result) => {
		const diff = diffOf(result);
		return diff ? renderDiff(diff).split("\n") : [];
	},
};

// ---------------------------------------------------------------------------
// Grep / Find / Ls
// ---------------------------------------------------------------------------

function listing(result: Result): string[] {
	const lines = nonEmptyLines(textOf(result));
	return lines.length === 1 && /^no (files|matches|entries)\b/i.test(lines[0]) ? [] : lines;
}

function search(title: string, unit: [string, string], target: Spec["target"]): Spec {
	return {
		title,
		target,
		collapsed: (result, theme) => ({ summary: muted(theme, plural(listing(result).length, ...unit)) }),
		expanded: (result, theme) => output(theme, listing(result)),
	};
}

const patternIn = (args: Args, theme: Theme, ctx: Ctx) =>
	theme.fg("accent", String(args?.pattern ?? "")) +
	(args?.path ? theme.fg("dim", ` in ${displayPath(args.path, ctx.cwd)}`) : "");

// ---------------------------------------------------------------------------
// Codemode
// ---------------------------------------------------------------------------

/** pi's header on script output: "Script completed\nWall time 0.12 seconds\nOutput:\n". */
const SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n*/;

type CodemodeDetails = { calls?: NestedCall[]; fullOutputPath?: string };
const callsOf = (result?: Result): NestedCall[] => (result?.details as CodemodeDetails | undefined)?.calls ?? [];
const codeOf = (args: Args) => String(args?.code ?? "").replace(/\r/g, "").replace(/\t/g, "  ");

/** Summaries by script + calls; the call row has no result yet and summarizes the source. */
const codemodeSummaries = new Map<string, Summary>();

function codemodeSummary(args: Args, result?: Result): Summary {
	const code = codeOf(args);
	const calls = callsOf(result);
	const key = `${code}\u0000${calls.map((c) => `${c.name}\u0001${c.args}`).join("\u0002")}`;
	let summary = codemodeSummaries.get(key);
	if (!summary) {
		if (codemodeSummaries.size >= 200) codemodeSummaries.clear();
		summary = summarizeCodemode(code, calls);
		codemodeSummaries.set(key, summary);
	}
	return summary;
}

/** Script output without pi's header; images show as a placeholder line. */
function scriptOutput(result: Result): string[] {
	const text = stripTerminalSequences(textOf(result)).replace(/\r/g, "").replace(/\t/g, "  ").replace(SCRIPT_HEADER, "").trim();
	const lines = text ? text.split("\n") : [];
	const images = result.content.filter((c) => c.type === "image").length;
	if (images) lines.push(`[${plural(images, "image")}]`);
	return lines;
}

const CALL_ICONS = {
	running: ["warning", "…"],
	ok: ["success", "✓"],
	error: ["error", "✗"],
	cancelled: ["muted", "⊘"],
} as const;

function callIcon(theme: Theme, call: NestedCall): string {
	const [color, icon] = CALL_ICONS[call.status ?? "ok"] ?? CALL_ICONS.ok;
	return theme.fg(color, icon);
}

const formatCost = (cost: number) => `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
const formatMs = (ms?: number) => (ms === undefined ? "" : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);

/** Expanded: every nested call the way pi lists them (name, args, time), errors under them. */
function callLines(result: Result, theme: Theme): string[] {
	return callsOf(result).flatMap((c) => {
		let line = `${callIcon(theme, c)} ${theme.fg("toolTitle", c.name)}`;
		if (c.args) line += ` ${theme.fg("muted", c.args)}`;
		const extra = [formatMs(c.durationMs), c.cost ? formatCost(c.cost) : ""].filter(Boolean).join(" ");
		if (extra) line += ` ${theme.fg("dim", extra)}`;
		const errors = c.status === "error" && c.error ? c.error.split("\n").map((l) => `   ${theme.fg("error", l)}`) : [];
		return [line, ...errors];
	});
}

const withGap = (a: string[], b: string[]) => (a.length && b.length ? [...a, "", ...b] : [...a, ...b]);

const codemode: Spec = {
	title: "Codemode",
	target: (args, theme, _ctx, result) => summaryText(codemodeSummary(args, result), theme),
	expandedTarget: (args, theme, _ctx, result) => summaryText(codemodeSummary(args, result), theme),
	collapsed(result, theme) {
		const calls = callsOf(result);
		const failed = calls.filter((c) => c.status === "error");
		const cost = calls.reduce((sum, c) => sum + (c.cost ?? 0), 0);
		const extras: string[] = [];
		if (failed.length) extras.push(theme.fg("error", `${failed.length} failed`));
		if (cost) extras.push(muted(theme, formatCost(cost)));
		const summary = extras.join(theme.fg("dim", SEP));
		if (failed.length) {
			const c = failed[0];
			return { summary, lines: [theme.fg("error", `✗ ${callLabel(c)}: ${(c.error ?? "failed").split("\n")[0]}`)] };
		}
		// Scripts return their point first (a JSON value, a text() line), unlike bash.
		const first = scriptOutput(result).find((l) => l.trim() !== "");
		return { summary, lines: first ? output(theme, [first]) : [] };
	},
	expanded(result, theme) {
		const lines = withGap(callLines(result, theme), output(theme, scriptOutput(result)));
		const path = (result.details as CodemodeDetails | undefined)?.fullOutputPath;
		if (path) lines.push(theme.fg("warning", `[Full output: ${path}]`));
		return lines;
	},
	expandedPrelude(args, theme) {
		const code = codeOf(args).trimEnd();
		if (!code) return [];
		try {
			return highlightCode(code, "javascript");
		} catch {
			return code.split("\n").map((l) => theme.fg("dim", l));
		}
	},
	// Running: the call in flight (or the last one), so the row still shows progress.
	partial(result, theme) {
		const calls = callsOf(result);
		const current = [...calls].reverse().find((c) => c.status === "running") ?? calls.at(-1);
		return current ? [`${callIcon(theme, current)} ${callLabel(current)}`] : [];
	},
	errorText: (result) => scriptOutput(result).join("\n"),
	errorDetails(result, theme) {
		const lines = callLines(result, theme);
		return lines.length ? [...lines, ""] : [];
	},
};

const SPECS: Record<string, Spec> = {
	bash,
	codemode,
	read,
	write,
	edit,
	grep: search("Grep", ["match", "matches"], patternIn),
	find: search("Find", ["file", "files"], patternIn),
	ls: search("List", ["entry", "entries"], (args, theme, ctx) => theme.fg("accent", displayPath(args?.path ?? ".", ctx.cwd))),
};

export default function (pi: ExtensionAPI) {
	const renderers = Object.fromEntries(Object.entries(SPECS).map(([name, spec]) => [name, renderersFor(spec)]));
	pi.registerToolRenderer((toolName, next) => renderers[toolName] ?? next());
}
