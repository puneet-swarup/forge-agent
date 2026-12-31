// tests/ask-mode.test.js — the one-shot chat mode (--ask).
//
// Contract (docs/ASK_MODE.md): one prompt in, one reply out. stdout carries the
// reply and nothing else, diagnostics go to stderr, and the exit code says
// whether it worked. No planner, no tools, no files.
'use strict';

const fs = require('fs');
const path = require('path');

const { askOnce, readStdin, runAskCli } = require('../src/ask');
const { parseArgs } = require('../src/index');

const parse = (...argv) => parseArgs(['node', 'forge-agent', ...argv]);

/** Capture everything written to a stream while fn runs. */
function capture(stream) {
  const chunks = [];
  const spy = jest.spyOn(stream, 'write').mockImplementation((chunk, enc, cb) => {
    chunks.push(String(chunk));
    if (typeof enc === 'function') enc();
    else if (typeof cb === 'function') cb();
    return true;
  });
  return {
    get text() { return chunks.join(''); },
    restore: () => spy.mockRestore(),
  };
}

function stubAgent(reply, opts = {}) {
  const calls = [];
  return {
    calls,
    async init() { calls.push('init'); },
    async shutdown() { calls.push('shutdown'); },
    transport: {
      async send(text) {
        calls.push(['send', text]);
        if (opts.sendError) throw opts.sendError;
      },
      async awaitReply() {
        calls.push('awaitReply');
        if (opts.replyError) throw opts.replyError;
        return reply;
      },
    },
  };
}

describe('askOnce — one prompt, one reply', () => {
  test('sends the prompt on the transport and returns the reply', async () => {
    const agent = stubAgent('  a B-tree is a self-balancing tree  ');
    const result = await askOnce({ prompt: 'what is a B-tree?', agent });

    expect(agent.calls).toContainEqual(['send', 'what is a B-tree?']);
    expect(agent.calls).toContain('awaitReply');
    expect(result.reply).toBe('a B-tree is a self-balancing tree');
    expect(typeof result.ms).toBe('number');
  });

  test('initialises and shuts the agent down', async () => {
    const agent = stubAgent('ok');
    await askOnce({ prompt: 'q', agent });
    expect(agent.calls[0]).toBe('init');
    expect(agent.calls[agent.calls.length - 1]).toBe('shutdown');
  });

  test('an empty prompt is rejected before the agent is touched', async () => {
    const agent = stubAgent('ok');
    await expect(askOnce({ prompt: '   ', agent })).rejects.toThrow(/No prompt/i);
    expect(agent.calls).toEqual([]);
  });

  test('an empty reply is an error, and the agent still shuts down', async () => {
    const agent = stubAgent('   ');
    await expect(askOnce({ prompt: 'q', agent })).rejects.toThrow(/empty reply/i);
    expect(agent.calls).toContain('shutdown');
  });

  test('a transport failure propagates and still shuts the agent down', async () => {
    const agent = stubAgent('x', { replyError: new Error('reply timed out') });
    await expect(askOnce({ prompt: 'q', agent })).rejects.toThrow('reply timed out');
    expect(agent.calls).toContain('shutdown');
  });

  test('it never calls the agent loop (no run, no tools)', async () => {
    const agent = stubAgent('ok');
    agent.run = jest.fn();
    await askOnce({ prompt: 'q', agent });
    expect(agent.run).not.toHaveBeenCalled();
  });
});

