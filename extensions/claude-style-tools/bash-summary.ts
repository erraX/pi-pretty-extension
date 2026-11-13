/**
 * What did that bash command do? A short, rule-based answer for the tool row header.
 *
 *   sed -i '' 's/…/' api.ts && cat > state.tsx <<'EOF' … EOF && pnpm vitest run state.test.tsx
 *   → edit api.ts; write state.tsx; vitest state.test.tsx
 *
 *   python3 - <<'EOF'  (reads step1.md, .replace(…), writes it back)
 *   → edit step1.md
 *
 * No LLM. A small shell lexer (quotes, heredocs, $(…), pipes, && || ;, for-loops,
 * variables) splits the command into simple commands; a table of known commands maps
 * each one to an action (read / search / edit / write / run / git / …). Inline Python
 * and Node scripts (`python3 - <<EOF`, `python3 -c`, `node -e`) are scanned for the
 * files they write or read and the commands they spawn. Pipeline filters (| head,
 * | grep, 2>&1), echo separators and shell noise (set -e, sleep, cd) are dropped.
 *
 * `summarizeBash` returns undefined when the raw command already reads well: a single
 * line, no inline script, and one action (or short enough to show whole).
 *
 * Tuned on ~18k historical bash calls (scripts/bash-summary-corpus.ts re-runs them).
 * Pure: no pi imports, so it runs under plain `node --test`.
 */

export type Kind = "read" | "search" | "list" | "edit" | "write" | "fs" | "run" | "vcs" | "net" | "script" | "other";

export interface Action {
	kind: Kind;
	/** Group key and the word shown first: `read`, `edit`, `git`, `nx`, `pnpm test`, … */
	verb: string;
	object?: string;
}

export interface Group {
	kind: Kind;
	verb: string;
	objects: string[];
}

export interface Summary {
	actions: Action[];
	groups: Group[];
}

/** Single-line commands up to this length are shown raw even with several actions. */
const RAW_MAX = 80;
/** How deep `bash -c`, `eval` and script-spawned commands are followed. */
const MAX_DEPTH = 3;

export function summarizeBash(command: string): Summary | undefined {
	const st: State = { depth: 0, script: false };
	let actions: Action[];
	try {
		actions = shellActions(command, st);
	} catch {
		return undefined;
	}
	if (actions.some((a) => a.kind === "edit" || a.kind === "write")) actions = actions.filter((a) => a.verb !== "mkdir");
	if (actions.length === 0) return undefined;
	const singleLine = !command.includes("\n");
	if (singleLine && !st.script && (actions.length === 1 || command.length <= RAW_MAX)) return undefined;
	return { actions, groups: group(actions) };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export interface SummaryStyle {
	verb(s: string): string;
	object(s: string): string;
	dim(s: string): string;
}

const PLAIN: SummaryStyle = { verb: (s) => s, object: (s) => s, dim: (s) => s };

/** When groups must be dropped, the ones that change things win. */
const PRIORITY: Record<Kind, number> = {
	edit: 0,
	write: 0,
	fs: 1,
	run: 1,
	vcs: 2,
	net: 2,
	script: 3,
	search: 4,
	read: 4,
	list: 5,
	other: 5,
};

/** `edit a.ts, b.ts +2; nx test web; git status, diff` */
export function formatSummary(groups: Group[], style: SummaryStyle = PLAIN, maxGroups = 4, maxObjects = 3): string {
	let shown = groups;
	if (groups.length > maxGroups) {
		const keep = new Set([...groups].sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind]).slice(0, maxGroups));
		shown = groups.filter((g) => keep.has(g));
	}
	const parts = shown.map((g) => {
		const objects = g.objects.slice(0, maxObjects).map(style.object).join(style.dim(", "));
		const more = g.objects.length > maxObjects ? style.dim(` +${g.objects.length - maxObjects}`) : "";
		return style.verb(g.verb) + (objects ? ` ${objects}${more}` : "");
	});
	const hidden = groups.length - shown.length;
	return parts.join(style.dim("; ")) + (hidden > 0 ? style.dim(`; +${hidden} more`) : "");
}

/** Same verb → one group (first-seen order); ranges of one file merge: `a.ts:1-40,80-120`. */
export function group(actions: Action[]): Group[] {
	const groups = new Map<string, Group>();
	for (const a of actions) {
		let g = groups.get(a.verb);
		if (!g) {
			g = { kind: a.kind, verb: a.verb, objects: [] };
			groups.set(a.verb, g);
		}
		if (!a.object || g.objects.includes(a.object)) continue;
		const inFile = a.verb === "search" ? /^(.*) in (\S+)$/.exec(a.object) : null;
		const sameFile = inFile ? g.objects.findIndex((o) => o.endsWith(` in ${inFile[2]}`)) : -1;
		if (inFile && sameFile !== -1) {
			const prev = g.objects[sameFile];
			g.objects[sameFile] = `${prev.slice(0, -(inFile[2].length + 4))}, ${inFile[1]} in ${inFile[2]}`;
			continue;
		}
		const range = a.verb === "read" ? /^(.+?):(\d[\d,-]*)$/.exec(a.object) : null;
		const same = range ? g.objects.findIndex((o) => o === range[1] || o.startsWith(`${range[1]}:`)) : -1;
		if (range && same !== -1) {
			const prev = g.objects[same];
			g.objects[same] = prev.includes(":") ? `${prev},${range[2]}` : a.object;
		} else g.objects.push(a.object);
	}
	return [...groups.values()];
}

// ---------------------------------------------------------------------------
// Shell lexer
// ---------------------------------------------------------------------------

type Word = { t: "w"; v: string };
type Op = { t: "op"; v: string };
type Redir = { t: "r"; fd: string; op: string; target: string; body?: string };
type Tok = Word | Op | Redir;

const BOUNDARY = new Set([" ", "\t", "\r", "\n", ";", "&", "|", "(", ")", "<", ">"]);
const REDIR_RE = /^(\d*)(<<<|<<-|<<|>>|>&|<&|>\||<>|&>>|&>|>|<)/;

/**
 * Tokens of `src` from `start`. With `inSubst`, stops at the `)` closing a `$(` and
 * returns its index as `end`. Heredoc bodies are attached to their `<<` redirection.
 */
function lex(src: string, start = 0, inSubst = false): { toks: Tok[]; end: number } {
	const toks: Tok[] = [];
	const pending: { r: Redir; delim: string; strip: boolean }[] = [];
	const n = src.length;
	let depth = 0;
	let i = start;
	while (i < n) {
		const c = src[i];
		if (c === "\\" && src[i + 1] === "\n") {
			i += 2;
			continue;
		}
		if (c === " " || c === "\t" || c === "\r") {
			i++;
			continue;
		}
		if (c === "\n") {
			toks.push({ t: "op", v: "\n" });
			i++;
			while (pending.length) {
				const h = pending.shift()!;
				const lines: string[] = [];
				while (i < n) {
					let e = src.indexOf("\n", i);
					if (e === -1) e = n;
					const line = src.slice(i, e);
					i = e + 1;
					if ((h.strip ? line.replace(/^\t+/, "") : line).trimEnd() === h.delim) break;
					lines.push(line);
				}
				h.r.body = lines.join("\n");
			}
			continue;
		}
		if (c === "#") {
			while (i < n && src[i] !== "\n") i++;
			continue;
		}
		const two = src.slice(i, i + 2);
		if (two === "&&" || two === "||") {
			toks.push({ t: "op", v: two });
			i += 2;
			continue;
		}
		if (c === "|") {
			toks.push({ t: "op", v: "|" });
			i += two === "|&" ? 2 : 1;
			continue;
		}
		if (c === ";") {
			toks.push({ t: "op", v: two === ";;" ? ";;" : ";" });
			i += two === ";;" ? 2 : 1;
			continue;
		}
		if ((c === "<" || c === ">") && src[i + 1] === "(") {
			const end = lex(src, i + 2, true).end;
			toks.push({ t: "w", v: src.slice(i, end + 1) });
			i = end + 1;
			continue;
		}
		const rm = REDIR_RE.exec(src.slice(i, i + 8));
		if (rm) {
			i += rm[0].length;
			while (src[i] === " " || src[i] === "\t") i++;
			let target = "";
			if (i < n && !BOUNDARY.has(src[i])) {
				const w = readWord(src, i);
				target = w.v;
				i = w.end;
			}
			const r: Redir = { t: "r", fd: rm[1], op: rm[2], target };
			if (r.op === "<<<") r.body = target;
			toks.push(r);
			if (r.op === "<<" || r.op === "<<-") pending.push({ r, delim: target, strip: r.op === "<<-" });
			continue;
		}
		if (c === "&") {
			toks.push({ t: "op", v: "&" });
			i++;
			continue;
		}
		if (c === "(") {
			depth++;
			toks.push({ t: "op", v: "(" });
			i++;
			continue;
		}
		if (c === ")") {
			if (inSubst && depth === 0) return { toks, end: i };
			depth--;
			toks.push({ t: "op", v: ")" });
			i++;
			continue;
		}
		const w = readWord(src, i);
		toks.push({ t: "w", v: w.v });
		i = w.end;
	}
	return { toks, end: n };
}

