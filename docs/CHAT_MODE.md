# Chat mode — one conversation, many turns

`forge-agent --chat` keeps the browser and the chat thread open and answers
prompts one after another in the same conversation. It is what an orchestrator
uses when a role speaks several times: the thread remembers the earlier turns,
so each message carries only what is new.

```bash
printf '%s\n' '{"id":"t1","prompt":"You are the ARCHITECT. The problem: ..."}' \
              '{"id":"t2","prompt":"Since your last turn: [CRITIC]: ..."}' \
  | forge-agent --chat --model deepseek --session ARCHITECT
```

## Contract

| Aspect | Rule |
|---|---|
| stdin | one JSON object per line: `{"id": "...", "prompt": "..."}` |
| stdout | one JSON object per line: `{"id": "...", "reply": "..."}` or `{"id": "...", "error": "..."}` |
| Diagnostics | stderr only |
| Conversation | one thread, kept across messages — `newChat()` is called once at start, never between turns |
| Exit | `0` when stdin closes (or a line carries `{"exit": true}`) · `1` the browser could not start |
| `--model <adapter>` | deepseek, gemini, qwen, chatgpt, sarvam, local, … |
| `--session <name>` | the browser profile (login persists), validated: letters, digits, `. _ -` |
| `--headless` | no window; default is a visible window |
| `--timeout <seconds>` | per reply |
| Side effects | nothing in the working directory; no history entry, no memory |

## What it is not

- It is not the agent loop: no planner, no tools, no `TASK_COMPLETE`.
- It is not a way for a human to talk to the model directly — a message typed
  into the browser window would be read as the next reply. Use the
  orchestrator's pause for that.

## Implementation

- `src/chat.js` — `runChatCli({ args, agent, input })`: init once, read JSON
  lines, `transport.send` + `transport.awaitReply` per line, JSON line out.
- `src/index.js` — `--chat` flag; the branch runs right after the flags are
  applied, before the banner and the interactive fallback.
- `tests/chat-mode.test.js` — 12 tests.
