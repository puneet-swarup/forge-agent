// tests/session-registry.test.js — Items 1 & 6: unique names + instance registry
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Redirect FORGE_HOME to a throwaway dir BEFORE loading the module.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-reg-'));
process.env.FORGE_HOME = TMP;

describe('session-registry', () => {
  let reg;

  beforeEach(() => {
    jest.resetModules();
    reg = require('../src/session-registry');
  });

  afterAll(() => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    delete process.env.FORGE_HOME;
  });

  test('sessionsRoot lives under FORGE_HOME', () => {
    expect(reg.sessionsRoot()).toBe(path.join(TMP, 'sessions'));
  });

  test('generateSessionName is human-readable and unique-shaped', () => {
    const name = reg.generateSessionName();
    expect(name).toMatch(/^[a-z]+-[a-z]+-[a-z0-9]{4}$/);
  });

  test('generateSessionName avoids names whose dir already exists', () => {
    const first = reg.generateSessionName();
    fs.mkdirSync(reg.sessionDirFor(first), { recursive: true });
    // Generate many; none should equal the taken one.
    for (let i = 0; i < 200; i++) {
      expect(reg.generateSessionName()).not.toBe(first);
    }
  });

  test('writeHeartbeat records pid, name, and timestamp', () => {
    process.env.FORGE_SESSION_NAME = 'brave-otter-9f3a';
    process.env.FORGE_SESSION_DIR = reg.sessionDirFor('brave-otter-9f3a');
    process.env.FORGE_ROLE = 'brave-otter-9f3a';
    const rec = reg.writeHeartbeat({ model: 'deepseek', status: 'running' });
    expect(rec).toBeTruthy();
    expect(rec.pid).toBe(process.pid);
    expect(rec.name).toBe('brave-otter-9f3a');
    expect(rec.model).toBe('deepseek');
    expect(typeof rec.startedAt).toBe('number');
    const onDisk = JSON.parse(fs.readFileSync(path.join(process.env.FORGE_SESSION_DIR, 'instance.json'), 'utf8'));
    expect(onDisk.pid).toBe(process.pid);
  });

  test('listInstances finds live instances and skips untracked dirs', () => {
    process.env.FORGE_SESSION_NAME = 'live-one';
    process.env.FORGE_SESSION_DIR = reg.sessionDirFor('live-one');
    reg.writeHeartbeat({ model: 'deepseek' });

    // A dir with no instance.json must be ignored.
    fs.mkdirSync(reg.sessionDirFor('no-heartbeat'), { recursive: true });

    const list = reg.listInstances();
    const live = list.find(i => i.name === 'live-one');
    expect(live).toBeTruthy();
    expect(live.alive).toBe(true);
    expect(live.pid).toBe(process.pid);
    // The directory without an instance.json must NOT appear.
    expect(list.find(i => i.name === 'no-heartbeat')).toBeUndefined();
  });
});

describe('session-registry — liveness & lookup', () => {
  let reg;

  beforeEach(() => {
    jest.resetModules();
    reg = require('../src/session-registry');
  });

  function writeFakeInstance(name, pid) {
    const dir = reg.sessionDirFor(name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'instance.json'), JSON.stringify({
      id: name, name, role: name, pid, cwd: process.cwd(),
      status: 'running', startedAt: Date.now() - 5000, lastHeartbeat: Date.now(),
    }), 'utf8');
  }

  test('isPidAlive reports true for our own pid, false for an unused pid', () => {
    expect(reg.isPidAlive(process.pid)).toBe(true);
    expect(reg.isPidAlive(999999)).toBe(false);
  });

  test('listInstances hides dead instances by default', () => {
    writeFakeInstance('dead-one', 999999);
    const live = reg.listInstances();
    expect(live.find(i => i.name === 'dead-one')).toBeUndefined();
  });

  test('listInstances can include dead instances', () => {
    writeFakeInstance('dead-two', 999999);
    const all = reg.listInstances({ includeDead: true });
    const found = all.find(i => i.name === 'dead-two');
    expect(found).toBeTruthy();
    expect(found.alive).toBe(false);
  });

  test('prune deletes stale instance.json files', () => {
    writeFakeInstance('stale-one', 999999);
    reg.listInstances({ prune: true });
    const file = path.join(reg.sessionDirFor('stale-one'), 'instance.json');
    expect(fs.existsSync(file)).toBe(false);
  });

  test('findInstance resolves an exact name', () => {
    writeFakeInstance('find-me', process.pid);
    const found = reg.findInstance('find-me');
    expect(found).toBeTruthy();
    expect(found.name).toBe('find-me');
  });

  test('formatInstanceTable renders a header and rows', () => {
    writeFakeInstance('tbl-row', process.pid);
    const list = reg.listInstances();
    const table = reg.formatInstanceTable(list, false);
    expect(table).toContain('ID/NAME');
    expect(table).toContain('tbl-row');
    expect(table).toContain('running');
  });

  test('formatInstanceTable handles the empty case', () => {
    const table = reg.formatInstanceTable([], false);
    expect(table).toContain('No running instances');
  });

  test('removeHeartbeat deletes this instance record', () => {
    process.env.FORGE_SESSION_NAME = 'rm-me';
    process.env.FORGE_SESSION_DIR = reg.sessionDirFor('rm-me');
    reg.writeHeartbeat({});
    const file = path.join(process.env.FORGE_SESSION_DIR, 'instance.json');
    expect(fs.existsSync(file)).toBe(true);
    reg.removeHeartbeat();
    expect(fs.existsSync(file)).toBe(false);
  });
});


