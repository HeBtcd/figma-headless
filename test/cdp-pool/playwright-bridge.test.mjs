import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { WebSocket, WebSocketServer } from 'ws';
import { connectSignedElectron, findDefaultChromiumExe } from '../../src/cdp-pool/index.mjs';
import { openPipeWsBridge } from '../../src/cdp-pool/pipe-ws-bridge.mjs';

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

test('connectOverCDP with noDefaults omits Browser.setDownloadBehavior and Emulation.setEmulatedMedia on wire and in callers', async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, '..', '..');
  for (const rel of ['src/cdp-pool/session.mjs', 'src/cdp-pool/playwright.mjs']) {
    const src = readFileSync(join(repoRoot, rel), 'utf8');
    const calls = [...src.matchAll(/chromium\.connectOverCDP\([^\n]+\)/g)];
    assert.ok(calls.length > 0, `${rel} should invoke connectOverCDP`);
    for (const [snippet] of calls) {
      assert.equal(snippet.includes('noDefaults: true'), true, `${rel} missing noDefaults: true in ${snippet}`);
    }
    assert.equal(src.includes('Emulation.setEmulatedMedia'), false, `${rel} must not override host color scheme`);
  }

  const exe = findDefaultChromiumExe();
  assert.ok(exe, 'Chrome or Edge executable required for CDP wire regression test');

  const scratch = mkdtempSync(join(tmpdir(), 'fh-nodefaults-'));
  const bridge = await openPipeWsBridge({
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

  const sentMethods = [];
  const wss = new WebSocketServer({ noServer: true });
  let proxyPort = 0;
  const proxyServer = http.createServer(async (req, res) => {
    try {
      const upstreamRes = await fetch(`${bridge.httpEndpoint}${req.url}`);
      const body = await upstreamRes.text();
      const rewritten = body.replaceAll(`127.0.0.1:${bridge.port}`, `127.0.0.1:${proxyPort}`);
      res.writeHead(upstreamRes.status, { 'Content-Type': upstreamRes.headers.get('content-type') || 'application/json' });
      res.end(rewritten);
    } catch (err) {
      res.writeHead(502);
      res.end(String(err));
    }
  });
  proxyServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      const upstreamWs = new WebSocket(`ws://127.0.0.1:${bridge.port}${req.url}`);
      const queued = [];
      let upstreamOpen = false;
      clientWs.on('message', (data) => {
        const text = data.toString('utf8');
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed.method === 'string') sentMethods.push(parsed.method);
        } catch {}
        if (upstreamOpen && upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(text);
        else queued.push(text);
      });
      upstreamWs.on('open', () => {
        upstreamOpen = true;
        while (queued.length) upstreamWs.send(queued.shift());
      });
      upstreamWs.on('message', (data) => {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data.toString('utf8'));
      });
      clientWs.on('close', () => upstreamWs.close());
      upstreamWs.on('close', () => clientWs.close());
    });
  });

  let browser = null;
  try {
    await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
    proxyPort = proxyServer.address().port;
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${proxyPort}`, { timeout: 15000, noDefaults: true });
    const ctx = browser.contexts()[0];
    assert.ok(ctx);
    const pages = ctx.pages();
    if (pages.length > 0) {
      await pages[0].evaluate(() => 1 + 1);
    }
    assert.equal(sentMethods.includes('Browser.setDownloadBehavior'), false, `unexpected download override: ${sentMethods}`);
    assert.equal(sentMethods.includes('Emulation.setEmulatedMedia'), false, `unexpected media override: ${sentMethods}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    for (const c of wss.clients) c.close();
    wss.close();
    await new Promise((r) => proxyServer.close(r));
    await bridge.close().catch(() => {});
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
