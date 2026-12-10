import test from 'node:test';
import assert from 'node:assert/strict';
import * as cdpPool from '../../src/cdp-pool/index.mjs';

test('cdp-pool exports canonical Playwright bridge, instance, and registry APIs without legacy pipe duplicates', () => {
  for (const sym of [
    'openPipe',
    'openSession',
    'ensureInstance',
    'probeInstance',
    'openPipeWsBridge',
    'launchPlaywrightChromium',
    'connectSignedElectron',
    'encodeFrame',
  ]) {
    assert.equal(typeof cdpPool[sym], 'function', `expected ${sym}`);
  }
  assert.equal('spawnCdpPipe' in cdpPool, false);
  assert.equal('createCdpLink' in cdpPool, false);
});