/** One shell word from `i`, quotes removed; `$(…)`, `${…}` and backticks are kept raw. */
function readWord(src: string, i: number): { v: string; end: number } {
	const n = src.length;
	const start = i;
	let v = "";
	while (i < n) {
		const c = src[i];
		if (BOUNDARY.has(c)) break;
		if (c === "\\") {
			if (src[i + 1] !== "\n") v += src[i + 1] ?? "";
			i += 2;
		} else if (c === "'") {
			const e = src.indexOf("'", i + 1);
			const end = e === -1 ? n : e;
			v += src.slice(i + 1, end);
			i = end + 1;
		} else if (c === "$" && src[i + 1] === "'") {
			let j = i + 2;
			while (j < n && src[j] !== "'") j += src[j] === "\\" ? 2 : 1;
			v += src
				.slice(i + 2, j)
				.replace(/\\n/g, "\n")
				.replace(/\\t/g, "\t")
				.replace(/\\(.)/g, "$1");
			i = j + 1;
		} else if (c === '"') {
			i++;
			while (i < n && src[i] !== '"') {
				const d = src[i];
				if (d === "\\" && i + 1 < n) {
					const next = src[i + 1];
					v += next === "\n" ? "" : '"\\$`'.includes(next) ? next : d + next;
					i += 2;
				} else if (d === "$" && src[i + 1] === "(") {
					const e = lex(src, i + 2, true).end;
					v += src.slice(i, e + 1);
					i = e + 1;
				} else if (d === "`") {
					const e = closeBacktick(src, i);
					v += src.slice(i, e + 1);
					i = e + 1;
				} else {
					v += d;
					i++;
				}
			}
			i++;
		} else if (c === "$" && src[i + 1] === "(") {
			const e = lex(src, i + 2, true).end;
			v += src.slice(i, e + 1);
			i = e + 1;
		} else if (c === "$" && src[i + 1] === "{") {
			const e = src.indexOf("}", i + 2);
			const end = e === -1 ? n - 1 : e;
			v += src.slice(i, end + 1);
			i = end + 1;
		} else if (c === "`") {
			const e = closeBacktick(src, i);
			v += src.slice(i, e + 1);
			i = e + 1;
		} else {
			v += c;
			i++;
		}
	}
	return { v, end: Math.max(i, start + 1) };
}

function closeBacktick(src: string, open: number): number {
	for (let j = open + 1; j < src.length; j++) {
		if (src[j] === "\\") j++;
		else if (src[j] === "`") return j;
	}
	return src.length;
}

// ---------------------------------------------------------------------------
// Simple commands
// ---------------------------------------------------------------------------

interface Cmd {
	words: string[];
	redirs: Redir[];
	/** Index of the pipeline (&&, ||, ;, newline and parens separate them). */
	pipe: number;
	/** Position inside the pipeline. */
	stage: number;
	/** Commands inside `$(…)` of a standalone assignment (`out=$(glab api …)`). */
	substs?: string[];
}

/**
 * Simple commands, in order. Function definitions (`f() {`) are recorded in `functions`
 * (their bodies stay as commands); `case` headers and clause patterns are skipped.
 */
function parse(toks: Tok[], functions: Set<string>): Cmd[] {
	const out: Cmd[] = [];
	let words: string[] = [];
	let redirs: Redir[] = [];
	let pipe = 0;
	let stage = 0;
	let caseDepth = 0;
	let skip: "" | "header" | "pattern" = "";
	const flush = () => {
		if (words.length || redirs.length) out.push({ words, redirs, pipe, stage });
		words = [];
		redirs = [];
	};
	for (let k = 0; k < toks.length; k++) {
		const t = toks[k];
		const atStart = words.length === 0 && redirs.length === 0;
		if (skip === "header") {
			if (t.t === "w" && t.v === "in") skip = "pattern";
			continue;
		}
		if (skip === "pattern") {
			if (t.t === "w" && t.v === "esac") {
				caseDepth--;
				skip = "";
			} else if (t.t === "op" && t.v === ")") skip = "";
			continue;
		}
		if (t.t === "w" && atStart && t.v === "case") {
			caseDepth++;
			skip = "header";
			continue;
		}
		if (t.t === "w" && atStart && t.v === "esac" && caseDepth > 0) {
			caseDepth--;
			continue;
		}
		if (t.t === "op" && t.v === ";;" && caseDepth > 0) {
			flush();
			pipe++;
			stage = 0;
			skip = "pattern";
			continue;
		}
		if (t.t === "op" && t.v === "(" && words.length === 1 && toks[k + 1]?.t === "op" && (toks[k + 1] as Op).v === ")") {
			functions.add(words[0]);
			words = [];
			k++;
			continue;
		}
		if (t.t === "w") words.push(t.v);
		else if (t.t === "r") redirs.push(t);
		else if (t.v === "|") {
			flush();
			stage++;
		} else {
			flush();
			pipe++;
			stage = 0;
		}
	}
	flush();
	return out;
}

const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "}", "done", "fi", "esac", "time"]);

/** Drop control keywords and assignments; expand variables set to literals (`F=a.ts`, `for f in a b`). */
function normalize(cmds: Cmd[], vars: Map<string, string[]>, functions: Set<string>): Cmd[] {
	const out: Cmd[] = [];
	for (const c of cmds) {
		let w = c.words.slice();
		while (w.length && KEYWORDS.has(w[0])) w.shift();
		if (w[0] === "for") {
			if (w[2] === "in" && /^[A-Za-z_]\w*$/.test(w[1])) {
				const items = w.slice(3).flatMap((x) => expand(x, vars));
				if (items.length && items.every(isLiteral)) vars.set(w[1], items);
			}
			continue;
		}
		if (w[0] === "function" && w[1]) {
			functions.add(w[1]);
			w = w.slice(w[2] === "{" ? 3 : 2);
		}
		if (w[0] === "select" || (w[0] && functions.has(w[0]))) continue;
		// Not a command name: leftovers of syntax we don't model (`*pat*)`, `--flag`).
		if (w[0] !== undefined && !/^[\w.@+~/\[:-]/.test(w[0])) continue;
		if (w[0]?.startsWith("-")) continue;
		const substs: string[] = [];
		if (w[0] === "export" || w[0] === "local" || w[0] === "readonly") {
			if (w.slice(1).every((x) => /^[A-Za-z_]\w*(=|$)/.test(x))) w = w.slice(1);
		}
		while (w.length && /^[A-Za-z_]\w*\+?=/.test(w[0])) {
			const a = w.shift()!;
			if (w.length) continue; // VAR=x cmd: environment for cmd only
			const eq = a.indexOf("=");
			const val = a.slice(eq + 1);
			if (val && isLiteral(val)) vars.set(a.slice(0, a[eq - 1] === "+" ? eq - 1 : eq), expand(val, vars));
			else substs.push(...substitutions(val));
		}
		w = w.flatMap((x) => expand(x, vars));
		if (w.length === 0 && c.redirs.length === 0 && substs.length === 0) continue;
		out.push({ ...c, words: w, substs });
	}
	return out;
}

const isLiteral = (s: string) => !s.includes("$(") && !s.includes("`");

/** Inner commands of the top-level `$(…)` in a word (not `$((…))` arithmetic). */
function substitutions(word: string): string[] {
	const out: string[] = [];
	for (let i = word.indexOf("$("); i !== -1; i = word.indexOf("$(", i + 2)) {
		if (word[i + 2] === "(") continue;
		const end = lex(word, i + 2, true).end;
		out.push(word.slice(i + 2, end));
		i = end - 1;
	}
	return out;
}

function expand(word: string, vars: Map<string, string[]>): string[] {
	if (!word.includes("$") || vars.size === 0) return [word];
	let multi: string[] | undefined;
	const once = word.replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a: string | undefined, b: string | undefined) => {
		const vals = vars.get((a ?? b)!);
		if (!vals) return m;
		if (vals.length > 1 && !multi) {
			multi = vals;
			return "\u0000";
		}
		return vals[0];
	});
	const all = multi;
	return all ? all.map((v) => once.replace("\u0000", v)) : [once];
}

// ---------------------------------------------------------------------------
// Commands → actions
// ---------------------------------------------------------------------------

interface State {
	depth: number;
	/** An inline script was analysed; the raw first line is then never good enough. */
	script: boolean;
}

export const act = (kind: Kind, verb: string, object?: string): Action => ({ kind, verb, object: (object && !unresolved(object) && object) || undefined });

