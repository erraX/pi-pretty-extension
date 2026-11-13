# pi-pretty-extension

Compact, Claude Code-style rows for [pi](https://pi.dev)'s built-in tool calls.
Collapsed, every call is one header line plus at most one output line:

```
● Bash(uv run pytest -q tests/) · 48 lines · 11.5s
  ⎿  ===== 333 passed in 6.80s =====
● Bash(edit api-path.ts; write state.tsx; nx test web) · in apps/…/billing · 8.2s
● Read(src/app/settings.py:10-49) · 40 lines
● Update(src/app/history.py) · +12 −3
● Codemode(read SKILL.md; browser open localhost:4000, snapshot ×2) · 1 failed · 3.1s
  ⎿  ✗ browser click: No element with uid 3_14
```

- **Summary on the header**: line counts, matches, diff stats, duration.
- **Bash**: one-line commands are shown as is. Chains, multi-line commands and
  inline scripts (`python3 - <<EOF`, `node -e`) show what they *do* instead:
  files read / edited / written, searches, test and tool runs, git subcommands.
  A rule-based shell lexer does this (`bash-summary.ts`), with no LLM involved.
  A leading `cd <dir> &&` moves to the header as `· in <dir>`.
- **Codemode**: hides the script and lists what its nested tool calls did, in
  the same words (`codemode-summary.ts`), plus the first output line or the
  first failed call.
- **ctrl+o** (`app.tools.expand`) or a click shows the full command, output and diff.

Render-only: it uses `pi.registerToolRenderer`, so tool execution, prompt
guidelines and other extensions' tool overrides are untouched. Covered tools:
`bash`, `codemode`, `read`, `write`, `edit`, `grep`, `find`, `ls`.

## Install

```bash
pi install git:github.com/erraX/pi-pretty-extension
```

## Development

```bash
npm test                                # node --test (Node ≥ 22.18 for native TypeScript)
npm run corpus                          # replay your own pi sessions' bash calls through the summaries
npm run corpus -- --tool codemode       # same for codemode
```

The corpus script reads `~/.pi/agent/sessions` locally and prints coverage
statistics and samples to the terminal; it never writes or sends anything.

## License

MIT
