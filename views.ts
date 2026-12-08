/**
 * Per-tool row presentation:
 * one-line summary, styled parts (the name uppercase recedes dim, the command
 * or target leads, the arguments stay grey), a nerd font icon, diff counts
 * for write/edit, and the expanded detail as highlightable blocks.
 */

import { distillBash } from "./shell.ts";
import {
	type CallInfo,
	type PresentEnv,
	TOOL_GLYPHS,
	type ToolDetailBlock,
	type ToolSummaryPart,
	type ToolView,
} from "./types.ts";

export function presentCall(call: CallInfo, env: PresentEnv): ToolView {
	switch (call.name) {
		case "read":
			return readView(call);
		case "bash":
		case "powershell":
			return bashView(call, env);
		case "write":
			return writeView(call);
		case "edit":
			return editView(call);
		case "grep":
		case "find":
			return searchView(call);
		case "ls":
			return lsView(call);
		case "codemode":
			return codemodeView(call);
		default:
			return defaultView(call);
	}
}

/**
 * Unknown tools name their key arguments inline so the collapsed row says
 * what the call does. An MCP call also names its server.
 */
function defaultView(call: CallInfo): ToolView {
	const args = keyArgs(call.args);
	const tool = call.provider ? call.name.slice("mcp__".length + call.provider.length + 2) : "";
	const target = call.provider ? `${call.provider} ${tool}` : "";
	return {
		summary: titled(call.provider ? `mcp ${target}` : call.name, args),
		...blocked({ text: formatArgs(call.args), lang: "json" }, call.output),
		icon: call.provider ? TOOL_GLYPHS.mcp : TOOL_GLYPHS.tool,
		parts: [
			{ text: call.provider ? "MCP" : call.name.toUpperCase(), role: "name" },
			...(target ? [{ text: ` ${target}`, role: "target" as const }] : []),
			...(args.trim() ? [{ text: ` ${args}`, role: "args" as const }] : []),
		],
	};
}

/** Scalar arguments in order, `key: value`; objects and arrays collapse. */
function keyArgs(args: Record<string, unknown>): string {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(args)) {
		if (typeof value === "string") {
			parts.push(`${key}: ${JSON.stringify(shorten(value.replace(/\s+/g, " ").trim(), 60))}`);
		} else if (typeof value === "number" || typeof value === "boolean") {
			parts.push(`${key}: ${String(value)}`);
		} else if (Array.isArray(value)) {
			parts.push(`${key}: […]`);
		} else if (value && typeof value === "object") {
			parts.push(`${key}: {…}`);
		}
	}
	return parts.join(" ");
}

export function titled(name: string, rest: string): string {
	const text = rest.trim();
	return text ? `${name} ${text}` : name;
}

function readView(call: CallInfo): ToolView {
	const path = textArg(call.args.path ?? call.args.file_path) || "file";
	const where = [path];
	if (call.args.offset !== undefined) where.push(`offset ${String(call.args.offset)}`);
	if (call.args.limit !== undefined) where.push(`limit ${String(call.args.limit)}`);
	const label = [readLabel(path), ...where.slice(1)].join(" ");
	const rest = where.slice(1).join(" ");
	return {
		summary: titled("read", label),
		detail: joinDetail(where.join("\n"), call.status === "error" ? call.output : undefined),
		group: { kind: "read", label, header: (count) => `read ${count} files` },
		icon: TOOL_GLYPHS.read,
		parts: [
			{ text: "READ", role: "name" },
			{ text: ` ${readLabel(path)}`, role: "target" },
			...(rest ? [{ text: ` ${rest}`, role: "args" as const }] : []),
		],
	};
}

/** A SKILL.md names its skill (the parent directory), the way the loader does. */
function readLabel(path: string): string {
	const name = baseName(path);
	if (name !== "SKILL.md") return name;
	const trimmed = path.replace(/[\\/]+$/, "");
	const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	const parent = index > 0 ? baseName(trimmed.slice(0, index)) : "";
	return parent ? `${parent} skill` : name;
}

function bashView(call: CallInfo, env: PresentEnv): ToolView {
	const command = textArg(call.args.command);
	const { label, segments } = distillBash(command, env);
	return {
		summary: titled(call.name, label),
		...blocked({ text: command, lang: "bash" }, call.output),
		group: { kind: "bash", label: label || call.name, header: (count) => `${call.name} ${count} commands` },
		icon: TOOL_GLYPHS.bash,
		parts: [{ text: call.name.toUpperCase(), role: "name" }, ...segments],
	};
}

function writeView(call: CallInfo): ToolView {
	const path = textArg(call.args.path ?? call.args.file_path) || "file";
	const content = textArg(call.args.content);
	const lines = lineCount(content);
	const label = `${baseName(path)} +${lines}`;
	return {
		summary: titled("write", label),
		detail: joinDetail(path, call.status === "error" ? call.output : undefined),
		group: { kind: "write", label, header: (count) => `write ${count} files` },
		icon: TOOL_GLYPHS.write,
		stats: { added: lines, removed: 0 },
		parts: [{ text: "WRITE", role: "name" }, { text: ` ${baseName(path)}`, role: "target" }],
	};
}

