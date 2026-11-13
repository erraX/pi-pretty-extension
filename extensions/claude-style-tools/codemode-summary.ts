/**
 * What did that codemode script do? Built from its nested tool calls, in the same
 * vocabulary as bash-summary:
 *
 *   read SKILL.md, api.ts; git status; edit x.ts
 *   browser open localhost:4000, click ×2, snapshot ×3
 *   docs search "deploy checklist"
 *
 * Finished scripts carry their calls in `details.calls` (name, a JSON preview of the
 * args cut at 200 chars, status). While the call row is drawn there is no result yet,
 * so the same summary is derived from `tools.<name>({ … })` in the script source.
 * Scripts that call no tool show their first statement.
 *
 * Pure: no pi imports, so it runs under plain `node --test`.
 */

import {
	type Action,
	act,
	bashActions,
	closeBracket,
	firstStatement,
	group,
	splitTopLevel,
	looksLikePath,
	quote,
	short,
	shortDir,
	type Summary,
	trunc,
	urlShort,
} from "./bash-summary.ts";

export interface NestedCall {
	name: string;
	/** JSON preview of the arguments (may be cut off), or `provider/id` for model calls. */
	args?: string;
	status?: "running" | "ok" | "error" | "cancelled";
	error?: string;
	durationMs?: number;
	cost?: number;
}

export function summarizeCodemode(code: string, calls?: readonly NestedCall[]): Summary {
	const list = calls?.length ? calls : callsFromCode(code);
	let actions = list.flatMap(callActions);
	if (actions.length === 0) actions = [act("script", "js", firstStatement(code, "//"))];
	actions = countRepeats(actions);
	return { actions, groups: group(actions) };
}

