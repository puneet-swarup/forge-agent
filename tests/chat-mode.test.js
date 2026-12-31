// tests/chat-mode.test.js — the long-lived chat mode (--chat).
//
// Contract (docs/CHAT_MODE.md): JSON lines in on stdin, JSON lines out on
// stdout, one conversation kept across turns. Diagnostics go to stderr.
'use strict';

const { PassThrough } = require('stream');
const fs = require('fs');
const path = require('path');

const { runChatCli } = require('../src/chat');
const { parseArgs } = require('../src/index');

const parse = (...argv) => parseArgs(['node', 'forge-agent', ...argv]);

function stubAgent(reply, opts = {}) {
  const calls = [];
  const agent = {
    calls,
    sessionContext: { update() {}, destroy() {} },
    async init() { calls.push('init'); if (opts.initError) throw opts.initError; },
    async shutdown() { calls.push('shutdown'); },
    transport: {
      async send(text) { calls.push(['send', text]); },
      async awaitReply() {
        calls.push('awaitReply');
        if (opts.replyError) throw opts.replyError;
        return typeof reply === 'function' ? reply() : reply;
      },
    },
  };
  return agent;
}

function capture(stream) {
  const chunks = [];
  const spy = jest.spyOn(stream, 'write').mockImplementation((chunk, enc, cb) => {
    chunks.push(String(chunk));
    if (typeof enc === 'function') enc();
    else if (typeof cb === 'function') cb();
    return true;
  });
  return { get text() { return chunks.join(''); }, spy, restore: () => spy.mockRestore() };
}

async function run(agent, lines, opts = {}) {
  const input = new PassThrough();
  const out = capture(process.stdout);
  const err = capture(process.stderr);
  let code;
  try {
    const p = runChatCli({ agent, input });
    for (const line of lines) input.write(line + '\n');
    input.end();
    code = await p;
  } finally {
    out.restore();
    err.restore();
  }
  return { code, out: out.text, err: err.text };
}

describe('chat mode — JSON lines in, JSON lines out', () => {
  test('two prompts get two replies with their ids, on one thread', async () => {
    const agent = stubAgent('the answer');
    const { code, out } = await run(agent, [
      JSON.stringify({ id: 't1', prompt: 'first question' }),
      JSON.stringify({ id: 't2', prompt: 'second question' }),
    ]);
    const lines = out.trim().split('\n').map((l) => JSON.parse(l));
    expect(code).toBe(0);
    expect(lines).toEqual([
      { id: 't1', reply: 'the answer' },
      { id: 't2', reply: 'the answer' },
    ]);
    // the same agent served both: init once, two sends, no new chat between
    expect(agent.calls.filter((c) => c === 'init')).toHaveLength(1);
    expect(agent.calls.filter((c) => c === 'awaitReply')).toHaveLength(2);
    expect(agent.calls).toContainEqual(['send', 'first question']);
    expect(agent.calls).toContainEqual(['send', 'second question']);
  });

  test('an invalid JSON line answers with an error, and the loop continues', async () => {
    const agent = stubAgent('ok');
    const { out } = await run(agent, ['not json', JSON.stringify({ id: 't2', prompt: 'q' })]);
    const lines = out.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ id: null, error: 'invalid JSON line' });
    expect(lines[1]).toEqual({ id: 't2', reply: 'ok' });
  });

  test('a failing reply becomes an error line, not a crash', async () => {
    const agent = stubAgent('x', { replyError: new Error('reply timed out') });
    const { code, out } = await run(agent, [JSON.stringify({ id: 't1', prompt: 'q' })]);
    expect(code).toBe(0);
    expect(JSON.parse(out.trim())).toEqual({ id: 't1', error: 'reply timed out' });
  });

  test('a non-string reply is an error line, not [object Object]', async () => {
    const agent = stubAgent({ not: 'a string' });
    const { out } = await run(agent, [JSON.stringify({ id: 't1', prompt: 'q' })]);
    expect(JSON.parse(out.trim())).toEqual({ id: 't1', error: 'non-string reply' });
  });

  test('a prompt-stream error becomes an error line and exit 1', async () => {
    const agent = stubAgent('ok');
    const input = new PassThrough();
    const out = capture(process.stdout);
    const err = capture(process.stderr);
    let code;
    try {
      const p = runChatCli({ agent, input });
      input.write(JSON.stringify({ id: 't1', prompt: 'q' }) + '\n');
      input.destroy(new Error('socket hang up'));
      code = await p;
    } finally {
      out.restore();
      err.restore();
    }
    expect(code).toBe(1);
    const lines = out.text.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[lines.length - 1]).toMatchObject({ id: null });
    expect(lines[lines.length - 1].error).toMatch(/input stream failed/);
  });

  test('an empty reply is an error line', async () => {
    const agent = stubAgent('   ');
    const { out } = await run(agent, [JSON.stringify({ id: 't1', prompt: 'q' })]);
    expect(JSON.parse(out.trim())).toEqual({ id: 't1', error: 'empty reply' });
  });

  test('{"exit": true} ends the loop', async () => {
    const agent = stubAgent('ok');
    const { out } = await run(agent, [
      JSON.stringify({ id: 't1', prompt: 'q' }),
      JSON.stringify({ exit: true }),
      JSON.stringify({ id: 't2', prompt: 'never' }),
    ]);
    expect(out.trim().split('\n')).toHaveLength(1);
  });

  test('stdout carries JSON lines only — anything printed while running goes to stderr', async () => {
    const agent = stubAgent('the answer');
    const send = agent.transport.send;
    agent.transport.send = async (t) => { process.stdout.write('noisy progress\n'); return send(t); };
    const { out, err } = await run(agent, [JSON.stringify({ id: 't1', prompt: 'q' })]);
    expect(JSON.parse(out.trim())).toEqual({ id: 't1', reply: 'the answer' });
    expect(err).toContain('noisy progress');
  });

  test('a failed browser start exits 1 with the reason on stderr', async () => {
    const agent = stubAgent('x', { initError: new Error('browser launch failed') });
    const { code, out, err } = await run(agent, []);
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toContain('browser launch failed');
  });

  test('a failed start gives stdout back', async () => {
    const agent = stubAgent('x', { initError: new Error('browser launch failed') });
    const input = new PassThrough();
    const out = capture(process.stdout);
    const err = capture(process.stderr);
    try {
      await runChatCli({ agent, input });
      // the redirect must be gone: the previous write is back in place
      expect(process.stdout.write).toBe(out.spy);
    } finally {
      out.restore();
      err.restore();
    }
  });

  test('the session-context file is disabled and the agent is shut down', async () => {
    const agent = stubAgent('ok');
    await run(agent, []);
    expect(agent.sessionContext).toBe(null);
    expect(agent.calls).toContain('shutdown');
  });
});

