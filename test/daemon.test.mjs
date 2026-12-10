import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ensureInstance, openFigma, openPipe, probeInstance, stopInstance } from '../tools/cdp-pipe.mjs';

test('cdp pipe exposes the persistent daemon lifecycle surface', () => {
  for (const fn of [ensureInstance, openFigma, openPipe, probeInstance, stopInstance]) {
    assert.equal(typeof fn, 'function');
  }
});

test('probeInstance accepts only the figma-headless daemon health contract', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        service: 'figma-headless-daemon',
        daemonPid: 123,
        figmaPid: 456,
        connected: true,
        targetUrl: 'https://www.figma.com/design/abc123/example',
        fileKey: 'abc123',
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  try {
    const probe = await probeInstance({ host: '127.0.0.1', port, timeoutMs: 1000 });
    assert.equal(probe.ok, true);
    assert.equal(probe.service, 'figma-headless-daemon');
    assert.equal(probe.fileKey, 'abc123');
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});