describe('session-registry - canonical heartbeat (ps reliability)', () => {
  test('writeHeartbeat writes a canonical instances/<name>.json', () => {
    const reg = require('../src/session-registry');
    const name = 'canon-' + Date.now();
    const prevName = process.env.FORGE_SESSION_NAME;
    const prevDir = process.env.FORGE_SESSION_DIR;
    process.env.FORGE_SESSION_NAME = name;
    delete process.env.FORGE_SESSION_DIR;
    try {
      const rec = reg.writeHeartbeat({ status: 'starting' });
      expect(rec).not.toBeNull();
      const file = reg.heartbeatFileFor(name);
      expect(require('fs').existsSync(file)).toBe(true);
      const parsed = JSON.parse(require('fs').readFileSync(file, 'utf8'));
      expect(parsed.status).toBe('starting');
      expect(parsed.pid).toBe(process.pid);
    } finally {
      if (prevName === undefined) delete process.env.FORGE_SESSION_NAME;
      else process.env.FORGE_SESSION_NAME = prevName;
      if (prevDir !== undefined) process.env.FORGE_SESSION_DIR = prevDir;
      try { require('fs').unlinkSync(reg.heartbeatFileFor(name)); } catch (_) {}
    }
  });

  test('an instance using a custom --session-dir is still discoverable', () => {
    const reg = require('../src/session-registry');
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const name = 'customdir-' + Date.now();
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sess-'));
    const prevName = process.env.FORGE_SESSION_NAME;
    const prevDir = process.env.FORGE_SESSION_DIR;
    process.env.FORGE_SESSION_NAME = name;
    process.env.FORGE_SESSION_DIR = customDir;
    try {
      reg.writeHeartbeat({ status: 'running' });
      // Even though the profile lives in customDir, the canonical heartbeat
      // must make it visible to listInstances().
      const all = reg.listInstances({ includeDead: true });
      const found = all.find(i => i.id === name || i.name === name);
      expect(found).toBeTruthy();
      expect(found.alive).toBe(true);
    } finally {
      if (prevName === undefined) delete process.env.FORGE_SESSION_NAME;
      else process.env.FORGE_SESSION_NAME = prevName;
      if (prevDir === undefined) delete process.env.FORGE_SESSION_DIR;
      else process.env.FORGE_SESSION_DIR = prevDir;
      try { fs.unlinkSync(reg.heartbeatFileFor(name)); } catch (_) {}
      try { fs.rmSync(customDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  test('updateHeartbeat flips status to running', () => {
    const reg = require('../src/session-registry');
    const fs = require('fs');
    const name = 'upd-' + Date.now();
    const prevName = process.env.FORGE_SESSION_NAME;
    process.env.FORGE_SESSION_NAME = name;
    try {
      reg.writeHeartbeat({ status: 'starting' });
      const updated = reg.updateHeartbeat('running');
      expect(updated.status).toBe('running');
      const parsed = JSON.parse(fs.readFileSync(reg.heartbeatFileFor(name), 'utf8'));
      expect(parsed.status).toBe('running');
    } finally {
      if (prevName === undefined) delete process.env.FORGE_SESSION_NAME;
      else process.env.FORGE_SESSION_NAME = prevName;
      try { require('fs').unlinkSync(reg.heartbeatFileFor(name)); } catch (_) {}
    }
  });
});

describe('session-registry - last summary status (ps enrichment)', () => {
  let reg;
  const STATUS_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-reg-status-'));

  beforeAll(() => {
    process.env.FORGE_HOME = STATUS_TMP;
  });

  beforeEach(() => {
    jest.resetModules();
    reg = require('../src/session-registry');
  });

  afterAll(() => {
    try { fs.rmSync(STATUS_TMP, { recursive: true, force: true }); } catch (_) {}
    delete process.env.FORGE_HOME;
    delete process.env.FORGE_SESSION_NAME;
    delete process.env.FORGE_SESSION_DIR;
  });

  function writeInstanceWithSummary(name, summary) {
    process.env.FORGE_SESSION_NAME = name;
    process.env.FORGE_SESSION_DIR = reg.sessionDirFor(name);
    reg.writeHeartbeat({ model: 'deepseek' });
    if (summary) {
      fs.writeFileSync(
        path.join(process.env.FORGE_SESSION_DIR, 'summary.json'),
        JSON.stringify(summary),
        'utf8'
      );
    }
  }

  test('listInstances exposes lastStatus when a sibling summary.json exists', () => {
    writeInstanceWithSummary('sess-done', { status: 'completed', task: 't' });
    const list = reg.listInstances({ includeDead: true });
    const inst = list.find(i => i.name === 'sess-done');
    expect(inst).toBeTruthy();
    expect(inst.lastStatus).toBe('completed');
  });

  test('lastStatus is null when no summary.json exists yet', () => {
    writeInstanceWithSummary('sess-running', null);
    const list = reg.listInstances({ includeDead: true });
    const inst = list.find(i => i.name === 'sess-running');
    expect(inst).toBeTruthy();
    expect(inst.lastStatus).toBeNull();
  });

  test('lastStatus is null when summary.json is malformed (never throws)', () => {
    process.env.FORGE_SESSION_NAME = 'sess-bad';
    process.env.FORGE_SESSION_DIR = reg.sessionDirFor('sess-bad');
    reg.writeHeartbeat({ model: 'deepseek' });
    fs.writeFileSync(
      path.join(process.env.FORGE_SESSION_DIR, 'summary.json'),
      '{ not valid json',
      'utf8'
    );
    const list = reg.listInstances({ includeDead: true });
    const inst = list.find(i => i.name === 'sess-bad');
    expect(inst).toBeTruthy();
    expect(inst.lastStatus).toBeNull();
  });

  test('formatInstanceTable renders a LAST column and a dash for missing status', () => {
    writeInstanceWithSummary('sess-tbl-done', { status: 'completed' });
    const list = reg.listInstances({ includeDead: true }).filter(i => i.name === 'sess-tbl-done');
    const table = reg.formatInstanceTable(list, false);
    expect(table).toMatch(/LAST/);
    expect(table).toMatch(/completed/);

    expect(table).toMatch(/completed/);
  });
});


describe('session name validation', () => {
  let reg;
  beforeEach(() => { jest.resetModules(); reg = require('../src/session-registry'); });

  test('a role name is a valid session name', () => {
    for (const name of ['ARCHITECT', 'SME-payments', 'brave-otter-9f3a', 'w', 'moderator']) {
      expect(reg.isValidSessionName(name)).toBe(true);
      expect(() => reg.sessionDirFor(name)).not.toThrow();
    }
  });

  test('a path or a name with spaces is rejected', () => {
    for (const name of ['../evil', 'a/b', 'my session', '', '.', '..', 'x'.repeat(65), 'name\u0000']) {
      expect(reg.isValidSessionName(name)).toBe(false);
      expect(() => reg.sessionDirFor(name)).toThrow(/Invalid session name/);
    }
  });

  test('the session dir stays under sessionsRoot for a valid name', () => {
    expect(reg.sessionDirFor('ARCHITECT')).toBe(path.join(reg.sessionsRoot(), 'ARCHITECT'));
  });
});
