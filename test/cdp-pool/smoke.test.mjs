import test from 'node:test';
import assert from 'node:assert/strict';
import { openPipe, openSession, ensureDaemon, probeDaemon, encodeFrame, spawnCdpPipe } from '../../src/cdp-pool/index.mjs';

test('cdp-pool exports pipe, daemon, and transport APIs', () => {
  assert.equal(typeof openPipe, 'function');
  assert.equal(typeof openSession, 'function');
  assert.equal(typeof ensureDaemon, 'function');
  assert.equal(typeof probeDaemon, 'function');
  assert.equal(typeof spawnCdpPipe, 'function');
  assert.equal(typeof encodeFrame, 'function');
});
