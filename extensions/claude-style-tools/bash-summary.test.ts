import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatSummary, summarizeBash } from "./bash-summary.ts";

/** Formatted summary, or "(raw)" when the command is shown as is. */
const sum = (cmd: string) => {
	const s = summarizeBash(cmd);
	return s ? formatSummary(s.groups) : "(raw)";
};

const lines = (...l: string[]) => l.join("\n");

describe("raw or summary", () => {
	it("keeps a single command raw", () => {
		assert.equal(sum("pnpm nx test web -- client/src/app/modules/billing client/src/app/shared"), "(raw)");
		assert.equal(sum("rg -n 'foo' src | head -60"), "(raw)");
	});
	it("keeps short single-line chains raw", () => {
		assert.equal(sum("git status && git diff --stat"), "(raw)");
	});
	it("keeps pure shell noise raw", () => {
		assert.equal(sum("sleep 30"), "(raw)");
		assert.equal(sum(lines("set -e", "echo done")), "(raw)");
	});
	it("summarizes long single-line chains", () => {
		assert.equal(
			sum("sed -n '10,80p' src/app/api.ts; echo ---; rg -n \"fetchEvents|useEvents\" src/app | head -20; sed -n '120,160p' src/app/api.ts"),
			'read app/api.ts:10-80,120-160; search "fetchEvents|useEvents"',
		);
	});
	it("summarizes any multi-line command with an action", () => {
		assert.equal(sum(lines("set -euo pipefail", "pnpm test")), "pnpm test");
	});
});

describe("heredocs and inline scripts", () => {
	it("python edit script → edit <file>", () => {
		const cmd = lines(
			"python3 - <<'EOF'",
			"from pathlib import Path",
			'p = Path("docs/step1-known-issues.md")',
			"s = p.read_text()",
			's = s.replace("import a from \'./a/b.ts\'", "import c from \'./c/d.ts\'")',
			"p.write_text(s)",
			"EOF",
		);
		assert.equal(sum(cmd), "edit step1-known-issues.md");
	});
	it("python open(p, 'w') with variables and joins", () => {
		const cmd = lines(
			"python3 - <<'PY'",
			"import json, os",
			"ROOT = 'apps/web/client'",
			"for name in ['a.json', 'b.json']:",
			"    path = os.path.join(ROOT, 'fixtures', name)",
			"    data = json.load(open(path))",
			"out = ROOT + '/report.md'",
			"with open('apps/web/report.md', 'w') as f:",
			"    f.write('x')",
			"PY",
		);
		assert.equal(sum(cmd), "read a.json; write report.md");
	});
	it("python that only reads, and python with subprocess", () => {
		assert.equal(sum("python3 -c \"import json; print(json.load(open('package.json'))['version'])\""), "read package.json");
		const cmd = lines("python3 - <<'EOF'", "import subprocess", "subprocess.run(['pnpm', 'nx', 'test', 'web'])", "EOF");
		assert.equal(sum(cmd), "nx test web");
	});
	it("python with nothing recognisable shows its first statement", () => {
		assert.equal(sum(lines("python3 - <<'EOF'", "import math", "print(math.sqrt(2))", "EOF")), "python print(math.sqrt(2))");
	});
	it("node -e writes and spawns", () => {
		const cmd = lines(
			"node -e '",
			'const fs = require("fs");',
			'const file = "src/config.json";',
			'fs.writeFileSync(file, JSON.stringify({ a: 1 }));',
			'require("child_process").execSync("pnpm prettier --write src/config.json");',
			"'",
		);
		assert.equal(sum(cmd), "write src/config.json; prettier src/config.json");
	});
	it("cat > file <<EOF, sed -i, then a test run", () => {
		const cmd = lines(
			"sed -i '' 's/^export const API_PATH =/const API_PATH =/' src/api/api-path.ts && cat > feature-unavailable-state.tsx <<'EOF'",
			"export const X = () => null;",
			"EOF",
			"pnpm vitest run feature-unavailable-state.test.tsx 2>&1 | tail -20",
		);
		assert.equal(sum(cmd), "edit api-path.ts; write feature-unavailable-state.tsx; vitest feature-unavailable-state.test.tsx");
	});
	it("heredoc bodies are not commands", () => {
		const cmd = lines("cat > notes.md <<'EOF'", "rm -rf / && git push --force", "EOF");
		assert.equal(sum(cmd), "write notes.md");
	});
	it("git commit message from a heredoc substitution", () => {
		const cmd = lines('git add -A && git commit -m "$(cat <<\'EOF\'', "feat(tools): compact bash rows", "", "Body.", "EOF", ')"');
		assert.equal(sum(cmd), 'git add, commit "feat(tools): compact bash rows"');
	});
});