function editView(call: CallInfo): ToolView {
	const path = textArg(call.args.path ?? call.args.file_path) || "file";
	const edits = editsOf(call.args);
	const { added, removed } = edits.length ? diffStats(edits) : diffStatsFromDiff(diffOf(call.details));
	// A zero removal stays implicit, matching write's `+N` — and the suffix
	// the summary painter strips for coloring.
	const counts = added || removed ? ` +${added}${removed > 0 ? ` -${removed}` : ""}` : "";
	const label = `${baseName(path)}${counts}`;
	// Edits show their call arguments; a server-side diff in the details shows that instead.
	const preview = edits.length ? editPreview(edits) : (diffOf(call.details) ?? "");
	const previewBlock: ToolDetailBlock | undefined = preview ? { text: preview, lang: "diff" } : undefined;
	return {
		summary: titled("edit", label),
		...blocked({ text: path }, previewBlock ?? (call.status === "error" ? call.output : undefined)),
		group: { kind: "edit", label, header: (count) => `edit ${count} files` },
		icon: TOOL_GLYPHS.edit,
		stats: { added, removed },
		parts: [{ text: "EDIT", role: "name" }, { text: ` ${baseName(path)}`, role: "target" }],
	};
}

const diffOf = (details: unknown): string | undefined => (details as { diff?: string } | undefined)?.diff;

/** `+`/`-` line counts of a unified diff, headers excluded; zero when there is no diff. */
function diffStatsFromDiff(diff: string | undefined): { added: number; removed: number } {
	if (!diff) return { added: 0, removed: 0 };
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) added += 1;
		else if (line.startsWith("-")) removed += 1;
	}
	return { added, removed };
}

function searchView(call: CallInfo): ToolView {
	const pattern = textArg(call.args.pattern).replace(/\s+/g, " ").trim();
	return {
		summary: titled(call.name, pattern),
		...blocked({ text: formatArgs(call.args), lang: "json" }, call.output),
		group: { kind: call.name, label: pattern || call.name, header: (count) => `${call.name} ${count} patterns` },
		icon: TOOL_GLYPHS.search,
		parts: [
			{ text: call.name.toUpperCase(), role: "name" },
			...(pattern ? [{ text: ` ${pattern}`, role: "target" as const }] : []),
		],
	};
}

function lsView(call: CallInfo): ToolView {
	const path = textArg(call.args.path) || ".";
	return {
		summary: titled("ls", path),
		...blocked({ text: formatArgs(call.args), lang: "json" }, call.output),
		group: { kind: "ls", label: path, header: (count) => `ls ${count} paths` },
		icon: TOOL_GLYPHS.search,
		parts: [
			{ text: "LS", role: "name" },
			{ text: ` ${path}`, role: "target" },
		],
	};
}

function codemodeView(call: CallInfo): ToolView {
	const source = textArg(call.args.source ?? call.args.code);
	const label = distillCodemode(source);
	return {
		summary: titled("codemode", label),
		...blocked({ text: source, lang: "javascript" }, joinCodemodeCalls(call.details, call.output)),
		group: { kind: "codemode", label: label || "codemode", header: (count) => `codemode ${count} scripts` },
		icon: TOOL_GLYPHS.codemode,
		parts: [
			{ text: "CODEMODE", role: "name" },
			...(label ? [{ text: ` ${label}`, role: "command" as const }] : []),
		],
	};
}

/**
 * The nested calls a script made, one row each, after the script text. The structured block is not
 * model text, so a tool that does not report it (an older run, a failing call) adds nothing.
 */
function joinCodemodeCalls(details: unknown, output: string | undefined): string | undefined {
	const calls = (details as { calls?: unknown } | undefined)?.calls;
	if (!Array.isArray(calls) || calls.length === 0) return output;
	const rows = calls.map((entry) => {
		const call = entry as { name?: unknown; status?: unknown; durationMs?: unknown; error?: unknown };
		const name = typeof call.name === "string" ? call.name : "unknown";
		const status = call.status === "ok" ? "ok" : call.status === "cancelled" ? "cancelled" : "error";
		const mark = status === "ok" ? "✓" : status === "cancelled" ? "⊘" : "✗";
		const elapsed = typeof call.durationMs === "number" ? ` ${(call.durationMs / 1000).toFixed(2)}s` : "";
		const error = typeof call.error === "string" && call.error ? ` — ${shorten(call.error.split("\n")[0] ?? "", 60)}` : "";
		return `${mark} ${name}${elapsed}${error}`;
	});
	return joinDetail(`${calls.length} nested call(s):\n${rows.join("\n")}`, output);
}

/** The first line that says what the script does; the options line is plumbing. */
function distillCodemode(source: string): string {
	for (const rawLine of source.split("\n")) {
		const line = rawLine.trim();
		if (!line || /^\s*\/\/\s*@options:/.test(line)) continue;
		return shorten(line.replace(/\s+/g, " "), 60);
	}
	return "";
}

