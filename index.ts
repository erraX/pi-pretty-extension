/**
 * Tool cards for pi: one hairline-bounded card per model request,
 * every call a single self-sufficient row — lead glyph (icon, spinner while
 * running, ✗ on failure), NAME dim, target and args, diff counts, trailing
 * duration — with the request number right-aligned on the top hairline.
 * Ctrl+O (app.tools.expand) or a click expands each call's detail under its
 * own row: a short rule, the `start → end` time, then the command, diff or
 * output, syntax-highlighted.
 *
 *   ───────────────────────────────────────────────────────────────── #2 ▸
 *    ▎EDIT package.json +2 -2 (0.7s)
 *    ▎WRITE README.md +58 (0.7s)
 *    ▎BASH npm test | grep -E '^ℹ (tests|pass|fail)' (1.8s)
 *   ────────────────────────────────────────────────────────────────────────
 *
 * Grouping is derived from the session's active branch: every assistant
 * message with tool calls opens a card numbered within its turn, so live
 * turns and replayed history render identically. The card draws inside the
 * first call's slot (pi re-invokes its renderer on every update); sibling
 * slots stay empty. While any call runs, an 80 ms tick animates the stripe
 * pulse, the spinner and the ticking duration.
 *
 * Render-only: pi.registerToolRenderer wraps every tool, so execution,
 * prompt guidelines and other extensions' overrides are untouched.
 */

import { homedir } from "node:os";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
	highlightCode,
} from "@earendil-works/pi-coding-agent";
import { mixColors, parseColor } from "@earendil-works/pi-tui";
import { type CardMember, type CardTheme, TOOL_RUN_FRAME_MS, drawToolGroup } from "./card.ts";
import { type CallGroup, type GroupIndex, type GroupMember, buildGroups, groupKey, parseMcp, resultText } from "./groups.ts";
import { presentCall } from "./views.ts";

type ThemeColor = Parameters<Theme["fg"]>[0];
type ThemeBg = Parameters<Theme["bg"]>[0];
type ThemeToken = keyof Theme["colors"];

type Ctx = Parameters<NonNullable<import("@earendil-works/pi-coding-agent").ToolRenderers["renderCall"]>>[2];
type Result = Parameters<NonNullable<import("@earendil-works/pi-coding-agent").ToolRenderers["renderResult"]>>[0];

type Component = { render(width: number): string[]; invalidate(): void };
type Args = any;
const EMPTY: Component = { render: () => [], invalidate() {} };

function cardTheme(theme: Theme): CardTheme {
	return {
		appearance: theme.appearance,
		fg: (color, text) => theme.fg(color as ThemeColor, text),
		bg: (color, text) => theme.bg(color as ThemeBg, text),
		fgLiteral: (literal, text) => theme.style(text, { fg: parseColor(literal) }),
		bgLiteral: (literal, text) => theme.style(text, { bg: parseColor(literal) }),
		fgMix: (first, second, amount, text) =>
			theme.style(text, { fg: mixColors(theme.colors[first as ThemeToken], theme.colors[second as ThemeToken], amount) }),
		bold: (text) => theme.bold(text),
		highlight: (text, lang) => highlightCode(text, lang),
	};
}

/** A card whose lines are computed per width/expanded/animation step, cached between frames. */
class Card implements Component {
	private cache?: { expanded: boolean; width: number; step: number; lines: readonly string[] };
	constructor(
		private readonly expanded: boolean,
		private readonly running: boolean,
		private readonly build: (expanded: boolean, width: number, at: number) => readonly string[],
	) {}
	render(width: number): string[] {
		const at = Date.now();
		const step = this.running ? Math.floor(at / TOOL_RUN_FRAME_MS) : 0;
		if (this.cache && this.cache.expanded === this.expanded && this.cache.width === width && this.cache.step === step) {
			return this.cache.lines as string[];
		}
		const lines = this.build(this.expanded, width, at);
		this.cache = { expanded: this.expanded, width, step, lines };
		return lines as string[];
	}
	invalidate(): void {
		this.cache = undefined;
	}
}

