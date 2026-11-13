/**
 * Replay every historical bash (or codemode) call from pi sessions through the summary
 * rules and report coverage, verbs, suspicious output and samples. For tuning the rules.
 *
 *   node scripts/bash-summary-corpus.ts                     # bash: stats + 40 random samples
 *   node scripts/bash-summary-corpus.ts --samples 100 --seed 7
 *   node scripts/bash-summary-corpus.ts --filter 'python3 - <<'   # only matching commands
 *   node scripts/bash-summary-corpus.ts --verb edit         # summaries with that verb
 *   node scripts/bash-summary-corpus.ts --suspicious 60     # odd-looking objects/verbs
 *   node scripts/bash-summary-corpus.ts --raw               # multi-line commands still shown raw
 *   node scripts/bash-summary-corpus.ts --tool codemode     # codemode: from details.calls, and
 *                                                           # from the source alone (running row)
 *   node scripts/bash-summary-corpus.ts --dir ~/.pi/agent/sessions
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { bashActions, formatSummary, type Summary, summarizeBash } from "../extensions/claude-style-tools/bash-summary.ts";
import { type NestedCall, summarizeCodemode } from "../extensions/claude-style-tools/codemode-summary.ts";

const { values: opt } = parseArgs({
	options: {
		dir: { type: "string", default: join(homedir(), ".pi/agent/sessions") },
		tool: { type: "string", default: "bash" },
		samples: { type: "string", default: "40" },
		seed: { type: "string", default: "1" },
		filter: { type: "string" },
		verb: { type: "string" },
		suspicious: { type: "string" },
		raw: { type: "boolean", default: false },
	},
});

const LEADING_CD = /^cd\s+("[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;)\s*/;

function* files(dir: string): Generator<string> {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) yield* files(p);
		else if (name.endsWith(".jsonl")) yield p;
	}
}

interface Record {
	input: string;
	calls?: NestedCall[];
}

const records: Record[] = [];
const byId = new Map<string, Record>();
for (const file of files(opt.dir!)) {
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.includes(`"${opt.tool}"`)) continue;
		try {
			const message = JSON.parse(line).message;
			if (message?.role === "toolResult" && message.toolName === opt.tool) {
				const rec = byId.get(message.toolCallId);
				if (rec) rec.calls = message.details?.calls ?? [];
				continue;
			}
			for (const c of message?.content ?? []) {
				if (c?.type !== "toolCall" || c.name !== opt.tool) continue;
				const input = opt.tool === "bash" ? c.arguments?.command : c.arguments?.code;
				if (typeof input !== "string") continue;
				const rec = { input: opt.tool === "bash" ? input.trim().replace(LEADING_CD, "").trim() : input };
				records.push(rec);
				byId.set(c.id, rec);
			}
		} catch {}
	}
}

const summarize = (rec: Record, fromSource = false): Summary | undefined =>
	opt.tool === "bash" ? summarizeBash(rec.input) : summarizeCodemode(rec.input, fromSource ? undefined : rec.calls);

let rng = Number(opt.seed) || 1;
const random = () => (rng = (rng * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
const firstLine = (s: string) => {
	const lines = s.split("\n").filter((l) => !/^\s*(\/\/|$)/.test(l));
	return (lines[0] ?? "").slice(0, 110) + (lines.length > 1 ? ` … +${lines.length - 1}` : "");
};

const errors: [string, unknown][] = [];
const verbs = new Map<string, number>();
const rows: { rec: Record; text?: string; source?: string; ms: number }[] = [];
let slowest = 0;
for (const rec of records) {
	if (opt.filter && !new RegExp(opt.filter).test(rec.input)) continue;
	try {
		if (opt.tool === "bash") bashActions(rec.input);
		else summarizeCodemode(rec.input, rec.calls);
	} catch (e) {
		errors.push([rec.input, e]);
		continue;
	}
	const t0 = performance.now();
	const s = summarize(rec);
	const ms = performance.now() - t0;
	slowest = Math.max(slowest, ms);
	if (s) for (const g of s.groups) verbs.set(g.verb, (verbs.get(g.verb) ?? 0) + 1);
	if (opt.verb && !s?.groups.some((g) => g.verb === opt.verb)) continue;
	const source = opt.tool === "codemode" ? summarize(rec, true) : undefined;
	rows.push({ rec, text: s && formatSummary(s.groups), source: source && formatSummary(source.groups), ms });
}

const summarized = rows.filter((r) => r.text);
const pct = (n: number) => `${n} (${((100 * n) / Math.max(rows.length, 1)).toFixed(1)}%)`;
const ms = rows.reduce((a, r) => a + r.ms, 0);
console.log(`${opt.tool} calls  ${rows.length}${opt.filter || opt.verb ? ` (of ${records.length})` : ""}`);
if (opt.tool === "bash") {
	console.log(`summarized    ${pct(summarized.length)}`);
	console.log(`raw           ${pct(rows.length - summarized.length)}`);
	console.log(`multi-line still raw  ${rows.filter((r) => !r.text && r.rec.input.includes("\n")).length}`);
} else {
	const fallback = rows.filter((r) => r.text?.startsWith("js ") || r.text === "js").length;
	console.log(`first-statement fallback  ${pct(fallback)}`);
	console.log(`source-only = final       ${pct(rows.filter((r) => r.source === r.text).length)}`);
}
console.log(`errors        ${errors.length}`);
console.log(`time          avg ${(ms / Math.max(rows.length, 1)).toFixed(3)}ms, max ${slowest.toFixed(1)}ms`);
console.log(`\ntop verbs:\n${[...verbs].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([v, n]) => `  ${String(n).padStart(6)}  ${v}`).join("\n")}`);

for (const [input, e] of errors.slice(0, 5)) console.log(`\nERROR ${String(e)}\n  ${firstLine(input)}`);

const show = (r: (typeof rows)[number]) =>
	`\n  ${firstLine(r.rec.input)}\n  → ${r.text ?? "(raw)"}${r.source !== undefined && r.source !== r.text ? `\n  ⋯ ${r.source}  (while running)` : ""}`;

if (opt.suspicious) {
	const odd = summarized.filter((r) =>
		summarize(r.rec)!.groups.some(
			(g) =>
				!/^[\w@.][\w@./ :+-]*$/.test(g.verb) ||
				g.objects.some((o) => !o.trim() || /[$`]|^-/.test(o.replace(/(["']).*?\1/g, ""))),
		),
	);
	console.log(`\nsuspicious: ${odd.length}`);
	for (const r of odd.slice(0, Number(opt.suspicious))) console.log(show(r));
}

const pool = opt.raw ? rows.filter((r) => !r.text && r.rec.input.includes("\n")) : summarized;
const n = Math.min(Number(opt.samples), pool.length);
const picked = new Set<number>();
while (picked.size < n) picked.add(Math.floor(random() * pool.length));
console.log(`\n${opt.raw ? "multi-line raw" : "summarized"} samples (${n}):`);
for (const i of picked) console.log(show(pool[i]));