describe('runAskCli — stdout carries the reply and nothing else', () => {
  test('prints the reply and a trailing newline, exit 0', async () => {
    const out = capture(process.stdout);
    const err = capture(process.stderr);
    let code;
    try {
      code = await runAskCli({
        args: { task: 'q' },
        ask: async () => ({ reply: 'the answer', model: 'deepseek', ms: 42 }),
      });
    } finally {
      out.restore();
      err.restore();
    }
    expect(code).toBe(0);
    expect(out.text).toBe('the answer\n');
    expect(err.text).toBe('');
  });

  test('anything the ask prints while running goes to stderr, not stdout', async () => {
    const out = capture(process.stdout);
    const err = capture(process.stderr);
    let code;
    try {
      code = await runAskCli({
        args: { task: 'q' },
        ask: async () => {
          // jest replaces console.log, so write to the stream directly: this is
          // what console.log does in a real run.
          process.stdout.write('noisy progress line\n');
          return { reply: 'clean', model: 'deepseek', ms: 1 };
        },
      });
    } finally {
      out.restore();
      err.restore();
    }
    expect(code).toBe(0);
    expect(out.text).toBe('clean\n');
    expect(err.text).toContain('noisy progress line');
  });

  test('--json prints one JSON object with reply, model and ms', async () => {
    const out = capture(process.stdout);
    let code;
    try {
      code = await runAskCli({
        args: { task: 'q', json: true },
        ask: async () => ({ reply: 'hi', model: 'qwen', ms: 7 }),
      });
    } finally {
      out.restore();
    }
    expect(code).toBe(0);
    expect(JSON.parse(out.text)).toEqual({ reply: 'hi', model: 'qwen', ms: 7 });
  });

  test('the prompt can come from stdin when no argument is given', async () => {
    const out = capture(process.stdout);
    const seen = [];
    let code;
    try {
      code = await runAskCli({
        args: {},
        stdin: async () => 'from stdin\n',
        ask: async ({ prompt }) => { seen.push(prompt); return { reply: 'ok', model: 'm', ms: 1 }; },
      });
    } finally {
      out.restore();
    }
    expect(code).toBe(0);
    expect(seen).toEqual(['from stdin\n']);
  });

  test('no prompt at all → exit 2 and a message on stderr, nothing on stdout', async () => {
    const out = capture(process.stdout);
    const err = capture(process.stderr);
    let code;
    try {
      code = await runAskCli({ args: {}, stdin: async () => '   ', ask: async () => ({ reply: 'x' }) });
    } finally {
      out.restore();
      err.restore();
    }
    expect(code).toBe(2);
    expect(out.text).toBe('');
    expect(err.text).toMatch(/no prompt/i);
  });

  test('a failure → exit 1, reason on stderr, nothing on stdout', async () => {
    const out = capture(process.stdout);
    const err = capture(process.stderr);
    let code;
    try {
      code = await runAskCli({
        args: { task: 'q' },
        ask: async () => { throw new Error('browser launch failed'); },
      });
    } finally {
      out.restore();
      err.restore();
    }
    expect(code).toBe(1);
    expect(out.text).toBe('');
    expect(err.text).toContain('browser launch failed');
  });

  test('stdout is restored after a failure', async () => {
    const err = capture(process.stderr);
    const before = process.stdout.write;
    try {
      await runAskCli({ args: { task: 'q' }, ask: async () => { throw new Error('x'); } });
    } finally {
      err.restore();
    }
    expect(process.stdout.write).toBe(before);
  });
});

describe('the --ask flag', () => {
  test('parses with the prompt as the positional task', () => {
    const args = parse('--ask', 'what is a monad?');
    expect(args.ask).toBe(true);
    expect(args.task).toBe('what is a monad?');
  });

  test('a bare --ask leaves the task empty (prompt then comes from stdin)', () => {
    const args = parse('--ask', '--model=gemini');
    expect(args.ask).toBe(true);
    expect(args.task).toBe(null);
    expect(args.model).toBe('gemini');
  });

  test('--ask is not reported as an unknown flag', () => {
    expect(parse('--ask', 'q')._unknown).toEqual([]);
  });

  test('--ask is wired into the CLI before the interactive fallback', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
    expect(src).toContain("require('./ask')");
    expect(src).toContain('if (args.ask || args.askPrompt !== null)');
    const askAt = src.indexOf('if (args.ask || args.askPrompt !== null)');
    const interactiveAt = src.indexOf('No task provided. Switching to interactive mode');
    expect(askAt).toBeGreaterThan(0);
    expect(askAt).toBeLessThan(interactiveAt);
  });
});


describe('ask mode keeps the working directory clean', () => {
  test('the session-context file is disabled before init', async () => {
    const agent = stubAgent('ok');
    agent.sessionContext = { update() {}, destroy() {} };
    await askOnce({ prompt: 'q', agent });
    expect(agent.sessionContext).toBe(null);
  });

  test('a failing init still shuts the agent down', async () => {
    const agent = stubAgent('ok');
    agent.init = async () => { throw new Error('browser launch failed'); };
    await expect(askOnce({ prompt: 'q', agent })).rejects.toThrow('browser launch failed');
    expect(agent.calls).toContain('shutdown');
  });
});

