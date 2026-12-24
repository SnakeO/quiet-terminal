# Quiet Terminal

A [omp](https://github.com/can1357/oh-my-pi) extension that turns the noisy tool
activity in the fullscreen transcript into compact, click-to-expand cards.

Each card can show why the agent ran a tool and what it returned:

```text
▸ Command  Running tests          ▸ all 6 commands
    Why    Check for regressions
    Result 22 pass 0 fail
▸ Eval     Counting matches
    Why    Check the number of hits
    Result 42
▸ Plan     Updating progress
    Result 1 done · 2 open
```

- **Click the arrow or the blue action word** to expand that one call inline and
  read its full result. Click again to fold it.
- **Click `▸ all N …`** to expand or collapse the whole category at once, without
  reordering anything — rows stay in chronological order.
- **Failures stay visible.** Errors, timeouts, interruptions and skipped calls
  never hide behind a fold.
- **Global controls still work.** `Ctrl+O` and `/quiet-details` expand
  everything (including scrollback); collapsing restores your per-row choices.
  `Ctrl+T` is untouched.

## How it works

This extension registers a transcript presenter that emits one
labeled row per tool call, then decorates the host's own `omp.tool` painter and
role widget (from `@oh-my-pi/pi-tui/term/paint` and `term/widgets`, the live
host modules — never a private copy) to paint a disclosure arrow with an exact
one-cell mouse hit. Presses are validated against the live call state at input
time, so stale hits after a re-render or a session branch can never toggle the
wrong thing. Everything unrelated delegates to the native painter unchanged:
selection drags, wheel scrolling, overlays and modified clicks behave as before.

**Why** comes from the tool's intent or eval title. **Result** uses a short
agent summary when available. Otherwise, completed commands and evaluations
preview up to 96 characters of their displayed output, not the elapsed time.
Plans show task counts. Expand the card for the full output.

**Privacy:** Output previews may contain sensitive information. The extension
hides some common credential patterns, but the filter is not exhaustive.
Check your transcript before sharing screenshots.

## Requirements

- omp with the transcript presenter API (tested on 19.7.1)
- `tui.screen: fullscreen` and `tui.fullscreenMouse: true` — the extension
  detects these at runtime and stays out of the way otherwise (no misleading
  arrows; keyboard behavior unchanged)
- `extensionRenderers.transcriptPresenters` enabled (default)

## Install

omp loads every folder under `~/.omp/agent/extensions/` as an extension:

```sh
git clone https://github.com/SnakeO/quiet-terminal ~/.omp/agent/extensions/quiet-terminal
```

Restart omp (a full restart — `/reload` does not re-register extension hooks).

## Tests

The behavior is covered by [Bun](https://bun.sh) unit tests against a fake
extension host:

```sh
cd ~/.omp/agent/extensions/quiet-terminal
bun test index.test.ts
```

They cover: chronological rows and labels, projected-only descriptions, error
and skip visibility, streaming membership, per-row and category toggling, stale
hits, disabled modes, global-detail precedence, and session lifecycle.

## Files

| File | Purpose |
| --- | --- |
| `index.ts` | Presenter: one compact row per call, state, commands |
| `terminal.ts` | Host painter/widget decoration, mouse hits, streaming workaround |
| `index.test.ts` | Bun tests |

## License

MIT