/** `$f:1-60`, `$(rg -l x)`: a value only known at run time says nothing. */
const unresolved = (object: string) => /\$[\w{($@*#?!]|`/.test(object.replace(/^(["']).*\1( in .*)?$/, ""));

function shellActions(command: string, st: State): Action[] {
	const functions = new Set<string>();
	const cmds = normalize(parse(lex(command).toks, functions), new Map(), functions);
	const out: Action[] = [];
	let pipe = -1;
	let pipeHasAction = false;
	let stdin: string | undefined;
	for (const c of cmds) {
		if (c.pipe !== pipe) {
			pipe = c.pipe;
			pipeHasAction = false;
			stdin = undefined;
		}
		for (const sub of c.substs ?? []) out.push(...nested(sub, st));
		const redirs = stdin !== undefined ? [...c.redirs, { t: "r", fd: "", op: "<<", target: "", body: stdin } as Redir] : c.redirs;
		let acts = classify(c.words, redirs, st, c.stage, false);
		// Later pipeline stages are filters (| head, | grep x, | jq); keep only ones that change things.
		if (c.stage > 0 && pipeHasAction) acts = acts.filter((a) => CHANGES.has(a.kind));
		if (acts.length) pipeHasAction = true;
		out.push(...acts);
		// `cat <<EOF | python3 -` feeds the heredoc to the next stage.
		stdin = cmdName(c.words[0] ?? "") === "cat" && c.words.length === 1 && !outFile(c.redirs) ? heredoc(c.redirs) : undefined;
	}
	return out;
}

const CHANGES = new Set<Kind>(["edit", "write", "fs", "run"]);

const NOISE = new Set([
	"echo", "printf", "true", "false", ":", "set", "unset", "export", "declare", "typeset", "local", "readonly",
	"shopt", "source", ".", "cd", "pushd", "popd", "sleep", "wait", "exit", "return", "shift", "trap", "clear",
	"test", "[", "[[", "]]", "read", "let", "alias", "unalias", "hash", "ulimit", "umask", "break", "continue",
	"pwd", "dirname", "basename", "date", "sync", "tput", "stty", "history", "setopt", "unsetopt", "emulate", "eval_gettext",
]);

const FILTERS = new Set([
	"sort", "uniq", "cut", "tr", "column", "fmt", "fold", "paste", "tac", "rev", "expand", "unexpand", "iconv", "base64",
	"xxd", "od", "hexdump", "strings", "md5", "md5sum", "shasum", "sha1sum", "sha256sum", "pbcopy", "pbpaste", "colrm",
	"less", "more", "cat", "head", "tail", "grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "jq", "yq", "wc", "nl",
]);

const TEST_TOOLS = new Set(["jest", "vitest", "mocha", "ava", "pytest", "playwright", "cypress", "tap", "jasmine", "karma"]);
const DEV_TOOLS = new Set([
	"eslint", "prettier", "biome", "oxlint", "stylelint", "ruff", "black", "isort", "flake8", "pylint", "mypy", "pyright",
	"knip", "tsc", "vue-tsc", "markdownlint", "shellcheck", "depcheck", "madge", "syncpack", "nx", "turbo", "vite", "next",
	"webpack", "rollup", "esbuild", "tsup", "storybook", "astro", "nuxt", "lerna", "changeset", "graphql-codegen", "prisma",
	"drizzle-kit", "wrangler", "vercel", "tsx", "ts-node", "lint-staged", "concurrently", "nodemon", "alembic", "uvicorn",
	"gunicorn", "flask", "celery", "tox", "nox", "mkdocs", "pre-commit", "commitlint", "size-limit", "unbuild", "vue-cli-service",
]);
const RUN_CMDS = new Set([
	"make", "just", "cargo", "go", "gradle", "gradlew", "mvn", "docker", "docker-compose", "podman", "kubectl", "helm",
	"terraform", "brew", "pip", "pip3", "pipx", "conda", "rustc", "gcc", "clang", "javac", "java", "swift", "xcodebuild",
	"dotnet", "rake", "bundle", "mix", "sbt", "cmake", "ninja",
]);
const PMS = new Set(["pnpm", "npm", "yarn", "bun"]);
const PM_COMMANDS = new Set([
	"install", "i", "add", "remove", "rm", "uninstall", "update", "up", "upgrade", "ci", "link", "unlink", "why", "ls", "list",
	"outdated", "audit", "publish", "pack", "info", "view", "init", "create", "config", "store", "prune", "dedupe", "rebuild",
	"import", "patch", "patch-commit", "version", "login", "whoami", "cache", "env", "root", "bin", "licenses", "fetch",
]);

/** Common options that take a value, across test runners, linters and build tools. */
const TOOL_VALUED = [
	"-c", "--config", "-p", "--project", "--reporter", "--outputFile", "-t", "--testNamePattern", "-k", "-m", "--maxWorkers",
	"-w", "--shard", "--format", "-f", "--ext", "--max-warnings", "--cache-location", "--rule", "--parser", "--env", "--plugin",
	"--ignore-path", "--ignore-pattern", "-o", "--output", "--outDir", "--out-dir", "--target", "-r", "--require", "--workers",
	"--grep", "-g", "--timeout", "--retries", "--browser", "--configuration", "--exclude", "--exclude-task", "--parallel",
	"--base", "--head", "--projects", "--testPathPattern", "--coverageReporters", "--environment", "--root", "--dir",
	"--log-level", "--loglevel", "--mode", "--port", "--host", "--tsconfig", "--rootDir", "--select", "--ignore", "--tb",
	"--cov", "--junitxml", "-n", "--maxfail", "--durations", "--deselect", "--color", "--import",
];

function classify(words: string[], redirs: Redir[], st: State, stage: number, xargs: boolean): Action[] {
	if (words.length === 0) return [];
	const name = cmdName(words[0]);
	const args = words.slice(1);

	// `scripts/eval`, `./test`: a program on disk, not the shell builtin of that name.
	if (words[0].includes("/") && (NOISE.has(name) || name === "eval" || name === "exec")) return generic(name, args, "run");

	const unwrapped = unwrap(name, args);
	if (unwrapped) return classify(unwrapped, redirs, st, stage, xargs || name === "xargs");

	if (NOISE.has(name)) {
		const out = (name === "echo" || name === "printf") && outFile(redirs);
		return out ? [act("write", "write", short(out))] : [];
	}

	switch (name) {
		case "cat":
		case "bat":
		case "batcat":
		case "nl":
		case "less":
		case "more": {
			const out = outFile(redirs);
			if (out && name === "cat") return [act("write", "write", short(out))];
			return readFiles(parseArgs(args, name === "nl" ? ["-b", "-w", "-s", "-v", "-i", "-n"] : []).pos, stage, xargs);
		}
		case "tee": {
			const files = parseArgs(args).pos.filter((f) => !DEV_NULL.has(f));
			return files.map((f) => act("write", "write", short(f)));
		}
		case "sed":
			return sed(args, stage, xargs);
		case "head":
		case "tail":
			return headTail(name, args, stage, xargs);
		case "wc": {
			const files = parseArgs(args).pos;
			return files.map((f) => act("read", "count", short(f)));
		}
		case "awk":
		case "gawk":
			return awk(args, stage, xargs);
		case "jq":
		case "yq": {
			const p = parseArgs(skipPairs(args, ["--arg", "--argjson", "--slurpfile", "--rawfile"]), ["-f", "--indent", "--from-file"]);
			const files = p.opts.has("-n") ? [] : p.pos.slice(p.opts.has("-f") || p.opts.has("--from-file") ? 0 : 1);
			return readFiles(files, stage, xargs);
		}
		case "rg":
		case "grep":
		case "egrep":
		case "fgrep":
		case "ag":
		case "ack":
			return grep(name, args, stage, xargs);
		case "find":
			return find(args);
		case "fd":
		case "fdfind": {
			const p = parseArgs(args, ["-e", "--extension", "-t", "--type", "-d", "--max-depth", "-E", "--exclude", "-x", "--exec"]);
			return [act("list", "find", p.pos[0] ? quote(p.pos[0]) : shortDir(p.pos[1] ?? "."))];
		}
		case "ls":
		case "eza":
		case "exa":
		case "lsd":
		case "tree":
		case "ll": {
			const dirs = parseArgs(args, ["-L", "-I", "--level", "-P", "--ignore-glob", "-T"]).pos;
			return (dirs.length ? dirs : ["."]).map((d) => act("list", "ls", shortDir(d)));
		}
		case "which":
		case "type":
		case "where":
		case "whereis":
			return [act("other", "which", parseArgs(args).pos.join(" "))];
		case "diff":
		case "cmp":
		case "colordiff":
		case "delta":
			return parseArgs(args, ["-U", "--unified", "-C", "--context", "-x", "--exclude", "-I"]).pos.map((f) => act("read", "diff", short(f)));
		case "cp":
		case "mv":
		case "rsync":
		case "scp":
		case "ln":
		case "install": {
			const pos = parseArgs(args, ["-t", "--target-directory", "-e", "--exclude", "-m", "--mode", "-S", "--suffix"]).pos;
			if (pos.length < 2) return [act("fs", name, pos[0] && short(pos[0]))];
			const from = short(pos[0]) + (pos.length > 2 ? ` +${pos.length - 2}` : "");
			return [act("fs", name, `${from} → ${short(pos.at(-1)!)}`)];
		}
		case "rm":
		case "trash":
		case "rmdir":
		case "unlink":
		case "shred":
			return parseArgs(args).pos.map((f) => act("fs", name, short(f)));
		case "mkdir":
		case "touch":
			return parseArgs(args, ["-m", "--mode", "-d", "-t", "-r"]).pos.map((f) => act("other", name, name === "mkdir" ? shortDir(f) : short(f)));
		case "chmod":
		case "chown":
		case "chgrp":
			return parseArgs(args).pos.slice(1).map((f) => act("other", name, short(f)));
		case "curl":
		case "wget":
		case "http":
		case "https":
		case "xh":
			return curl(name, args);
		case "open":
		case "xdg-open": {
			const target = parseArgs(args, ["-a", "-b"]).pos[0];
			return [act("other", "open", target && (isUrl(target) ? urlShort(target) : short(target)))];
		}
		case "git":
			return git(args, redirs, st, stage, xargs);
		case "glab":
		case "gh":
			if (args[0] === "api") {
				const p = parseArgs(args.slice(1), ["--hostname", "-X", "--method", "-f", "-F", "--field", "--raw-field", "-H", "--header", "--jq", "-q", "--template", "-t", "--input", "--cache"]);
				const endpoint = p.pos[0] && decodeURIComponent(p.pos[0].replace(/%(?![0-9a-f]{2})/gi, "%25")).replace(/[?#].*$/, "");
				const method = p.opts.get("-X") ?? p.opts.get("--method");
				const tail = endpoint && !unresolved(endpoint) ? endpoint.split("/").filter(Boolean).slice(-3).join("/") : undefined;
				return [act("net", `${name} api${typeof method === "string" && method.toUpperCase() !== "GET" ? ` ${method.toUpperCase()}` : ""}`, tail)];
			}
			return generic(name, args, "other");
		case "src":
			if (args[0] === "search") {
				const q = parseArgs(args.slice(1), ["-display", "-stream", "-timeout"]).pos.at(-1);
				return [act("search", "sourcegraph", q && quote(q))];
			}
			return generic(name, args, "other");
		case "npx":
		case "pnpx":
		case "bunx": {
			const rest = skipOptions(args, ["-p", "--package", "-c", "--call"]);
			return rest.length ? runTool(stripVersion(rest[0]), rest.slice(1), redirs, st, stage) : [];
		}
		case "uv":
		case "uvx":
		case "poetry":
		case "pipenv":
		case "pdm":
		case "hatch":
		case "rye":
			return pythonEnv(name, args, redirs, st, stage);
		case "python":
			return python(args, redirs, st, stage);
		case "node":
		case "deno":
			return node(name, args, redirs, st, stage);
		case "perl":
			return perl(args, stage, xargs);
		case "ruby": {
			const p = parseArgs(args, ["-e", "-r", "-I"]);
			if (p.opts.has("-e")) return [act("script", "ruby", firstStatement(String(p.opts.get("-e")), "#"))];
			return [act("run", "ruby", p.pos[0] && short(p.pos[0]))];
		}
		case "bash":
		case "sh":
		case "zsh":
		case "dash":
		case "fish": {
			const i = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
			if (i !== -1 && args[i + 1] !== undefined) return nested(args[i + 1], st);
			const pos = parseArgs(args, ["-o", "-O"]).pos;
			if (pos.length) return [act("run", name, short(pos[0]))];
			const body = heredoc(redirs);
			return body ? nested(body, st) : [];
		}
		case "eval":
			return nested(args.join(" "), st);
	}

	if (PMS.has(name)) return packageManager(name, args, redirs, st, stage);
	if (TEST_TOOLS.has(name) || DEV_TOOLS.has(name)) return runTool(name, args, redirs, st, stage);
	if (FILTERS.has(name)) return stage === 0 ? readFiles(parseArgs(args).pos.filter(looksLikePath), stage, false) : [];
	if (RUN_CMDS.has(name)) return generic(name, args, "run");
	return generic(name, args, "other");
}

/** `env X=1 timeout 30 nohup cmd …` → `cmd …`; undefined when `name` wraps nothing. */
function unwrap(name: string, args: string[]): string[] | undefined {
	switch (name) {
		case "env":
			return skipOptions(args, ["-u", "-S", "-C", "--unset", "--chdir"], (a) => /^[A-Za-z_]\w*=/.test(a));
		case "time":
		case "nohup":
		case "exec":
		case "builtin":
		case "noglob":
		case "nocorrect":
		case "unbuffer":
		case "chronic":
			return skipOptions(args, []);
		case "timeout":
		case "gtimeout":
			return skipOptions(args, ["-s", "-k", "--signal", "--kill-after"]).slice(1);
		case "sudo":
		case "doas":
			return skipOptions(args, ["-u", "-g", "-C", "-h", "-p", "--user", "--group"]);
		case "nice":
			return skipOptions(args, ["-n", "--adjustment"]);
		case "command":
			if (args[0] === "-v" || args[0] === "-V") return ["which", ...args.slice(1)];
			return skipOptions(args, []);
		case "caffeinate":
			return skipOptions(args, ["-t", "-w"]);
		case "stdbuf":
			return skipOptions(args, ["-i", "-o", "-e"]);
		case "watch":
			return skipOptions(args, ["-n", "--interval", "-d"]);
		case "xargs":
			return skipOptions(args, ["-n", "-I", "-i", "-L", "-P", "-d", "-s", "-E", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file"]);
	}
	return undefined;
}

function nested(command: string, st: State): Action[] {
	if (st.depth >= MAX_DEPTH) return [];
	st.depth++;
	try {
		return shellActions(command, st);
	} finally {
		st.depth--;
	}
}

// --- reading -------------------------------------------------------------

function readFiles(files: string[], stage: number, xargs: boolean, range = ""): Action[] {
	const real = files.filter((f) => f !== "-" && !DEV_NULL.has(f));
	if (real.length === 0) return xargs && stage >= 0 ? [act("read", "read", "…")] : [];
	return real.map((f) => act("read", "read", short(f) + range));
}

function sed(args: string[], stage: number, xargs: boolean): Action[] {
	let inPlace = false;
	let quiet = false;
	let script: string | undefined;
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "-e" || a === "--expression") script ??= args[++i];
		else if (a.startsWith("--expression=")) script ??= a.slice(13);
		else if (a === "-f" || a === "--file") {
			script ??= "";
			i++;
		} else if (a === "-i" || a === "--in-place") {
			inPlace = true;
			if (args[i + 1] === "") i++; // BSD: -i ''
		} else if (a.startsWith("--in-place=") || /^-i\S/.test(a)) inPlace = true;
		else if (a === "-n" || a === "--quiet" || a === "--silent") quiet = true;
		else if (/^-[a-zA-Z]+$/.test(a)) {
			if (a.includes("n")) quiet = true;
			if (a.includes("i")) inPlace = true;
		} else if (a.startsWith("--")) continue;
		else if (script === undefined) script = a;
		else files.push(a);
	}
	if (inPlace) {
		if (files.length === 0) return xargs ? [act("edit", "edit", "…")] : [];
		return files.map((f) => act("edit", "edit", short(f)));
	}
	return readFiles(files, stage, xargs, quiet && script ? sedRange(script) : "");
}

/** `10,80p` → `:10-80`; `1,20p;40,60p` → `:1-20,40-60`; anything else → no range. */
function sedRange(script: string): string {
	const ranges: string[] = [];
	for (const part of script.split(/[;\n]/).map((s) => s.trim()).filter(Boolean)) {
		if (/^\d+q$/.test(part)) continue;
		const m = /^(\d+|\$)(?:\s*,\s*(\d+|\$|\+\d+))?\s*p$/.exec(part);
		if (!m) return "";
		ranges.push(m[2] ? `${m[1]}-${m[2].replace(/^\+/, "+")}` : m[1]);
	}
	return ranges.length ? `:${ranges.join(",")}` : "";
}

function headTail(name: string, args: string[], stage: number, xargs: boolean): Action[] {
	let count: string | undefined;
	let follow = false;
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "-n" || a === "--lines") count = args[++i];
		else if (a.startsWith("--lines=")) count = a.slice(8);
		else if (/^-n[+\d]/.test(a)) count = a.slice(2);
		else if (/^-\d+$/.test(a)) count = a.slice(1);
		else if (a === "-c" || a === "--bytes") i++;
		else if (a === "-f" || a === "-F" || a === "--follow") follow = true;
		else if (a.startsWith("-") && a !== "-") continue;
		else files.push(a);
	}
	if (files.length === 0) return stage === 0 && xargs ? readFiles([], stage, xargs) : [];
	let range = "";
	if (name === "head" && count && /^\d+$/.test(count)) range = `:1-${count}`;
	else if (name === "tail" && count?.startsWith("+")) range = `:${count.slice(1)}-`;
	const suffix = name === "tail" && !range ? (follow ? " (follow)" : count ? ` (last ${count})` : " (tail)") : "";
	return readFiles(files, stage, xargs, range).map((a) => ({ ...a, object: a.object + suffix }));
}

function awk(args: string[], stage: number, xargs: boolean): Action[] {
	const p = parseArgs(args, ["-F", "-v", "-f"]);
	const program = p.opts.has("-f") ? "" : (p.pos[0] ?? "");
	const files = p.pos.slice(p.opts.has("-f") ? 0 : 1);
	const m = /NR\s*>=?\s*(\d+)\s*&&\s*NR\s*<=?\s*(\d+)/.exec(program);
	return readFiles(files, stage, xargs, m ? `:${m[1]}-${m[2]}` : "");
}

const RG_VALUED = [
	"-e", "--regexp", "-f", "--file", "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "--type-add", "-A",
	"-B", "-C", "--after-context", "--before-context", "--context", "-m", "--max-count", "-M", "--max-columns", "-j",
	"--threads", "-E", "--encoding", "--sort", "--sortr", "-r", "--replace", "--color", "--colors", "-d", "--max-depth",
	"--path-separator", "--pre", "--pre-glob", "--ignore-file", "--max-filesize", "--engine", "--context-separator",
	"--field-match-separator", "--field-context-separator",
];
const GREP_VALUED = [
	"-e", "--regexp", "-f", "--file", "-m", "--max-count", "-A", "-B", "-C", "--context", "-d", "-D", "--include",
	"--exclude", "--exclude-dir", "--exclude-from", "--color", "--colour", "--label", "--binary-files", "--devices",
	"--directories", "-G", "--ignore-dir",
];

function grep(name: string, args: string[], stage: number, xargs: boolean): Action[] {
	const p = parseArgs(args, name === "rg" ? RG_VALUED : GREP_VALUED);
	if (name === "rg" && p.opts.has("--files")) {
		const glob = p.all.find(([k]) => k === "-g" || k === "--glob")?.[1];
		return [act("list", "find", typeof glob === "string" ? quote(glob) : shortDir(p.pos[0] ?? "."))];
	}
	const patterns = p.all.filter(([k]) => k === "-e" || k === "--regexp").map(([, v]) => String(v));
	if (p.opts.has("-f") || p.opts.has("--file")) patterns.push(`<${short(String(p.opts.get("-f") ?? p.opts.get("--file")))}>`);
	const paths = patterns.length ? p.pos : p.pos.slice(1);
	if (!patterns.length && p.pos[0] !== undefined) patterns.push(p.pos[0]);
	if (stage > 0 && paths.length === 0 && !xargs) return [];
	if (patterns.length === 0) return [];
	const inFile = paths.length === 1 && EXT_RE.test(paths[0]) && !paths[0].includes("$") ? ` in ${short(paths[0])}` : "";
	const pattern = patterns.join("|").replace(/\\\|/g, "|");
	return [act("search", "search", quote(pattern) + inFile)];
}

function find(args: string[]): Action[] {
	const paths: string[] = [];
	const patterns: string[] = [];
	let i = 0;
	while (i < args.length && !/^[-(!]/.test(args[i])) paths.push(args[i++]);
	let changes: Action | undefined;
	for (; i < args.length; i++) {
		const a = args[i];
		if (/^-i?(name|path|regex|wholename)$/.test(a) && args[i + 1] !== undefined) {
			const negated = args[i - 1] === "!" || args[i - 1] === "-not";
			const pruned = args[i + 2] === "-prune";
			i++;
			if (!negated && !pruned) patterns.push(args[i]);
		}
		else if (a === "-delete") changes = act("fs", "rm", "found files");
	}
	const object = patterns.length ? quote(patterns.join("|")) : shortDir(paths[0] ?? ".");
	return changes ? [act("list", "find", object), changes] : [act("list", "find", object)];
}

function perl(args: string[], stage: number, xargs: boolean): Action[] {
	let inPlace = false;
	let code: string | undefined;
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (/^-[a-zA-Z0-9]*$|^-i\S*$|^-[a-zA-Z0-9]*i\S*$/.test(a) && a.length > 1) {
			if (/^-[^-]*i/.test(a)) inPlace = true;
			if (/e$/.test(a)) code = args[++i];
		} else if (code === undefined) code = a;
		else files.push(a);
	}
	if (inPlace) return files.length ? files.map((f) => act("edit", "edit", short(f))) : xargs ? [act("edit", "edit", "…")] : [];
	return readFiles(files, stage, xargs);
}

function curl(name: string, args: string[]): Action[] {
	const p = parseArgs(args, ["-X", "--request", "-H", "--header", "-d", "--data", "--data-raw", "--data-binary", "-o", "--output", "-u", "--user", "-A", "-e", "-F", "--form", "-m", "--max-time", "--connect-timeout", "-w", "--write-out", "-b", "-c", "-T", "--json", "-K", "--retry", "--url"]);
	const url = (p.opts.get("--url") as string | undefined) ?? p.pos.find((a) => isUrl(a) || /^[\w.-]+\.[a-z]{2,}(:\d+)?\//i.test(a)) ?? p.pos[0];
	const method = p.opts.get("-X") ?? p.opts.get("--request");
	const verb = typeof method === "string" && method.toUpperCase() !== "GET" ? `${name} ${method.toUpperCase()}` : name;
	return [act("net", verb, url && urlShort(url))];
}

// --- git -----------------------------------------------------------------

const GIT_FIRST_ARG = new Set([
	"show", "checkout", "switch", "rebase", "merge", "cherry-pick", "revert", "stash", "worktree", "restore", "reset",
	"branch", "tag", "blame", "bisect", "remote", "submodule", "diff", "log", "add", "rm", "mv", "clone", "push", "fetch", "pull",
]);

function git(args: string[], redirs: Redir[], st: State, stage: number, xargs: boolean): Action[] {
	let i = 0;
	while (i < args.length && args[i].startsWith("-")) {
		if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(args[i])) i++;
		i++;
	}
	const sub = args[i];
	const rest = args.slice(i + 1);
	if (!sub) return [act("vcs", "git")];
	if (sub === "grep") return grep("grep", rest, stage, xargs);
	if (sub === "commit") {
		const msg = commitMessage(rest, redirs);
		return [act("vcs", "git", msg ? `commit ${quote(msg, 40)}` : "commit")];
	}
	if (sub === "apply" || sub === "am") return [act("edit", "patch", parseArgs(rest).pos.filter((f) => f !== "-").map(short).join(", "))];
	let object = sub;
	if (GIT_FIRST_ARG.has(sub)) {
		const pos = parseArgs(rest, ["-m", "-n", "--max-count", "--author", "--since", "--until", "--format", "--pretty", "-b", "-B", "--grep", "-S", "-G", "--date", "-U", "--unified", "--depth", "--onto", "-s", "--strategy", "-X", "--diff-filter", "--abbrev", "-L", "-o", "--origin", "--branch", "-c"]).pos;
		const first = pos[0];
		if (first) object += ` ${looksLikePath(first) ? short(first) : /^[0-9a-f]{12,}$/.test(first) ? first.slice(0, 10) : trunc(first, 28)}`;
	}
	return [act("vcs", "git", object)];
}

function commitMessage(args: string[], redirs: Redir[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "-m" || a === "--message" || /^-[a-zA-Z]*m$/.test(a)) return firstLine(args[i + 1] ?? "");
		if (a.startsWith("--message=")) return firstLine(a.slice(10));
		if (a === "-F" || a === "--file") return args[i + 1] === "-" ? firstLine(heredoc(redirs) ?? "") : undefined;
	}
	return undefined;
}

/** First line of a word; `$(cat <<'EOF' … EOF)` gives the heredoc's first line. */
function firstLine(word: string): string {
	const m = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n\s*([^\n]*)/.exec(word);
	return (word.includes("$(") && m ? m[2] : word).split("\n")[0].trim();
}

// --- package managers and tools -------------------------------------------

function packageManager(pm: string, args: string[], redirs: Redir[], st: State, stage: number): Action[] {
	let rest = skipOptions(args, ["-C", "--dir", "--filter", "-F", "--prefix", "--cwd", "--workspace", "--reporter", "--loglevel"]);
	let sub = rest[0];
	if (!sub) return [act("run", pm)];
	if (pm === "yarn" && sub === "workspace") {
		rest = rest.slice(2);
		sub = rest[0];
		if (!sub) return [act("run", pm)];
	}
	if (sub === "run" || sub === "run-script" || sub === "exec" || sub === "x" || sub === "dlx") {
		rest = skipOptions(rest.slice(1), []);
		const script = rest[0];
		if (!script) return [act("run", `${pm} ${sub}`)];
		if (sub !== "run" && sub !== "run-script") return runTool(stripVersion(script), rest.slice(1), redirs, st, stage);
		return runScript(pm, script, rest.slice(1), redirs, st, stage);
	}
	if (PM_COMMANDS.has(sub)) {
		const pkgs = parseArgs(rest.slice(1)).pos.slice(0, 2).map((p) => trunc(p, 24));
		return [act("run", `${pm} ${sub}`, pkgs.join(" "))];
	}
	return runScript(pm, sub, rest.slice(1), redirs, st, stage);
}

/** `pnpm test …`: a known binary shows as itself (`eslint .`), a package script as `pnpm test`. */
function runScript(pm: string, script: string, args: string[], redirs: Redir[], st: State, stage: number): Action[] {
	if (TEST_TOOLS.has(script) || DEV_TOOLS.has(script) || script === "node" || script === "python") return runTool(script, args, redirs, st, stage);
	return [act("run", `${pm} ${script}`, toolObject(args))];
}

function runTool(tool: string, args: string[], redirs: Redir[], st: State, stage: number): Action[] {
	const name = cmdName(tool);
	if (name === "node" || name === "python" || PMS.has(name)) return classify([name, ...args], redirs, st, stage, false);
	let rest = args;
	if ((name === "playwright" && rest[0] === "test") || (name === "vitest" && /^(run|watch|related|bench)$/.test(rest[0] ?? ""))) rest = rest.slice(1);
	return [act("run", name, toolObject(rest))];
}

/** Subcommand words and the first path: `test web billing +2`, `check src`, `a.test.ts`. */
function toolObject(args: string[]): string | undefined {
	const { pos } = parseArgs(args, TOOL_VALUED);
	const subs: string[] = [];
	const paths: string[] = [];
	for (const p of pos) {
		if (looksLikePath(p) || p === "." || p.includes("*")) paths.push(p);
		else if (!paths.length && subs.length < 2 && /^[\w:@.-]+$/.test(p) && p.length <= 30) subs.push(p);
	}
	if (paths.length) subs.push(short(paths[0]) + (paths.length > 1 ? ` +${paths.length - 1}` : ""));
	return subs.join(" ") || undefined;
}

/** `glab mr view 123 --comments` → `glab mr view 123`: leading non-flag words, up to three. */
function generic(name: string, args: string[], kind: Kind): Action[] {
	const subs: string[] = [];
	for (const a of args) {
		if (a.startsWith("-") || subs.length >= 3) break;
		subs.push(looksLikePath(a) ? short(a) : isUrl(a) ? urlShort(a) : /\s/.test(a) ? quote(a, 24) : trunc(a, 30));
	}
	return [act(kind, name, subs.join(" "))];
}

// --- python / node -------------------------------------------------------

function pythonEnv(name: string, args: string[], redirs: Redir[], st: State, stage: number): Action[] {
	if (name === "uvx") {
		const rest = skipOptions(args, ["--from", "--with", "--python", "-p"]);
		return rest.length ? runTool(stripVersion(rest[0]), rest.slice(1), redirs, st, stage) : [];
	}
	if (args[0] === "run") {
		const rest = skipOptions(args.slice(1), ["--with", "--python", "-p", "--project", "--directory", "--extra", "--group", "--env-file", "--package", "--with-requirements", "--index"]);
		if (rest.length === 0) return [];
		const cmd = cmdName(rest[0]);
		if (TEST_TOOLS.has(cmd) || DEV_TOOLS.has(cmd)) return runTool(cmd, rest.slice(1), redirs, st, stage);
		return classify(rest, redirs, st, stage, false);
	}
	return [act("run", `${name} ${args[0] ?? ""}`.trim(), toolObject(args.slice(1)))];
}

function python(args: string[], redirs: Redir[], st: State, stage: number): Action[] {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "-c") return code(analyzePython(args[i + 1] ?? "", st), stage);
		if (a === "-m") {
			const mod = args[i + 1] ?? "";
			const rest = args.slice(i + 2);
			if (mod === "json.tool") return readFiles(rest, stage, false);
			if (mod === "pip") return [act("run", "pip", toolObject(rest))];
			return runTool(mod, rest, redirs, st, stage);
		}
		if (a === "-X" || a === "-W") {
			i++;
			continue;
		}
		if (a.startsWith("-") && a !== "-") continue;
		if (a === "-") break;
		return [act("run", "python", short(a))];
	}
	const body = heredoc(redirs);
	if (body !== undefined) return code(analyzePython(body, st), stage);
	const file = redirs.find((r) => r.op === "<")?.target;
	return file ? [act("run", "python", short(file))] : [];
}

