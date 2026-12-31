// src/ask.js — one-shot chat mode (`--ask`).
//
// One prompt in, one reply out. No planner, no tools, no files, no history.
// The contract is docs/ASK_MODE.md: stdout carries the reply and nothing else,
// every diagnostic goes to stderr, and the exit code says whether it worked.
'use strict';

const config = require('./config');

/**
 * Send one prompt to the configured model and return the reply.
 *
 * Uses the same transport the agent loop uses — the browser transport for a
 * web chat UI, the endpoint transport for a local/HTTP model — but skips the
 * loop entirely: no system prompt, no tool contract, no retries.
 *
 * @param {object} opts
 * @param {string} opts.prompt          the text to send
 * @param {object} [opts.agent]         a constructed agent (tests inject a stub)
 * @returns {Promise<{reply: string, model: string, ms: number}>}
 */
async function askOnce({ prompt, agent = null } = {}) {
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw new Error('No prompt given.');
  }

  const ForgeAgent = require('./agent');
  const runner = agent || new ForgeAgent({});

  await runner.init();

  try {
    const started = Date.now();
    await runner.transport.send(prompt);
    const reply = await runner.transport.awaitReply();
    const ms = Date.now() - started;

    if (typeof reply !== 'string' || reply.trim() === '') {
      throw new Error('The model returned an empty reply.');
    }

    return { reply: reply.trim(), model: config.MODEL || null, ms };
  } finally {
    await runner.shutdown();
  }
}

/** Read the whole of stdin as UTF-8. Resolves '' when nothing is piped. */
function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

/**
 * The CLI entry for `--ask`.
 *
 * Everything the rest of the program writes to stdout is sent to stderr for
 * the duration of the run, so stdout ends up holding the reply and nothing
 * else. Returns the exit code: 0 ok, 1 failed, 2 no prompt.
 *
 * @param {object} opts
 * @param {object} opts.args          parsed CLI args (task, json)
 * @param {Function} [opts.ask]       askOnce (tests inject a stub)
 * @param {Function} [opts.stdin]     readStdin (tests inject a stub)
 * @returns {Promise<number>}
 */
async function runAskCli({ args = {}, ask = askOnce, stdin = readStdin } = {}) {
  const originalWrite = process.stdout.write;
  const writeOut = (text) => originalWrite.call(process.stdout, text);
  const toStderr = (chunk, encoding, cb) => {
    if (typeof encoding === 'function') return process.stderr.write(chunk, encoding);
    return process.stderr.write(chunk, encoding, cb);
  };

  // Only the reply is allowed on stdout. Logger and TUI both write to
  // process.stdout.write, so redirecting it here covers every one of them.
  process.stdout.write = toStderr;
  const restore = () => { process.stdout.write = originalWrite; };

  try {
    let prompt = args.task;
    if (!prompt) prompt = await stdin();
    if (!prompt || String(prompt).trim() === '') {
      restore();
      process.stderr.write('ask failed: no prompt. Pass one as an argument or on stdin.\n');
      return 2;
    }

    const result = await ask({ prompt: String(prompt) });
    restore();

    if (args.json) {
      writeOut(JSON.stringify({ reply: result.reply, model: result.model, ms: result.ms }) + '\n');
    } else {
      writeOut(result.reply + '\n');
    }
    return 0;
  } catch (err) {
    restore();
    process.stderr.write(`ask failed: ${(err && err.message) || err}\n`);
    return 1;
  }
}

module.exports = { askOnce, readStdin, runAskCli };