/** Actions of one nested call: `read a.ts:1-40`, the bash summary of a command, `browser click`. */
export function callActions(call: NestedCall): Action[] {
	const f = fields(call.args ?? "");
	const s = (key: string) => str(f[key]);
	switch (call.name) {
		case "read": {
			const path = s("path") ?? s("file_path");
			return [act("read", "read", path && short(path) + range(f.offset, f.limit))];
		}
		case "edit":
		case "write": {
			const path = s("path") ?? s("file_path");
			return [act(call.name, call.name, path && short(path))];
		}
		case "bash": {
			let command = s("command");
			if (!command) return [act("run", "bash")];
			// A preview cut mid-command: keep only the commands that are complete.
			if (f[CUT] === "command") command = command.replace(/(?:&&|\|\||[;\n|])[^;&|\n]*$/, "") || command;
			let actions: Action[] = [];
			try {
				actions = bashActions(command.replace(/^cd\s+("[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;)\s*/, ""));
			} catch {}
			return actions.length ? actions : [act("run", "bash", trunc(command.split("\n")[0], 40))];
		}
		case "grep": {
			const pattern = s("pattern");
			const path = s("path");
			const inFile = path && looksLikePath(path) && /\.\w+$/.test(path) ? ` in ${short(path)}` : "";
			return [act("search", "search", pattern && quote(pattern) + inFile)];
		}
		case "find":
			return [act("list", "find", s("pattern") && quote(s("pattern")!))];
		case "ls":
			return [act("list", "ls", shortDir(s("path") ?? "."))];
	}
	const mcp = /^mcp__(.+?)__(.+)$/.exec(call.name);
	if (mcp) {
		const [, server, tool] = mcp;
		if (server === "chrome_devtools") return [browser(tool, f)];
		if (PROXY_TOOLS.has(tool)) return [proxy(server, tool, f)];
		if (server === "web_search") return [act("net", "web search", s("query") && quote(s("query")!))];
		const arg = firstString(f);
		return [act("other", server.replace(/_/g, "-"), [tool.replace(/_/g, " "), arg && quote(arg)].filter(Boolean).join(" "))];
	}
	// Model calls (classify, generate…) record `provider/id` instead of JSON args.
	if (call.args && !call.args.trimStart().startsWith("{")) return [act("other", "model", `${call.name} ${call.args.split("/").at(-1)}`)];
	const arg = firstString(f);
	return [act("other", call.name.replace(/_/g, " "), arg && trunc(arg, 40))];
}

/** One call as text, for the running line and failure line: `read api.ts:1-40`. */
export function callLabel(call: NestedCall): string {
	return (
		group(callActions(call))
			.map((g) => [g.verb, g.objects.join(", ")].filter(Boolean).join(" "))
			.join("; ") || call.name
	);
}

const BROWSER: Record<string, string> = {
	take_snapshot: "snapshot",
	take_screenshot: "screenshot",
	evaluate_script: "eval",
	click: "click",
	fill: "fill",
	fill_form: "fill",
	hover: "hover",
	drag: "drag",
	wait_for: "wait",
	list_pages: "pages",
	select_page: "select page",
	close_page: "close page",
	emulate: "emulate",
	resize_page: "resize",
	list_console_messages: "console",
	get_console_message: "console",
	list_network_requests: "network",
	get_network_request: "network",
	handle_dialog: "dialog",
	upload_file: "upload",
	performance_start_trace: "trace",
	performance_stop_trace: "trace",
	performance_analyze_insight: "trace",
};

function browser(tool: string, f: Record<string, unknown>): Action {
	const url = str(f.url);
	if (tool === "navigate_page") {
		const type = str(f.type) ?? (url ? "url" : "");
		return act("net", "browser", type === "url" ? (url ? `open ${urlShort(url)}` : "open") : type || "navigate");
	}
	if (tool === "new_page") return act("net", "browser", url ? `new ${urlShort(url)}` : "new page");
	if (tool === "press_key") return act("net", "browser", str(f.key) ? `key ${str(f.key)}` : "key");
	return act("net", "browser", BROWSER[tool] ?? tool.replace(/_/g, " "));
}

/** Tools of MCP gateways that proxy other tools by name. */
const PROXY_TOOLS = new Set(["search_tools", "call_tool", "call_readonly_tool"]);

/**
 * An MCP gateway proxying other tools: `call_tool({ name: "docs_search", arguments: { query } })`
 * shows as the inner tool, `docs search "query"`.
 */
function proxy(server: string, tool: string, f: Record<string, unknown>): Action {
	const label = server.replace(/_/g, "-");
	if (tool === "search_tools") return act("other", label, str(f.query) ? `tools ${quote(str(f.query)!)}` : "tools");
	const inner = str(f.name) ?? "";
	const args = typeof f.arguments === "object" && f.arguments ? (f.arguments as Record<string, unknown>) : f;
	const arg = firstString(args, ["name", "_user_goal"]);
	const object = arg ? (/^https?:\/\//.test(arg) ? urlShort(arg) : quote(arg)) : "";
	if (!inner) return act("other", label, object);
	const kind = /search/.test(inner) ? "search" : /(?:^|_)(?:read|get|fetch)(?:_|$)/.test(inner) ? "read" : "other";
	return act(kind, inner.replace(/_/g, " "), object);
}

/** `browser snapshot, snapshot, click` → `browser snapshot ×2, click`. Paths stay deduplicated as is. */
function countRepeats(actions: Action[]): Action[] {
	const counts = new Map<string, number>();
	for (const a of actions) if (a.verb === "browser" && a.object) counts.set(a.object, (counts.get(a.object) ?? 0) + 1);
	const seen = new Set<string>();
	const out: Action[] = [];
	for (const a of actions) {
		if (a.verb !== "browser" || !a.object) {
			out.push(a);
			continue;
		}
		if (seen.has(a.object)) continue;
		seen.add(a.object);
		const n = counts.get(a.object)!;
		out.push(n > 1 ? { ...a, object: `${a.object} ×${n}` } : a);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

/**
 * Fields of a JSON args preview. Previews are cut at 200 chars, so when JSON.parse
 * fails, string and number fields are picked out of the prefix (the last string may
 * be cut short, which is fine for a label).
 */
export function fields(args: string): Record<string, unknown> {
	if (!args) return {};
	try {
		const v = JSON.parse(args);
		return v && typeof v === "object" && !Array.isArray(v) ? v : {};
	} catch {}
	const out: Record<string, unknown> = {};
	for (const m of args.matchAll(/"(\w+)"\s*:\s*(?:"((?:[^"\\]|\\.)*)("?)|(-?\d+(?:\.\d+)?|true|false))/g)) {
		if (m[1] in out) continue;
		if (m[2] === undefined) out[m[1]] = JSON.parse(m[4]);
		else if (m[3]) out[m[1]] = unescape(m[2]);
		else {
			// The unterminated string the preview was cut in; drop the "..." it ends with.
			out[m[1]] = unescape(m[2]).replace(/(?:\.\.\.|…)$/, "");
			out[CUT] = m[1];
		}
	}
	return out;
}

/** Key under which `fields` records which field the preview cut off. */
const CUT = "\u0000cut";

/**
 * Calls written in the script, `tools.read({ path: b + "x.ts" })`. Field values that are
 * string expressions over literals and `const` strings are evaluated; others are left out.
 */
export function callsFromCode(code: string): NestedCall[] {
	const vars = new Map<string, string | number>();
	for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g)) {
		const start = m.index + m[0].length;
		const value = evaluate(code.slice(start, expressionEnd(code, start)), vars);
		if (value !== undefined) vars.set(m[1], value);
	}
	const out: NestedCall[] = [];
	for (const m of code.matchAll(/\btools\.(\w+)\(\s*/g)) {
		const start = m.index + m[0].length;
		const f: Record<string, unknown> = {};
		if (code[start] === "{") {
			for (const entry of splitTopLevel(code.slice(start + 1, closeBracket(code, start)))) {
				const kv = /^\s*["']?([A-Za-z_$][\w$]*)["']?\s*(?::\s*([\s\S]*))?$/.exec(entry);
				if (!kv) continue;
				const value = evaluate(kv[2] ?? kv[1], vars);
				if (value !== undefined) f[kv[1]] = value;
			}
		}
		out.push({ name: m[1], args: JSON.stringify(f) });
	}
	return out;
}

/** Value of `"a" + b + \`c${d}\``, a number, or a known variable; undefined otherwise. */
function evaluate(expr: string, vars: Map<string, string | number>): string | number | undefined {
	const e = expr.trim();
	if (/^-?\d+(\.\d+)?$/.test(e)) return Number(e);
	const parts = splitOn(e, "+");
	let out = "";
	for (const part of parts) {
		const p = part.trim();
		const lit = /^(["'])((?:\\.|(?!\1)[^\\])*)\1$/s.exec(p);
		if (lit) out += unescapeJs(lit[2]);
		else if (/^`[^`]*`$/s.test(p)) {
			let ok = true;
			out += unescapeJs(p.slice(1, -1)).replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (_, name: string) => {
				const v = vars.get(name);
				if (v === undefined) ok = false;
				return String(v ?? "");
			});
			if (!ok || /\$\{/.test(p.replace(/\$\{\s*[A-Za-z_$][\w$]*\s*\}/g, ""))) return undefined;
		} else if (/^[A-Za-z_$][\w$]*$/.test(p) && vars.has(p)) out += String(vars.get(p));
		else return undefined;
	}
	return parts.length ? out : undefined;
}

/** Split on a top-level operator character, outside strings and brackets. */
function splitOn(s: string, op: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let last = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c === '"' || c === "'" || c === "`") {
			const q = c;
			for (i++; i < s.length && s[i] !== q; i++) if (s[i] === "\\") i++;
		} else if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) depth--;
		else if (c === op && depth === 0) {
			out.push(s.slice(last, i));
			last = i + 1;
		}
	}
	out.push(s.slice(last));
	return out;
}

/** End of the expression at `start`: `;`, a newline or an unmatched closer, outside strings and brackets. */
function expressionEnd(code: string, start: number): number {
	let depth = 0;
	for (let i = start; i < code.length; i++) {
		const c = code[i];
		if (c === '"' || c === "'" || c === "`") {
			const q = c;
			for (i++; i < code.length && code[i] !== q; i++) if (code[i] === "\\") i++;
		} else if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) {
			if (depth === 0) return i;
			depth--;
		} else if ((c === ";" || c === "\n" || c === ",") && depth === 0) return i;
	}
	return code.length;
}

const PREFERRED = ["query", "q", "url", "path", "pattern", "text", "prompt", "command", "key", "id", "title", "action", "name"];

function firstString(f: Record<string, unknown>, skip: string[] = []): string | undefined {
	for (const k of PREFERRED) if (!skip.includes(k) && str(f[k])) return str(f[k]);
	for (const [k, v] of Object.entries(f)) if (!skip.includes(k) && str(v)) return str(v);
	return undefined;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);

function range(offset: unknown, limit: unknown): string {
	const o = typeof offset === "number" ? offset : undefined;
	const l = typeof limit === "number" ? limit : undefined;
	if (o !== undefined && l !== undefined) return `:${o}-${o + l - 1}`;
	if (o !== undefined) return `:${o}-`;
	if (l !== undefined) return `:1-${l}`;
	return "";
}

function unescape(s: string): string {
	try {
		return JSON.parse(`"${s.replace(/\\$/, "")}"`);
	} catch {
		return s;
	}
}

function unescapeJs(s: string): string {
	return s.replace(/\\(n|t|r|\\|'|"|`)/g, (_, c: string) => ({ n: "\n", t: "\t", r: "\r" })[c as "n"] ?? c);
}
