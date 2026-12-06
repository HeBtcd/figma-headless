import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectSignedElectron, findDefaultChromiumExe } from '../../src/cdp-pool/index.mjs';

test('connectSignedElectron drives a --remote-debugging-pipe binary via playwright-core over loopback WS bridge', async () => {
  const exe = findDefaultChromiumExe();
  assert.ok(exe, 'Chrome or Edge executable required for pipe-to-WS Playwright test');

  const scratch = mkdtempSync(join(tmpdir(), 'fh-pw-bridge-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><head><title>pipe-ws-ok</title></head><body style="margin:0;background:#224466"><h1>bridge</h1></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  let session = null;
  try {
    session = await connectSignedElectron({
      exe,
      args: [
        '--remote-debugging-pipe',
        '--headless=new',
        '--disable-gpu',
        '--disable-crash-reporter',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${join(scratch, 'profile')}`,
      ],
      windowsHide: true,
    });

    assert.equal(typeof session.bridge.port, 'number');
    const context = session.contexts()[0] || await session.browser.newContext();
    const page = context.pages()[0] || await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const title = await page.evaluate(() => document.title);
    assert.equal(title, 'pipe-ws-ok');
    const png = await page.screenshot({ type: 'png' });
    assert.ok(Buffer.isBuffer(png) && png.length > 100);
    assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  } finally {
    if (session) await session.close();
    await new Promise((r) => server.close(r));
    await new Promise((r) => setTimeout(r, 400));
    for (let attempt = 0; attempt < 24; attempt++) {
      try {
        rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
        break;
      } catch (err) {
        if ((err?.code !== 'EPERM' && err?.code !== 'EBUSY') || attempt === 23) throw err;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }
});
