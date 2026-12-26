const test = require('node:test');
const assert = require('node:assert/strict');
const { acquireDesktopLease } = require('../dist/desktop/lease');
const address = 'ws://127.0.0.1:12345/desktop/' + 'x'.repeat(32);
test('refuse non-local and unexpected endpoint formats', async () => {
  await assert.rejects(acquireDesktopLease('ws://example.test/', 'Process'), /Invalid/);
});
test(
  'process-only launch lease excludes a second writer and releases on shutdown',
  { skip: process.platform !== 'win32' },
  async () => {
    const original = process.env.CODEX_APP_SERVER_WS_URL;
    const priorMarker = process.env.CHAMBER_MANAGED_CODEX_ADDRESS;
    delete process.env.CODEX_APP_SERVER_WS_URL;
    try {
      process.env.CHAMBER_MANAGED_CODEX_ADDRESS = 'other';
      await assert.rejects(acquireDesktopLease(address, 'Process'), /unavailable/);
      delete process.env.CHAMBER_MANAGED_CODEX_ADDRESS;
      const first = await acquireDesktopLease(address, 'Process');
      try {
        await assert.rejects(acquireDesktopLease(address, 'Process'), /unavailable/);
      } finally {
        await first.release();
      }
      const next = await acquireDesktopLease(address, 'Process');
      await next.release();
      process.env.CODEX_APP_SERVER_WS_URL = 'other';
      await assert.rejects(acquireDesktopLease(address, 'Process'), /unavailable/);
    } finally {
      if (priorMarker === undefined) delete process.env.CHAMBER_MANAGED_CODEX_ADDRESS;
      else process.env.CHAMBER_MANAGED_CODEX_ADDRESS = priorMarker;
      if (original === undefined) delete process.env.CODEX_APP_SERVER_WS_URL;
      else process.env.CODEX_APP_SERVER_WS_URL = original;
    }
  },
);