function node(name: string, args: string[], redirs: Redir[], st: State, stage: number): Action[] {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "-e" || a === "--eval" || a === "-p" || a === "--print" || (name === "deno" && a === "eval")) {
			return code(analyzeJs(args[i + 1] ?? "", st), stage);
		}
		if (a === "--test") return [act("run", `${name} --test`, toolObject(args.slice(i + 1)))];
		if (["-r", "--require", "--import", "--loader", "--experimental-loader", "--conditions", "-C", "--env-file"].includes(a)) {
			i++;
			continue;
		}
		if (name === "deno" && (a === "run" || a === "task" || a === "test")) continue;
		if (a.startsWith("-") && a !== "-") continue;
		if (a === "-") break;
		return [act("run", name, short(a))];
	}
	const body = heredoc(redirs);
	return body !== undefined ? code(analyzeJs(body, st), stage) : [];
}

/** A script reading stdin later in a pipeline (`curl … | python3 -c 'json…'`) is a filter. */
function code(actions: Action[], stage: number): Action[] {
	return stage > 0 ? actions.filter((a) => CHANGES.has(a.kind)) : actions;
}

interface Lang {
	comment: "#" | "//";
	/** Calls whose arguments are replacement text, not file names. */
	replace: RegExp;
	assign: RegExp;
	loop: RegExp;
	writes: { re: RegExp; arg: number }[];
	reads: { re: RegExp; arg: number }[];
	exec: RegExp;
	http: RegExp;
}

