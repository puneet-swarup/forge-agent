'use strict';
const { createTransport } = require('/scratch/work/forge-agent/src/transport-factory');
test('--timeout (RESPONSE_TIMEOUT) reaches the HTTP transport', () => {
  const t = createTransport({ model: 'local', config: { MODEL_URL: 'http://127.0.0.1:1', RESPONSE_TIMEOUT: 1000 } });
  expect(t.timeoutMs).toBe(1000);
});
