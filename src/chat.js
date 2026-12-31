// src/chat.js — long-lived chat mode (`--chat`).
//
// One browser, one conversation, many turns. The caller writes one JSON object
// per line on stdin and reads one per line on stdout:
//
//   stdin   {"id": "t1", "prompt": "..."}
//   stdout  {"id": "t1", "reply": "..."}      or   {"id": "t1", "error": "..."}
//
// The thread is kept between messages — no newChat() — so each turn carries
// only what is new. Diagnostics go to stderr. Contract: docs/CHAT_MODE.md.
'use strict';

const readline = require('readline');

/**
 * Run the chat loop until stdin closes (or a line carries {"exit": true}).
 *
 * @param {object} opts
 * @param {object} [opts.args]   parsed CLI args
 * @param {object} [opts.agent]  a constructed agent (tests inject a stub)
 * @param {object} [opts.input]  the prompt stream (default process.stdin)
 * @returns {Promise<number>}    exit code: 0 ok, 1 the browser could not start
 */
async function runChatCli({ args = {}, agent = null, input = null } = {}) {
  const ForgeAgent = require('./agent');
  const runner = agent || new ForgeAgent({ permissions: false });
  // Nothing in the working directory: the agent loop's session-context file is
  // disabled for this run (shutdown() would write, then delete it).
  runner.sessionContext = null;

  const originalWrite = process.stdout.write;
  const writeLine = (obj) => originalWrite.call(process.stdout, JSON.stringify(obj) + '\n');
  const toStderr = (chunk, encoding, cb) => {
    if (typeof encoding === 'function') process.stderr.write(chunk, encoding);
    else process.stderr.write(chunk, encoding, cb);
    return true;
  };
  // stdout carries JSON lines and nothing else.
  process.stdout.write = toStderr;
  const restore = () => { process.stdout.write = originalWrite; };

  try {
    await runner.init();
  } catch (err) {
    // init() may have launched the browser before it failed: close it.
    try { await runner.shutdown(); } catch (_) { /* nothing to clean up */ }
    try { require('./session-registry').removeHeartbeat(); } catch (_) { /* best effort */ }
    restore();
    process.stderr.write(`chat failed: ${(err && err.message) || err}\n`);
    return 1;
  }

  const rl = readline.createInterface({ input: input || process.stdin, crlfDelay: Infinity });

  // stdin closing after the last prompt is normal usage (printf ... | forge-agent
  // --chat): the reply in flight is still awaited, then the loop ends. A reply
  // that never comes is bounded by --timeout.
  try {
    for await (const line of rl) {
      const trimmed = String(line).trim();
      if (!trimmed) continue;

      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (_) {
        writeLine({ id: null, error: 'invalid JSON line' });
        continue;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        writeLine({ id: null, error: 'a line must be a JSON object' });
        continue;
      }
      if (msg.exit) break;

      const id = msg.id !== undefined ? msg.id : null;
      if (typeof msg.prompt !== 'string' || msg.prompt.trim() === '') {
        writeLine({ id, error: 'missing prompt' });
        continue;
      }

      try {
        await runner.transport.send(msg.prompt);
        const reply = await runner.transport.awaitReply();
        if (typeof reply !== 'string') {
          writeLine({ id, error: 'non-string reply' });
          continue;
        }
        const text = reply.trim();
        if (!text) writeLine({ id, error: 'empty reply' });
        else writeLine({ id, reply: text });
      } catch (err) {
        writeLine({ id, error: (err && err.message) || String(err) });
      }
    }
  } catch (err) {
    // the prompt stream itself failed (destroyed socket, read error)
    writeLine({ id: null, error: `input stream failed: ${(err && err.message) || err}` });
    return 1;
  } finally {
    try { rl.close(); } catch (_) { /* already closed */ }
    try { await runner.shutdown(); } catch (_) { /* nothing to clean up */ }
    try { require('./session-registry').removeHeartbeat(); } catch (_) { /* best effort */ }
    restore();
  }

  return 0;
}

module.exports = { runChatCli };
