# Ask mode — one prompt in, one reply out

`forge-agent --ask` is the single-turn chat mode. It sends one message to the
chat UI, waits for the reply, prints it, and exits. No planner, no tools, no
file writes, no history, no Loom.

It exists so another program — a script, a test, an orchestrator — can use a
web chat UI as a plain `prompt -> text` model.

```bash
forge-agent --ask "Explain what a B-tree is in one sentence"
echo "Summarise this log: ..." | forge-agent --ask --model gemini
forge-agent --ask --json "say hi"
```

## Contract

| Aspect | Rule |
|---|---|
| Prompt | `--ask "<prompt>"`, `--ask=<prompt>`, or stdin when no prompt argument is given. A prompt that starts with `-` is read as a flag — pipe it on stdin |
| Reply | **stdout only**: the reply text and a trailing newline |
| Diagnostics | **stderr only** — banner, progress, warnings, errors |
| Exit code | `0` success · `1` failure (reason on stderr) · `2` no prompt |
| `--json` | stdout is one line: `{"reply": "...", "model": "...", "ms": 1234}` |
| Chat state | a fresh chat per call (`newChat()`), never the previous thread |
| Side effects | nothing in the working directory; no history entry, no memory (forge-agent's own session and heartbeat files stay under `~/.forge-agent`) |
| Timeout | `--timeout <seconds>` per reply (default `RESPONSE_TIMEOUT`) |
| Model | `--model <adapter>` — deepseek, gemini, qwen, chatgpt, sarvam, local, … |
| Session | `--session <name>` — the browser profile (login persists), not the chat |
| Browser | `--headless` runs without a window |

With no prompt and a terminal stdin, `--ask` exits 2 rather than waiting for a
pipe that will never close.

## What it is not

- It is not the agent loop: no tool calls, no retries on prose, no
  `TASK_COMPLETE`. A reply that is plain prose is the expected outcome.
- It is not mantrana-specific. It carries no sentinels or flags named after any
  caller — any program can call it.

## Implementation

- `src/ask.js` — `askOnce({ prompt })` (init, send, awaitReply, shutdown) and
  `runAskCli({ args })` (prompt from argv or stdin, stdout kept clean, exit code).
- `src/index.js` — `--ask` flag; the branch runs right after the flags are
  applied, before the banner and the interactive fallback.

## Tests

- `tests/ask-mode.test.js` — prompt handling, stdout purity, JSON shape, exit
  codes, shutdown on failure.
- `tests/cli-docs-sync.test.js` — every parsed flag must appear in `--help`.