export default function (pi: ExtensionAPI) {
	let sessionCtx: ExtensionContext | undefined;
	let cache: { key: string; idle: boolean; index: GroupIndex } | undefined;
	const liveStarts = new Map<string, number>();
	const live = new Set<string>();
	const leadInvalidators = new Map<string, () => void>();
	let ticker: ReturnType<typeof setInterval> | undefined;

	function branchEntries(ctx: ExtensionContext) {
		const list = ctx.sessionManager.getBranch();
		// Root-first is the fold order; a leaf-first walk is reversed.
		if (list.length > 0 && list[0].parentId != null) return [...list].reverse();
		return list;
	}

	function groups(ctx: ExtensionContext): GroupIndex {
		const entries = branchEntries(ctx);
		const key = groupKey(entries);
		const idle = ctx.isIdle();
		if (cache?.key !== key || cache.idle !== idle) {
			cache = { key, idle, index: buildGroups(entries, { idle, liveStarts }) };
		}
		return cache.index;
	}

	function memberCard(hit: { group: CallGroup; member: GroupMember }, ctx: Ctx, painter: CardTheme): CardMember {
		const m = hit.member;
		const view = presentCall(
			{
				name: m.name,
				args: m.args,
				status: m.status,
				output: resultText(m.result),
				details: m.result?.details,
				provider: parseMcp(m.name)?.server,
			},
			{ cwd: ctx.cwd, home: homedir() },
		);
		return { status: m.status, view, startedAt: m.startedAt, endedAt: m.endedAt };
	}

	function hasImage(result: { content: { type: string }[] } | undefined): boolean {
		return result?.content.some((block) => block.type === "image") === true;
	}

	const renderersFor = (toolName: string) => ({
		renderShell: "self" as const,

		renderCall(args: Args, theme: Theme, ctx: Ctx): Component {
			const painter = cardTheme(theme);
			const session = sessionCtx;
			const env = { cwd: ctx.cwd, home: homedir() };
			const hit = session ? groups(session).byId.get(ctx.toolCallId) : undefined;
			if (!hit) {
				// The args are still streaming and the assistant message is not yet in
				// the session record: an ad-hoc single card, without a request number.
				const member: CardMember = {
					status: "running",
					view: presentCall(
						{ name: toolName, args, status: "running", provider: parseMcp(toolName)?.server },
						env,
					),
					startedAt: liveStarts.get(ctx.toolCallId),
				};
				return new Card(ctx.expanded, true, (expanded, width, at) => drawToolGroup(painter, [member], expanded, width, at));
			}
			if (hit.group.members[0]?.id !== ctx.toolCallId) {
				// A member's card lives in the lead's slot; its own stays empty —
				// unless its result carries an image, which pi draws under the
				// member's own component and would lose with it hidden.
				if (!hasImage(hit.member.result)) return EMPTY;
				const member = memberCard(hit, ctx, painter);
				return new Card(ctx.expanded, member.status === "running", (expanded, width, at) =>
					drawToolGroup(painter, [member], expanded, width, at),
				);
			}
			leadInvalidators.set(ctx.toolCallId, ctx.invalidate);
			const members = hit.group.members.map((m) => memberCard({ group: hit.group, member: m }, ctx, painter));
			const running = members.some((m) => m.status === "running");
			const request = hit.group.request;
			return new Card(ctx.expanded, running, (expanded, width, at) =>
				drawToolGroup(painter, members, expanded, width, at, request),
			);
		},

		renderResult(result: Result, opts: { expanded: boolean; isPartial: boolean }, theme: Theme, ctx: Ctx): Component {
			// A grouped call draws inside the lead's slot (or, with an image result,
			// inside its own renderCall slot); the result slot stays empty.
			const session = sessionCtx;
			if (session && groups(session).byId.has(ctx.toolCallId)) return EMPTY;
			if (opts.isPartial) return EMPTY;
			const painter = cardTheme(theme);
			const startedAt = liveStarts.get(ctx.toolCallId);
			const durationMs = ctx.durationMs;
			const member: CardMember = {
				status: ctx.isError ? "error" : "completed",
				view: presentCall(
					{
						name: toolName,
						args: ctx.args as Record<string, unknown>,
						status: ctx.isError ? "error" : "completed",
						output: resultText(result),
						details: result.details,
						provider: parseMcp(toolName)?.server,
					},
					{ cwd: ctx.cwd, home: homedir() },
				),
				startedAt,
				endedAt: startedAt !== undefined && durationMs !== undefined ? startedAt + durationMs : undefined,
			};
			return new Card(opts.expanded, false, (expanded, width, at) => drawToolGroup(painter, [member], expanded, width, at));
		},
	});

	const remember = (ctx: ExtensionContext) => {
		sessionCtx = ctx;
	};
	const invalidateAll = () => {
		for (const invalidate of leadInvalidators.values()) invalidate();
	};
	const ensureTicker = () => {
		if (ticker) return;
		ticker = setInterval(() => {
			if (live.size === 0) {
				if (ticker) clearInterval(ticker);
				ticker = undefined;
				return;
			}
			invalidateAll();
		}, TOOL_RUN_FRAME_MS);
	};

	pi.on("session_start", async (_event, ctx) => {
		remember(ctx);
		leadInvalidators.clear();
	});
	pi.on("tool_execution_start", async (event, ctx) => {
		remember(ctx);
		liveStarts.set(event.toolCallId, Date.now());
		live.add(event.toolCallId);
		ensureTicker();
		invalidateAll();
	});
	pi.on("tool_execution_update", async (event, ctx) => {
		remember(ctx);
		invalidateAll();
	});
	pi.on("tool_execution_end", async (event, ctx) => {
		remember(ctx);
		live.delete(event.toolCallId);
		invalidateAll();
	});
	pi.on("message_end", async (_event, ctx) => {
		remember(ctx);
		invalidateAll();
	});
	pi.on("turn_end", async (_event, ctx) => {
		remember(ctx);
		invalidateAll();
	});
	pi.on("agent_settled", async (_event, ctx) => {
		remember(ctx);
		live.clear();
		invalidateAll();
	});
	pi.on("session_shutdown", async () => {
		sessionCtx = undefined;
		leadInvalidators.clear();
		live.clear();
		if (ticker) clearInterval(ticker);
		ticker = undefined;
	});

	pi.registerToolRenderer((toolName) => renderersFor(toolName));
}