describe('reading the prompt from stdin', () => {
  test('a terminal stdin resolves empty instead of hanging', async () => {
    const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try {
      await expect(readStdin()).resolves.toBe('');
    } finally {
      if (original) Object.defineProperty(process.stdin, 'isTTY', original);
      else delete process.stdin.isTTY;
    }
  });
});

describe('the --ask=<prompt> form and the exit path', () => {
  test('--ask=<prompt> carries the prompt', () => {
    const args = parse('--ask=what is a monad?');
    expect(args.askPrompt).toBe('what is a monad?');
  });

  test('the ask branch sets exitCode instead of calling process.exit', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
    const at = src.indexOf('if (args.ask || args.askPrompt !== null)');
    const branch = src.slice(at, at + 500);
    expect(branch).toContain('process.exitCode = await runAskCli');
    expect(branch).not.toContain('process.exit(await');
  });

  test('an unrecognised flag is reported on stderr in ask mode, not stdout', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
    const at = src.indexOf('Ignoring unrecognised flag');
    expect(src.slice(at - 400, at)).toContain('process.stderr.write');
  });
});


describe('the CLI end to end (no browser needed for the no-prompt paths)', () => {
  const { spawnSync } = require('child_process');
  const ROOT = path.join(__dirname, '..');
  const os = require('os');

  function run(args, input) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ask-'));
    try {
      return spawnSync(process.execPath, [path.join(ROOT, 'src', 'index.js'), ...args], {
        encoding: 'utf8',
        input: input || '',
        timeout: 60000,
        env: { ...process.env, FORGE_HOME: home, NO_COLOR: '1' },
      });
    } finally {
      try { fs.rmSync(home, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  }

  test('--ask with no prompt exits 2 and writes nothing to stdout', () => {
    const r = run(['--ask']);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/no prompt/i);
  });

  test('--ask= with an empty value exits 2, not the banner path', () => {
    const r = run(['--ask=']);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
  });

  test('an unknown flag in ask mode is reported on stderr, never stdout', () => {
    const r = run(['--ask', '--bogus']);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('--bogus');
  });

  test('an invalid --session name exits 1 with a clear message', () => {
    const r = run(['--ask', '--session', '../evil']);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/Invalid session name/i);
    // a clean message, not an uncaught stack trace
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  test('a finished --ask leaves no heartbeat behind', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ask-hb-'));
    try {
      spawnSync(process.execPath, [path.join(ROOT, 'src', 'index.js'), '--ask', '--session', 'hbprobe'], {
        encoding: 'utf8',
        input: '',
        timeout: 60000,
        env: { ...process.env, FORGE_HOME: home, NO_COLOR: '1' },
      });
      const instances = path.join(home, 'instances');
      const left = fs.existsSync(instances) ? fs.readdirSync(instances) : [];
      expect(left).toEqual([]);
    } finally {
      try { fs.rmSync(home, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });
});


describe('--model must name a real adapter', () => {
  const { applyFlagsToConfig } = require('../src/index');

  test('an unknown model exits 1 and says so on stderr', () => {
    const exit = jest.spyOn(process, 'exit').mockImplementation((code) => { throw new Error('EXIT:' + code); });
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => applyFlagsToConfig({ model: 'bogus-adapter' }, { MODEL: 'deepseek' })).toThrow('EXIT:1');
      expect(err.mock.calls.flat().join(' ')).toMatch(/Unsupported model/);
    } finally {
      exit.mockRestore();
      err.mockRestore();
    }
  });

  test('a known model or alias is applied', () => {
    const cfg = { MODEL: 'deepseek' };
    applyFlagsToConfig({ model: 'gemini' }, cfg);
    expect(cfg.MODEL).toBe('gemini');
    const cfg2 = { MODEL: 'deepseek' };
    applyFlagsToConfig({ model: 'ollama' }, cfg2);
    expect(cfg2.MODEL).toBe('local');
  });
});
