// tests/transport-timeout.test.js — --timeout must reach the HTTP transport.
//
// transport-factory read `config.RESPONSE_TIMEOUT_MS`, a key that does not
// exist, so --timeout (which sets RESPONSE_TIMEOUT) was ignored and a stuck
// reply waited the 180 s default.
'use strict';

const { createTransport } = require('../src/transport-factory');

test('--timeout (RESPONSE_TIMEOUT) reaches the HTTP transport', () => {
  const transport = createTransport({
    model: 'local',
    config: { MODEL_URL: 'http://127.0.0.1:1', RESPONSE_TIMEOUT: 1000 },
  });
  expect(transport.timeoutMs).toBe(1000);
});

test('a config with no timeout keeps the transport default', () => {
  const transport = createTransport({
    model: 'local',
    config: { MODEL_URL: 'http://127.0.0.1:1' },
  });
  expect(transport.timeoutMs).toBe(180_000);
});