describe('a line must be a JSON object with a prompt', () => {
  test('a non-object line answers with an error, and the loop continues', async () => {
    const agent = stubAgent('ok');
    const { out } = await run(agent, [
      '[1,2,3]',
      JSON.stringify({ id: 't2', prompt: 'q' }),
    ]);
    const lines = out.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ id: null, error: 'a line must be a JSON object' });
    expect(lines[1]).toEqual({ id: 't2', reply: 'ok' });
  });

  test('a message without a prompt is an error line, not an empty turn', async () => {
    const agent = stubAgent('ok');
    const { out } = await run(agent, [JSON.stringify({ id: 'np' })]);
    expect(JSON.parse(out.trim())).toEqual({ id: 'np', error: 'missing prompt' });
    expect(agent.calls).not.toContain('awaitReply');
  });

  test('a blank prompt is rejected the same way', async () => {
    const agent = stubAgent('ok');
    const { out } = await run(agent, [JSON.stringify({ id: 'b', prompt: '   ' })]);
    expect(JSON.parse(out.trim())).toEqual({ id: 'b', error: 'missing prompt' });
  });
});

describe('the --chat flag', () => {
  test('parses', () => {
    expect(parse('--chat').chat).toBe(true);
    expect(parse('--chat', '--model=gemini').chat).toBe(true);
  });

  test('is not reported as an unknown flag', () => {
    expect(parse('--chat')._unknown).toEqual([]);
  });

  test('is wired before the interactive fallback', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
    expect(src).toContain("require('./chat')");
    const at = src.indexOf('if (args.chat)');
    const interactiveAt = src.indexOf('No task provided. Switching to interactive mode');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(interactiveAt);
  });
});

describe('a failed start', () => {
  test('shuts the agent down before exiting 1 (a launched browser is closed)', async () => {
    const agent = stubAgent('x', { initError: new Error('newChat failed') });
    const { code } = await run(agent, []);
    expect(code).toBe(1);
    expect(agent.calls).toContain('shutdown');
  });
});


describe('the --chat CLI end to end (no browser here)', () => {
  const { spawnSync } = require('child_process');
  const os = require('os');
  const ROOT = path.join(__dirname, '..');

  test('a short-lived command (--help, --ps) does not register a heartbeat', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ephemeral-'));
    try {
      for (const flag of ['--help', '--ps']) {
        spawnSync(process.execPath, [path.join(ROOT, 'src', 'index.js'), flag], {
          encoding: 'utf8', input: '', timeout: 60000,
          env: { ...process.env, FORGE_HOME: home, NO_COLOR: '1' },
        });
      }
      const instances = path.join(home, 'instances');
      const left = fs.existsSync(instances) ? fs.readdirSync(instances) : [];
      expect(left).toEqual([]);
    } finally {
      try { fs.rmSync(home, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });

  test('--chat with no stdin exits 1 (no Chromium), stdout clean, no heartbeat left', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-chat-e2e-'));
    try {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'index.js'), '--chat'], {
        encoding: 'utf8',
        input: '',
        timeout: 60000,
        env: { ...process.env, FORGE_HOME: home, NO_COLOR: '1' },
      });
      expect(r.status).toBe(1);
      expect(r.stdout).toBe('');
      const instances = path.join(home, 'instances');
      const left = fs.existsSync(instances) ? fs.readdirSync(instances) : [];
      expect(left).toEqual([]);
    } finally {
      try { fs.rmSync(home, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });
});