const PY: Lang = {
	comment: "#",
	replace: /\.(?:replace|sub|subn)\(|\bre\.(?:sub|subn)\(/g,
	assign: /^[ \t]*([A-Za-z_]\w*)[ \t]*(?::[^=\n]+)?=(?!=)[ \t]*/gm,
	loop: /\bfor\s+([A-Za-z_]\w*)\s+in\s+/g,
	writes: [
		{ re: /\bshutil\.(?:copy|copy2|copyfile|copytree|move)\(/g, arg: 1 },
		{ re: /\bos\.(?:rename|replace)\(/g, arg: 1 },
		{ re: /\bos\.(?:remove|unlink)\(|\bshutil\.rmtree\(/g, arg: 0 },
		{ re: /\.to_(?:csv|json|parquet|excel)\(/g, arg: 0 },
	],
	reads: [
		{ re: /\bpd\.read_(?:csv|json|parquet|excel|table)\(/g, arg: 0 },
	],
	exec: /\b(?:subprocess|sp)\.(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)\(|\bos\.(?:system|popen)\(/g,
	http: /\b(?:requests|httpx|session|client)\.(?:get|post|put|patch|delete|head|request)\(|\burlopen\(|\burllib\.request\.Request\(/g,
};

const JS: Lang = {
	comment: "//",
	replace: /\.(?:replace|replaceAll)\(/g,
	assign: /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g,
	loop: /\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+/g,
	writes: [
		{ re: /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|outputFileSync|outputFile|writeJsonSync|writeJSONSync|writeJson)\(/g, arg: 0 },
		{ re: /\b(?:renameSync|copyFileSync|cpSync|rename|copyFile)\(/g, arg: 1 },
		{ re: /\b(?:unlinkSync|rmSync|rmdirSync)\(/g, arg: 0 },
	],
	reads: [
		{ re: /\b(?:readFileSync|readFile|readJsonSync|readJSONSync|readJson)\(/g, arg: 0 },
		{ re: /\brequire\(\s*(?=["'][^"']+\.json["'])/g, arg: 0 },
	],
	exec: /(?:\b(?:child_process|cp)\.|\)\.|(?<![\w.$]))(?:execSync|execFileSync|spawnSync|execaSync|exec|execFile|spawn|execa)\(/g,
	http: /\bfetch\(|\baxios(?:\.(?:get|post|put|patch|delete))?\(|\bhttps?\.(?:get|request)\(/g,
};

function analyzePython(src: string, st: State): Action[] {
	st.script = true;
	const s = new Script(src, PY);
	// pathlib: X.write_text(…), X.read_text(), X.open("w"); builtin open(X, mode).
	for (const m of s.code.matchAll(/\.(write_text|write_bytes|read_text|read_bytes|open|unlink|touch)\(/g)) {
		const recv = receiverBefore(s.code, m.index);
		if (!recv || /^(?:os|io|codecs|tarfile|zipfile|gzip|webbrowser|sqlite3|Image)$/.test(recv)) continue;
		const method = m[1];
		let write = method.startsWith("write") || method === "unlink" || method === "touch";
		if (method === "open") write = /[wax+]/.test(s.literal(s.args(m.index + m[0].length - 1)[0] ?? "") ?? "");
		s.mark(recv, write);
	}
	for (const m of s.code.matchAll(/(?<![\w.])(?:(?:io|codecs)\.)?open\(/g)) {
		const args = s.args(m.index + m[0].length - 1);
		const modeArg = args.find((a) => /^\s*mode\s*=/.test(a)) ?? args[1] ?? "";
		s.mark(args[0] ?? "", /[wax+]/.test(s.literal(modeArg.replace(/^\s*mode\s*=/, "")) ?? ""));
	}
	return s.actions("python", analyzePythonDb(s.code));
}

function analyzePythonDb(code: string): Action[] {
	const sqlite = /\bsqlite3\.connect\(\s*[rf]?["']([^"']+)["']/.exec(code);
	if (sqlite) return [act("read", "query", short(sqlite[1]))];
	if (/\bsnowflake\b/.test(code)) return [act("read", "query", "snowflake")];
	if (/\bduckdb\b/.test(code)) return [act("read", "query", "duckdb")];
	if (/\b(?:psycopg2?|sqlalchemy|asyncpg)\b/.test(code)) return [act("read", "query", "postgres")];
	return [];
}

function analyzeJs(src: string, st: State): Action[] {
	st.script = true;
	return new Script(src, JS).actions("node", []);
}

/**
 * A light, regex-and-brackets reading of an inline script: which files it writes and
 * reads, which commands it spawns, which hosts it fetches. Arguments of
 * `.replace()` / `re.sub()` are blanked first so replacement text isn't taken for paths.
 */
class Script {
	readonly code: string;
	readonly lang: Lang;
	readonly hasReplace: boolean;
	private readonly vars = new Map<string, string[]>();
	private readonly raw = new Map<string, string>();
	readonly written: string[] = [];
	readonly read: string[] = [];
	wroteSomething = false;
	readSomething = false;

	constructor(src: string, lang: Lang) {
		this.lang = lang;
		const plain = stripComments(src, lang.comment);
		const spans = callSpans(plain, lang.replace);
		this.hasReplace = spans.length > 0;
		this.code = blank(plain, spans);
		this.collectVars();
		for (const { re, arg } of lang.writes) for (const m of this.code.matchAll(re)) this.mark(this.args(m.index + m[0].length - 1)[arg] ?? "", true);
		for (const { re, arg } of lang.reads) for (const m of this.code.matchAll(re)) {
			const open = this.code.lastIndexOf("(", m.index + m[0].length);
			this.mark(this.args(open)[arg] ?? "", false);
		}
	}

	/** Record the paths an expression names as written or read. */
	mark(expr: string, write: boolean): void {
		const paths = this.paths(expr);
		if (write) {
			this.wroteSomething = true;
			this.written.push(...paths);
		} else {
			this.readSomething = true;
			this.read.push(...paths);
		}
	}

	actions(runner: string, extra: Action[]): Action[] {
		const out: Action[] = [];
		const written = uniq(this.written);
		const read = uniq(this.read);
		if (this.wroteSomething) {
			const edits = this.hasReplace || read.some((r) => written.includes(r)) || (read.length === 0 && this.readSomething);
			if (!edits) out.push(...read.map((r) => act("read", "read", short(r))));
			const targets = written.length ? written : this.candidates();
			const kind: Kind = edits ? "edit" : "write";
			if (targets.length) out.push(...targets.map((t) => act(kind, kind, short(t))));
			else out.push(act(kind, kind));
		}
		for (const m of this.code.matchAll(this.lang.exec)) {
			const args = this.args(m.index + m[0].length - 1);
			const cmd = this.commandOf(args);
			if (cmd) out.push(...nestedScriptCommand(cmd));
		}
		for (const m of this.code.matchAll(this.lang.http)) {
			const args = this.args(m.index + m[0].length - 1);
			const url = this.literal(args[0] ?? "") ?? this.allLiterals().find(isUrl);
			out.push(act("net", "fetch", url ? urlShort(url) : undefined));
		}
		out.push(...extra);
		if (!this.wroteSomething && read.length) out.push(...read.map((r) => act("read", "read", short(r))));
		const glob = /\b(?:glob\.i?glob|\.r?glob|globSync|fg\.sync|fastGlob)\(\s*[rf]?["'`]([^"'`]+)["'`]/.exec(this.code);
		if (glob) out.push(act("list", "find", quote(glob[1])));
		if (out.length === 0) {
			const cands = this.candidates();
			out.push(act("script", runner, cands.length ? cands.slice(0, 2).map(short).join(", ") : firstStatement(this.code, this.lang.comment)));
		}
		return out;
	}

	/** Comma-separated top-level arguments of the call whose `(` is at `open`. */
	args(open: number): string[] {
		const close = closeBracket(this.code, open);
		return splitTopLevel(this.code.slice(open + 1, close));
	}

	/** Value of a lone string literal expression, else undefined. */
	literal(expr: string): string | undefined {
		const lits = literals(expr.trim());
		return lits.length === 1 && lits[0].start <= 2 ? lits[0].value : undefined;
	}

	/** Paths an expression names: literals, known variables, joined path pieces. */
	paths(expr: string): string[] {
		const e = expr.trim();
		if (/^[A-Za-z_$][\w$]*$/.test(e)) return this.vars.get(e) ?? [];
		const pieces: string[] = [];
		const isJoin = /\bjoin(?:path)?\(|\bresolve\(|[\w)"'\]]\s*\/\s*[\w("'f]/.test(stripStrings(e));
		for (const m of e.matchAll(/([rRbBuUfF]{0,2})("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|(?<![\w.$])([A-Za-z_$][\w$]*)/g)) {
			if (m[2]) pieces.push(m[2].replace(/^("""|'''|["'`])|("""|'''|["'`])$/g, ""));
			else if (m[3] && this.vars.has(m[3])) pieces.push(this.vars.get(m[3])![0]);
		}
		if (isJoin && pieces.length > 1) return [pieces.join("/").replace(/\/{2,}/g, "/")];
		return pieces.filter((p) => looksLikePath(p) || (pieces.length === 1 && isPathish(p)));
	}

	/** Assignments and loop variables, in source order so later ones can use earlier ones. */
	private collectVars(): void {
		const found = [...this.code.matchAll(this.lang.assign), ...this.code.matchAll(this.lang.loop)].sort((a, b) => a.index - b.index);
		for (const m of found) {
			const start = m.index + m[0].length;
			const value = this.code.slice(start, exprEnd(this.code, start)).replace(/:\s*$/, "");
			this.raw.set(m[1], value);
			const paths = this.paths(value);
			if (paths.length) this.vars.set(m[1], paths);
		}
	}

	private commandOf(args: string[]): string | undefined {
		let first = (args[0] ?? "").trim().replace(/^args\s*=\s*/, "");
		if (/^[A-Za-z_$][\w$]*$/.test(first)) first = this.raw.get(first)?.trim() ?? "";
		if (first.startsWith("[")) {
			const parts = literals(first).map((l) => (/[\s'"]/.test(l.value) ? `'${l.value.replace(/'/g, "'\\''")}'` : l.value));
			return parts.join(" ") || undefined;
		}
		const cmd = this.literal(first);
		if (cmd === undefined) return undefined;
		const rest = args[1]?.trim() ?? "";
		if (rest.startsWith("[")) return [cmd, ...literals(rest).map((l) => l.value)].join(" ");
		return cmd;
	}

	private candidates(): string[] {
		return uniq(literals(this.code).filter((l) => !l.triple).map((l) => l.value).filter(looksLikePath));
	}

	private allLiterals(): string[] {
		return literals(this.code).map((l) => l.value);
	}
}

/** Commands spawned from a script; depth is bounded by the callers' State elsewhere. */
function nestedScriptCommand(cmd: string): Action[] {
	try {
		return shellActions(cmd, { depth: MAX_DEPTH - 1, script: false });
	} catch {
		return [];
	}
}

// --- script scanning helpers -------------------------------------------------

interface Lit {
	value: string;
	start: number;
	triple: boolean;
}

/** String literals (Python and JS flavours), in order. */
function literals(code: string): Lit[] {
	const out: Lit[] = [];
	for (let i = 0; i < code.length; i++) {
		const c = code[i];
		if (c !== '"' && c !== "'" && c !== "`") continue;
		const end = skipString(code, i);
		const triple = code.startsWith(c.repeat(3), i);
		const q = triple ? 3 : 1;
		out.push({ value: code.slice(i + q, Math.max(i + q, end + 1 - q)), start: i, triple });
		i = end;
	}
	return out;
}

/** Index of the closing quote of the string starting at `i`. */
function skipString(code: string, i: number): number {
	const q = code[i];
	if (q !== "`" && code.startsWith(q.repeat(3), i)) {
		const e = code.indexOf(q.repeat(3), i + 3);
		return e === -1 ? code.length - 1 : e + 2;
	}
	for (let j = i + 1; j < code.length; j++) {
		if (code[j] === "\\") j++;
		else if (code[j] === q || (code[j] === "\n" && q !== "`")) return j;
	}
	return code.length - 1;
}

function stripComments(code: string, comment: "#" | "//"): string {
	let out = "";
	for (let i = 0; i < code.length; i++) {
		const c = code[i];
		if (c === '"' || c === "'" || c === "`") {
			const end = skipString(code, i);
			out += code.slice(i, end + 1);
			i = end;
		} else if (comment === "#" ? c === "#" : c === "/" && code[i + 1] === "/") {
			while (i < code.length && code[i] !== "\n") i++;
			out += "\n";
		} else if (comment === "//" && c === "/" && code[i + 1] === "*") {
			const e = code.indexOf("*/", i + 2);
			i = e === -1 ? code.length : e + 1;
		} else out += c;
	}
	return out;
}

function stripStrings(code: string): string {
	let out = "";
	for (let i = 0; i < code.length; i++) {
		const c = code[i];
		if (c === '"' || c === "'" || c === "`") {
			i = skipString(code, i);
			out += '""';
		} else out += c;
	}
	return out;
}

export function closeBracket(code: string, open: number): number {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		const c = code[i];
		if (c === '"' || c === "'" || c === "`") i = skipString(code, i);
		else if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return code.length;
}

function callSpans(code: string, re: RegExp): [number, number][] {
	const spans: [number, number][] = [];
	for (const m of code.matchAll(re)) {
		const open = m.index + m[0].length - 1;
		spans.push([open + 1, closeBracket(code, open)]);
	}
	return spans;
}

function blank(code: string, spans: [number, number][]): string {
	if (spans.length === 0) return code;
	const chars = code.split("");
	for (const [a, b] of spans) for (let i = a; i < b && i < chars.length; i++) if (chars[i] !== "\n") chars[i] = " ";
	return chars.join("");
}

export function splitTopLevel(s: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let last = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c === '"' || c === "'" || c === "`") i = skipString(s, i);
		else if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) depth--;
		else if (c === "," && depth === 0) {
			out.push(s.slice(last, i));
			last = i + 1;
		}
	}
	if (s.slice(last).trim()) out.push(s.slice(last));
	return out;
}

/** End of the expression starting at `start`: the end of line (or `;`) outside brackets. */
function exprEnd(code: string, start: number): number {
	let depth = 0;
	for (let i = start; i < code.length; i++) {
		const c = code[i];
		if (c === '"' || c === "'" || c === "`") i = skipString(code, i);
		else if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) {
			if (depth === 0) return i;
			depth--;
		} else if ((c === "\n" || c === ";") && depth === 0) return i;
	}
	return code.length;
}

/** `Path("a").write_text` → `Path("a")`; `out.write_text` → `out`; `files["x"]` → `files["x"]`. */
function receiverBefore(code: string, dot: number): string {
	let j = dot - 1;
	if (code[j] === ")") {
		let depth = 0;
		for (; j >= 0; j--) {
			if (code[j] === ")") depth++;
			else if (code[j] === "(" && --depth === 0) break;
		}
		let k = j - 1;
		while (k >= 0 && /[\w.]/.test(code[k])) k--;
		return code.slice(k + 1, dot);
	}
	let k = j;
	while (k >= 0 && /[\w.$]/.test(code[k])) k--;
	return code.slice(k + 1, dot);
}

export function firstStatement(code: string, comment: "#" | "//"): string {
	for (const raw of code.split(/\n|;\s*/)) {
		const line = raw.trim();
		if (!line || line.startsWith(comment) || line.startsWith("#!")) continue;
		if (/^(import\b|from\s+\S+\s+import\b|const\s+\w+\s*=\s*require\(|["']use strict["']|sys\.path|@)/.test(line)) continue;
		if (/^(const|let|var)\s*\{[^}]*\}\s*=\s*(require|await import)\(/.test(line)) continue;
		return trunc(line, 40);
	}
	return "";
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

interface Parsed {
	pos: string[];
	all: [string, string | true][];
	opts: Map<string, string | true>;
}

/** Split options from positionals; `valued` options consume the next word (or `-n5`, `--x=5`). */
function parseArgs(args: string[], valued: readonly string[] = []): Parsed {
	const takes = new Set(valued);
	const pos: string[] = [];
	const all: [string, string | true][] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") {
			pos.push(...args.slice(i + 1));
			break;
		}
		if (a.length > 1 && a.startsWith("-")) {
			const eq = a.indexOf("=");
			if (a.startsWith("--") && eq > 0) all.push([a.slice(0, eq), a.slice(eq + 1)]);
			else if (takes.has(a)) all.push([a, args[++i] ?? ""]);
			else if (!a.startsWith("--") && a.length > 2 && takes.has(a.slice(0, 2))) all.push([a.slice(0, 2), a.slice(2)]);
			else all.push([a, true]);
			continue;
		}
		pos.push(a);
	}
	return { pos, all, opts: new Map(all) };
}

/** Drop leading options (and the values of `valued` ones, and words matching `alsoSkip`). */
function skipOptions(args: string[], valued: readonly string[], alsoSkip?: (a: string) => boolean): string[] {
	let i = 0;
	while (i < args.length) {
		const a = args[i];
		if (a === "--") return args.slice(i + 1);
		if (alsoSkip?.(a)) i++;
		else if (a.length > 1 && a.startsWith("-")) i += valued.includes(a) ? 2 : 1;
		else break;
	}
	return args.slice(i);
}

/** Remove `--opt a b` pairs (jq --arg name value). */
function skipPairs(args: string[], pairs: string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (pairs.includes(args[i])) i += 2;
		else out.push(args[i]);
	}
	return out;
}

const DEV_NULL = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);

/** The file stdout goes to (`> f`, `>> f`, `&> f`), ignoring fd dups, stderr and /dev/null. */
function outFile(redirs: Redir[]): string | undefined {
	for (const r of redirs) {
		if (![">", ">>", ">|", "&>", "&>>"].includes(r.op) || r.fd === "2") continue;
		if (!r.target || DEV_NULL.has(r.target) || /^\d+$|^-$/.test(r.target)) continue;
		return r.target;
	}
	return undefined;
}

function heredoc(redirs: Redir[]): string | undefined {
	return redirs.find((r) => r.body !== undefined)?.body;
}

/** `/usr/bin/python3.12` → `python`; `./node_modules/.bin/jest` → `jest`. */
function cmdName(word: string): string {
	const base = word.slice(word.lastIndexOf("/") + 1);
	if (/^(python|pypy)(\d+(\.\d+)?)?$|^py$/.test(base)) return "python";
	if (base === "nodejs") return "node";
	return base;
}

function stripVersion(pkg: string): string {
	const at = pkg.lastIndexOf("@");
	const name = at > 0 ? pkg.slice(0, at) : pkg;
	return name.startsWith("@") ? name : cmdName(name);
}

const EXT_RE =
	/\.(?:[cm]?[jt]sx?|json[cl5]?|mdx?|py[iw]?|txt|ya?ml|toml|vue|svelte|astro|s?css|sass|less|html?|sh|bash|zsh|fish|sql|graphql|gql|csv|tsv|log|xml|env|ini|cfg|conf|lock|snap|rs|go|java|kts?|rb|php|swift|c|h|cc|cpp|hpp|mm?|proto|ipynb|svg|png|jpe?g|gif|webp|pdf|patch|diff|tf|hcl|gradle|properties|plist|ejs|hbs|njk|liquid|j2|lua|exs?|scala|dart|zig|cs|ps1|bat|parquet|db|sqlite3?|tar|gz|tgz|zip|out|jsonl)$/i;

/** A word that names a file: has a slash or a known extension, no spaces or URL scheme. */
export function looksLikePath(w: string): boolean {
	if (!w || w.length > 300 || w.startsWith("-") || /[\s"'`$<>|;*?(){}\[\]]/.test(w) || isUrl(w)) return false;
	return EXT_RE.test(w) || (w.includes("/") && /^[~./\w@+-]/.test(w) && !/^\/+$/.test(w));
}

/** Looser, for a single literal handed to open()/Path(): any short word without spaces. */
function isPathish(w: string): boolean {
	return !!w && w.length <= 200 && !/[\s<>|;"'`]/.test(w) && !isUrl(w);
}

const GENERIC_BASENAME =
	/^(?:index|__init__|__main__|readme|package|types?|utils?|constants|page|layout|main|mod|config|settings|skill|agents|claude|tests?|conftest|setup|routes?|styles?|schema|models?|views?|api|app|cli|helpers?|hooks?|store|state|data|query|queries|mutations?|context)\.[\w.]+$/i;

/** `client/src/app/billing/page.tsx` → `billing/page.tsx`; `src/a/b.ts` → `b.ts`. */
export function short(p: string): string {
	if (!p) return p;
	if (isUrl(p)) return urlShort(p);
	const trimmed = p.replace(/\/+$/, "");
	if (!trimmed || trimmed === "." || trimmed === "~" || trimmed === "..") return p;
	const parts = trimmed.split("/");
	const base = parts.at(-1)!;
	const parent = parts.at(-2);
	if (parent && parent !== "." && parent !== ".." && !parent.includes("$") && GENERIC_BASENAME.test(base)) return trunc(`${parent}/${base}`, 48);
	return trunc(base, 48);
}

/** Directories keep a trailing slash so they read differently from files. */
export function shortDir(p: string): string {
	const s = short(p);
	return s === "." || s === "~" || s === ".." || s.endsWith("/") || s.includes("*") || EXT_RE.test(s) ? s : `${s}/`;
}

const isUrl = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);

/** `https://www.example.com/api/v1/items?x=1` → `example.com/api/v1/items`. */
export function urlShort(url: string): string {
	const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#\s]+)([^?#\s]*)/i.exec(url);
	if (!m) return trunc(url, 40);
	const host = m[1].replace(/^www\./, "").replace(/^[^@]*@/, "");
	const path = m[2] === "/" ? "" : m[2];
	return trunc(host + path, 48);
}

export function quote(s: string, max = 32): string {
	const q = s.includes('"') && !s.includes("'") ? "'" : '"';
	return `${q}${trunc(s, max)}${q}`;
}

export function trunc(s: string, max: number): string {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function uniq<T>(xs: T[]): T[] {
	return [...new Set(xs)];
}

/** Actions before the raw-or-summary decision, without swallowing errors (corpus script, tests). */
export function bashActions(command: string): Action[] {
	return shellActions(command, { depth: 0, script: false });
}
