/**
 * The bash row's distillation:
 * the collapsed line says what a script does, not its plumbing — leading
 * environment assignments and fd duplications like `2>&1` are dropped, a `cd`
 * into the session's own directory goes, a heredoc is cut at its operator,
 * and a long chain keeps its first three segments. The full command stays in
 * the detail. Paths relativize to the cwd and home becomes `~`.
 */

import type { PresentEnv, ToolSummaryPart } from "./types.ts";

/** Leading `NAME=value` prefixes a command can carry, quoted values included. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|\S+)(\s+|$)/;

/** `cd` into the session's own directory is ceremony before the real command. */
function isCwdCd(text: string, env: PresentEnv): boolean {
	const match = /^cd\s+(.+)$/.exec(text);
	if (!match) return false;
	const target = match[1]!
		.replace(/^['"]|['"]$/g, "")
		.replace(/^~(?=\/|$)/, env.home)
		.replace(/\/+$/, "");
	return target === env.cwd.replace(/\/+$/, "");
}

/** The session directory relativizes, and home becomes `~`: paths show where, not how long they are. */
function shortenPaths(text: string, env: PresentEnv): string {
	const cwd = env.cwd.replace(/\/+$/, "");
	return replacePath(replacePath(text, cwd, "."), env.home, "~");
}

function replacePath(text: string, from: string, to: string): string {
	const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return text
		.replace(new RegExp(`(?<![\\w/])${escaped}/`, "g"), to === "." ? "" : `${to}/`)
		.replace(new RegExp(`(?<![\\w/])${escaped}(?![\\w/])`, "g"), to);
}

export function distillBash(command: string, env: PresentEnv): { label: string; segments: ToolSummaryPart[] } {
	const { segments, heredoc } = splitShell(command);
	const parts: string[] = [];
	const spans: ToolSummaryPart[] = [];
	let more = false;
	for (const segment of segments) {
		let text = segment.text;
		while (ENV_ASSIGNMENT.test(text)) text = text.replace(ENV_ASSIGNMENT, "");
		text = text
			.replace(/(?:^|\s)\d?>&\d+|(?:^|\s)\d?<&\d+/g, "")
			.replace(/\s+/g, " ")
			.trim();
		if (!text || isCwdCd(text, env)) continue;
		text = shortenPaths(text, env);
		if (parts.length === 3) {
			more = true;
			break;
		}
		parts.push(parts.length === 0 ? text : `${segment.joiner} ${text}`);
		const head = text.split(" ", 1)[0]!;
		const rest = text.slice(head.length);
		if (parts.length === 1) spans.push({ text: ` ${head}`, role: "command" });
		else spans.push({ text: ` ${segment.joiner} `, role: "args" }, { text: head, role: "command" });
		if (rest) spans.push({ text: rest, role: "args" });
	}
	let label = parts.join(" ");
	if (more || heredoc) {
		label = label ? `${label} …` : "…";
		spans.push({ text: " …", role: "args" });
	}
	if (!label) {
		label = shortenPaths(command.replace(/\s+/g, " ").trim(), env);
		return { label, segments: label ? [{ text: ` ${label}`, role: "args" }] : [] };
	}
	return { label, segments: spans };
}

interface ShellSegment {
	text: string;
	/** The operator joining this segment to the previous one: "", "&&", "||", ";", or "|". */
	joiner: string;
}

/** Split on top-level `&&`, `||`, `;`, `|`, and newlines, respecting quotes and subshells. */
export function splitShell(command: string): { segments: ShellSegment[]; heredoc: boolean } {
	const segments: ShellSegment[] = [];
	let quote: string | undefined;
	let depth = 0;
	let start = 0;
	let joiner = "";
	const push = (end: number) => {
		const text = command.slice(start, end).trim();
		if (text) segments.push({ text, joiner });
	};
	let index = 0;
	while (index < command.length) {
		const char = command[index];
		const next = command[index + 1];
		if (quote) {
			if (char === "\\" && quote !== "'") index += 1;
			else if (char === quote) quote = undefined;
		} else if (char === "'" || char === '"' || char === "`") {
			quote = char;
		} else if (char === "\\") {
			index += 1;
		} else if ((char === "$" || char === "<" || char === ">") && next === "(") {
			depth += 1;
			index += 1;
		} else if (char === "(") {
			depth += 1;
		} else if (char === ")") {
			depth = Math.max(0, depth - 1);
		} else if (depth > 0) {
			// Inside a subshell or substitution: no top-level operators.
		} else if (char === "<" && next === "<") {
			// A heredoc body runs to its delimiter line; nothing after it summarises well.
			push(index);
			return { segments, heredoc: true };
		} else if ((char === "&" && next === "&") || (char === "|" && next === "|")) {
			push(index);
			joiner = char + next;
			index += 1;
			start = index + 1;
		} else if (char === ";" || char === "\n") {
			push(index);
			joiner = ";";
			start = index + 1;
		} else if (char === "|") {
			push(index);
			joiner = "|";
			start = index + 1;
		}
		index += 1;
	}
	push(command.length);
	return { segments, heredoc: false };
}