function editPreview(edits: ReturnType<typeof editsOf>): string {
	return edits
		.map(({ oldText, newText }, index) =>
			[
				`@@ replacement ${index + 1} @@`,
				...countLines(oldText).map((line) => `- ${line}`),
				...countLines(newText).map((line) => `+ ${line}`),
			].join("\n"),
		)
		.join("\n");
}

function editsOf(args: Record<string, unknown>): { oldText: string; newText: string }[] {
	let raw = args.edits;
	if (typeof raw === "string") {
		try {
			raw = JSON.parse(raw) as unknown;
		} catch {
			raw = undefined;
		}
	}
	const list = Array.isArray(raw) ? raw : [raw];
	const edits = list.filter(isEdit);
	if (typeof args.oldText === "string" && typeof args.newText === "string") {
		edits.push({ oldText: args.oldText, newText: args.newText });
	}
	return edits;
}

function isEdit(value: unknown): value is { oldText: string; newText: string } {
	if (!value || typeof value !== "object") return false;
	const edit = value as Record<string, unknown>;
	return typeof edit.oldText === "string" && typeof edit.newText === "string";
}

function diffStats(edits: { oldText: string; newText: string }[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const edit of edits) {
		const oldLines = countLines(edit.oldText);
		const nextLines = countLines(edit.newText);
		const oldSeen = new Map<string, number>();
		for (const line of oldLines) oldSeen.set(line, (oldSeen.get(line) ?? 0) + 1);
		for (const line of nextLines) {
			const remaining = oldSeen.get(line) ?? 0;
			if (remaining > 0) oldSeen.set(line, remaining - 1);
			else added += 1;
		}
		for (const remaining of oldSeen.values()) removed += remaining;
	}
	return { added, removed };
}

function countLines(text: string): string[] {
	if (!text) return [];
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines;
}

function lineCount(text: string): number {
	return countLines(text).length;
}

export function joinDetail(lead: string | undefined, output: string | undefined): string {
	const parts = [lead?.trim(), output?.trim()].filter((part): part is string => Boolean(part));
	return clip(parts.join("\n\n"));
}

/**
 * The detail as highlightable blocks: `lang` marks code for the renderer's
 * syntax highlighter, the rest stays plain. Joined with a blank line the
 * capped blocks equal the joinDetail string of the same parts.
 */
function blocked(...parts: (ToolDetailBlock | string | undefined)[]): { detail: string; detailBlocks: ToolDetailBlock[] } {
	const blocks: ToolDetailBlock[] = [];
	for (const part of parts) {
		if (!part) continue;
		const block = typeof part === "string" ? { text: part } : part;
		const text = block.text.trim();
		if (text) blocks.push(block.lang ? { text, lang: block.lang } : { text });
	}
	const capped = clipBlocks(blocks);
	return { detail: capped.map((block) => block.text).join("\n\n"), detailBlocks: capped };
}

/** The clip budget applied across blocks, so joining the result reads exactly like clip on the joined text. */
function clipBlocks(blocks: ToolDetailBlock[], maxLines = 40): ToolDetailBlock[] {
	let budget = 8000;
	const sized: ToolDetailBlock[] = [];
	for (const block of blocks) {
		const separator = sized.length > 0 ? 2 : 0;
		if (block.text.length + separator <= budget) {
			sized.push(block);
			budget -= block.text.length + separator;
		} else {
			const text = block.text.slice(0, Math.max(0, budget - separator));
			if (text) sized.push({ ...block, text: `${text}…` });
			break;
		}
	}
	const joinedLines = (list: ToolDetailBlock[]) =>
		list.reduce((count, block, index) => count + block.text.split("\n").length + (index > 0 ? 1 : 0), 0);
	const total = joinedLines(sized);
	if (total <= maxLines) return sized;
	const kept: ToolDetailBlock[] = [];
	let left = maxLines;
	for (const block of sized) {
		const separator = kept.length > 0 ? 1 : 0;
		const lines = block.text.split("\n");
		if (lines.length + separator <= left) {
			kept.push(block);
			left -= lines.length + separator;
		} else {
			const take = Math.max(0, left - separator);
			if (take > 0) kept.push({ ...block, text: lines.slice(0, take).join("\n") });
			break;
		}
	}
	const last = kept[kept.length - 1];
	if (last) last.text = `${last.text}\n… (${total - maxLines} more lines)`;
	return kept;
}

function clip(text: string, maxLines = 40): string {
	const capped = text.length > 8000 ? `${text.slice(0, 8000)}…` : text;
	const lines = capped.split("\n");
	if (lines.length <= maxLines) return capped;
	return `${lines.slice(0, maxLines).join("\n")}\n… (${lines.length - maxLines} more lines)`;
}

function formatArgs(args: Record<string, unknown>): string {
	const entries = Object.entries(args).filter(([, value]) => typeof value !== "string" || value.length < 500);
	if (entries.length === 0) return "";
	return clip(JSON.stringify(Object.fromEntries(entries), null, 2), 20);
}

export function textArg(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function baseName(path: string): string {
	const trimmed = path.replace(/[\\/]+$/, "");
	const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function shorten(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max - 1)}…`;
}

export type { ToolSummaryPart, ToolView };