describe("shell structure", () => {
	it("expands for-loop variables", () => {
		const cmd = lines("for f in src/a.ts src/b.ts; do", '  echo "== $f"', '  sed -n 1,20p "$f"', "done");
		assert.equal(sum(cmd), "read a.ts:1-20, b.ts:1-20");
	});
	it("expands simple variables and drops unknown ones", () => {
		assert.equal(sum(lines("F=src/components/UserEditor.vue", "sed -n '100,140p' $F")), "read UserEditor.vue:100-140");
		assert.equal(sum(lines('f=$(rg -l "export interface Foo" src)', 'sed -n 1,60p "$f"')), 'search "export interface Foo"; read');
	});
	it("looks inside command substitutions of assignments", () => {
		assert.equal(sum(lines("for i in 1 2 3; do", '  out=$(glab api "projects/1/pipelines?ref=main")', "done")), "glab api projects/1/pipelines");
	});
	it("drops pipeline filters but keeps writers", () => {
		assert.equal(sum(lines("git log --oneline | head -5", "rg -l oldName src | xargs sed -i '' 's/oldName/newName/g'")), 'git log; search "oldName"; edit …');
	});
	it("skips function definitions and case patterns", () => {
		const cmd = lines("try() { pnpm vitest run a.spec.ts; }", "try one", "case $x in", "  a*) echo a;;", "  *) git status;;", "esac");
		assert.equal(sum(cmd), "vitest a.spec.ts; git status");
	});
	it("path-invoked programs are not builtins", () => {
		assert.equal(sum(lines("scripts/eval --case nope", "./test --all")), "eval; test");
	});
	it("unwraps env, timeout, nohup and bash -c", () => {
		assert.equal(sum(lines("FOO=1 timeout 60 nohup pnpm nx test web", "bash -lc 'uv run pytest -q tests/test_api.py'")), "nx test web; pytest test_api.py");
	});
});

describe("formatting", () => {
	it("groups by verb and caps objects", () => {
		assert.equal(sum(lines("cat a.ts b.ts c.ts d.ts e.ts", "git status", "git diff")), "read a.ts, b.ts, c.ts +2; git status, diff");
	});
	it("merges search patterns on one file", () => {
		assert.equal(sum(lines('grep -n "foo" src/x.ts', 'grep -n "bar" src/x.ts')), 'search "foo", "bar" in x.ts');
	});
	it("keeps parent dir for generic file names", () => {
		assert.equal(sum(lines("sed -n 1,40p apps/web/client/src/app/modules/billing/index.ts", "cat package.json")), "read billing/index.ts:1-40, package.json");
	});
	it("prefers groups that change things when there are too many", () => {
		const cmd = lines("ls src", "cat a.ts", "rg foo", "git status", "find . -name '*.md'", "sed -i '' 's/a/b/' x.ts");
		assert.equal(sum(cmd), 'read a.ts; search "foo"; git status; edit x.ts; +2 more');
	});
	it("styles verbs, objects and separators", () => {
		const s = summarizeBash(lines("cat a.ts b.ts", "git status"))!;
		const out = formatSummary(s.groups, { verb: (x) => `<${x}>`, object: (x) => `[${x}]`, dim: (x) => `{${x}}` });
		assert.equal(out, "<read> [a.ts]{, }[b.ts]{; }<git> [status]");
	});
});

describe("robustness", () => {
	it("never throws on half-typed or odd input", () => {
		for (const cmd of ["python3 - <<'EOF'\nprint(", "echo \"unterminated", "$(", "cat <<", "for", "case x in", "a | | b", "'", "((", "`"]) {
			assert.doesNotThrow(() => summarizeBash(cmd));
		}
	});
});
