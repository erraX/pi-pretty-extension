# pi-pretty-extension

Tool cards for [pi](https://pi.dev): one hairline-bounded
card per model request, one self-sufficient row per call.

```
────────────────────────────────────────────────────────────────────── #2 ▸
 ▎ EDIT package.json +2 -2 (0.7s)
 ▎ WRITE README.md +58 (0.7s)
 ▎ BASH npm test | grep -E '^ℹ (tests|pass|fail)' (1.8s)
────────────────────────────────────────────────────────────────────────────
```

- **Card**: the calls of one model request share one card. The top hairline
  carries the request number right-aligned (`#2`), plus a dim `▸` when
  collapsed detail waits. A failed card's hairlines turn red.
- **Row**: a lead glyph — the tool's Nerd Font icon in accent, a braille
  spinner while the call runs, `✗` when it failed — then the name (`dim`),
  the command head or target (`toolTitle`), the arguments (`toolOutput`),
  diff counts (`+2 -2`), and the duration, ticking while the call runs. A
  quarter-block status stripe leads every row; a failed row also fills with
  a faint error tint.
- **Expanded** (`Ctrl+O` or a click): the detail hangs directly under the
  call's own row — a short rule, the `14:32:05 → 14:32:47` time, then the
  full command, the diff preview, or the output, syntax-highlighted.
- **Summaries** say what a call does: bash drops env assignments, `2>&1`, a
  `cd` into the cwd and heredoc bodies, caps chains at three segments and
  relativizes paths to the cwd (`~` for home); codemode shows its first
  meaningful line; edit/write carry diff stats; MCP calls name their server.

Grouping is derived from the session's active branch — every assistant
message with tool calls opens a card numbered within its turn — so live
turns and replayed history render identically. A result whose call was
cancelled settles as failed instead of spinning forever. Render-only: it
wraps every tool through `pi.registerToolRenderer`, so execution, prompt
guidelines and other extensions' tool overrides are untouched.

## Files

| File | Responsibility |
| --- | --- |
| `index.ts` | Renderer wiring, group caching, live durations, the 80 ms tick |
| `card.ts` | The card chrome: hairlines, stripe, rows, durations, detail blocks |
| `groups.ts` | Request grouping from the session branch, member status and spans |
| `views.ts` | Per-tool summaries, parts, icons, diff stats, detail blocks |
| `shell.ts` | The bash distillation (plumbing off, effect kept) |
| `width.ts` | ANSI-aware width, truncation and wrapping |
| `time.ts` | Wall-clock and duration labels |

## Install

```bash
pi install git:github.com/erraX/pi-pretty-extension
```

## Development

```bash
npm test   # node --test (Node ≥ 22.18 for native TypeScript)
```

## License

MIT
