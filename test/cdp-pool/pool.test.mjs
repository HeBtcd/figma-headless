import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import {
  connectInstance,
  createDecoderState,
  decodeFrames,
  encodeFrame,
  ensureInstance,
  findDefaultChromiumExe,
  listInstances,
  openPipeWsBridge,
  stopInstance,
} from '../../src/cdp-pool/index.mjs';

test('encodeFrame and decodeFrames handle split chunks and malformed frames', () => {
  const f1 = encodeFrame({ id: 1, method: 'Ping' });
  const f2 = encodeFrame({ id: 2, result: { ok: true } });
  const combined = Buffer.concat([f1, Buffer.from([0]), Buffer.from([0xff, 0xfe, 0]), Buffer.from('not-json\0'), Buffer.from('[1,2]\0'), f2]);
  const half = Math.floor(combined.length / 2);
  let state = createDecoderState();
  const part1 = decodeFrames(state, combined.subarray(0, half));
  state = part1.state;
  const part2 = decodeFrames(state, combined.subarray(half));
  const all = [...part1.frames, ...part2.frames];

  assert.equal(all.length, 6);
  assert.equal(all[0].ok, true);
  assert.deepEqual(all[0].message, { id: 1, method: 'Ping' });
  assert.equal(all[1].kind, 'empty_frame');
  assert.equal(all[2].kind, 'invalid_utf8');
  assert.equal(all[3].kind, 'invalid_json');
  assert.equal(all[4].kind, 'invalid_message');
  assert.equal(all[5].ok, true);
  assert.deepEqual(all[5].message, { id: 2, result: { ok: true } });
});

test('pipe-ws-bridge sends Browser.close gracefully, routes /devtools/page/<id>, rejects write errors, and fails /health on error', async () => {
  const childScript = `
    const net = require('node:net');
    const pipeIn = new net.Socket({ fd: 3, readable: true, writable: false });
    const pipeOut = new net.Socket({ fd: 4, readable: false, writable: true });
    let buf = Buffer.alloc(0);
    const send = (obj) => pipeOut.write(Buffer.concat([Buffer.from(JSON.stringify(obj)), Buffer.from([0])]));
    pipeIn.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let idx;
      while ((idx = buf.indexOf(0)) !== -1) {
        const msg = JSON.parse(buf.subarray(0, idx).toString('utf8'));
        buf = buf.subarray(idx + 1);
        if (msg.method === 'Target.getTargets') {
          send({ id: msg.id, result: { targetInfos: [{ targetId: 't-a', type: 'page', url: 'https://a' }, { targetId: 't-b', type: 'page', url: 'https://b' }] } });
        } else if (msg.method === 'Target.attachToTarget') {
          if (msg.params.targetId === 't-a' || msg.params.targetId === 't-b') {
            send({ id: msg.id, result: { sessionId: 'sid-' + msg.params.targetId } });
          } else {
            send({ id: msg.id, error: { message: 'No target with given id found' } });
          }
        } else if (msg.method === 'Runtime.evaluate') {
          send({ id: msg.id, sessionId: msg.sessionId, result: { result: { value: { sid: msg.sessionId, expr: msg.params.expression } } } });
          send({ method: 'Runtime.consoleAPICalled', sessionId: 'sid-t-a', params: { arg: 'only-a' } });
          send({ method: 'Runtime.consoleAPICalled', sessionId: 'sid-t-b', params: { arg: 'only-b' } });
        } else if (msg.method === 'Browser.close') {
          send({ id: msg.id, result: {} });
          setTimeout(() => process.exit(0), 20);
        } else {
          send({ id: msg.id, result: {} });
        }
      }
    });
  `;
  const bridge = await openPipeWsBridge({
    exe: process.execPath,
    args: ['-e', childScript, '--', '--remote-debugging-pipe'],
    killGraceMs: 5000,
    healthInfo: async () => {
      const r = await bridge.sendRaw('Target.getTargets', {}, 1000);
      if (!r.ok) throw new Error(r.error?.message || 'failed');
      return { targetCount: r.result.targetInfos.length };
    },
  });

  try {
    const hOk = await fetch(`${bridge.httpEndpoint}/health`);
    assert.equal(hOk.status, 200);
    assert.equal((await hOk.json()).targetCount, 2);

    const badUpgrade = await new Promise((resolveReq) => {
      const req = http.get(`${bridge.httpEndpoint}/devtools/page/missing`, {
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' },
      });
      req.on('response', (res) => resolveReq(res.statusCode));
      req.on('upgrade', (_res, sock) => { sock.destroy(); resolveReq(101); });
      req.on('error', () => resolveReq(500));
    });
    assert.equal(badUpgrade, 404);

    const pageWs = new WebSocket(`ws://127.0.0.1:${bridge.port}/devtools/page/t-b`);
    await new Promise((r, j) => { pageWs.once('open', r); pageWs.once('error', j); });
    const received = [];
    pageWs.on('message', (d) => received.push(JSON.parse(d.toString())));
    pageWs.send(JSON.stringify({ id: 77, method: 'Runtime.evaluate', params: { expression: '1+1' } }));

    await new Promise((r) => setTimeout(r, 150));
    const reply = received.find((m) => m.id === 77);
    assert.ok(reply);
    assert.deepEqual(reply.result.result.value, { sid: 'sid-t-b', expr: '1+1' });
    assert.equal(reply.sessionId, undefined);
    const events = received.filter((m) => !m.id);
    assert.equal(events.some((e) => e.params?.arg === 'only-b'), true);
    assert.equal(events.some((e) => e.params?.arg === 'only-a'), false);
    pageWs.close();

    const t0 = Date.now();
    await bridge.close();
    const elapsed = Date.now() - t0;
    const exitInfo = await bridge.exitPromise;
    assert.equal(exitInfo.code, 0);
    assert.ok(elapsed < 1500, `expected graceful close < 1500ms, got ${elapsed}ms`);

    const hDown = await fetch(`${bridge.httpEndpoint}/health`).catch(() => null);
    assert.equal(hDown, null);
  } finally {
    await bridge.close().catch(() => {});
  }
});

test('pipe-ws-bridge returns 503 on health error and rejects pending WS requests on pipe failure', async () => {
  const childScript = `
    const net = require('node:net');
    const pipeIn = new net.Socket({ fd: 3, readable: true, writable: false });
    const pipeOut = new net.Socket({ fd: 4, readable: false, writable: true });
    pipeIn.on('data', () => {
      process.exit(1);
    });
  `;
  const bridge = await openPipeWsBridge({
    exe: process.execPath,
    args: ['-e', childScript, '--', '--remote-debugging-pipe'],
    healthInfo: async () => {
      throw new Error('bridge unhealthy');
    },
  });

  try {
    const hErr = await fetch(`${bridge.httpEndpoint}/health`);
    assert.equal(hErr.status, 503);
    const hBody = await hErr.json();
    assert.equal(hBody.ok, false);

    const ws = new WebSocket(bridge.wsEndpoint);
    await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
    const closePromise = new Promise((r) => ws.once('close', () => r('closed')));
    const msgPromise = new Promise((r) => ws.once('message', (d) => r(JSON.parse(d.toString()))));
    ws.send(JSON.stringify({ id: 9, method: 'Runtime.evaluate', params: { expression: '1' } }));
    const outcome = await Promise.race([msgPromise, closePromise, new Promise((r) => setTimeout(() => r('hung'), 2000))]);
    assert.notEqual(outcome, 'hung');
  } finally {
    await bridge.close().catch(() => {});
  }
});

test('multi-instance Chromium pool spawns isolated parallel daemons with multi-tab routing and selective shutdown', async () => {
  const exe = findDefaultChromiumExe();
  assert.ok(exe, 'Chrome or Edge executable required for real multi-instance pool test');

  const scratch = mkdtempSync(join(tmpdir(), 'cdp-pool-test-'));
  const prevInstDir = process.env.CDP_POOL_INSTANCES_DIR;
  process.env.CDP_POOL_INSTANCES_DIR = join(scratch, 'instances');

  const server = http.createServer((req, res) => {
    const title = req.url?.replace(/^\//, '') || 'root';
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  let clientA = null;
  let clientB = null;
  try {
    const [instA, instB] = await Promise.all([
      ensureInstance({
        instanceId: 'web-a',
        engine: 'chromium',
        exe,
        url: `${base}/alpha-1`,
        userDataDir: join(scratch, 'prof-a'),
      }),
      ensureInstance({
        instanceId: 'web-b',
        engine: 'chromium',
        exe,
        url: `${base}/beta-1`,
        userDataDir: join(scratch, 'prof-b'),
      }),
    ]);

    assert.equal(instA.ok, true);
    assert.equal(instB.ok, true);
    assert.notEqual(instA.port, instB.port);
    assert.notEqual(instA.browserPid, instB.browserPid);

    const listed = listInstances();
    assert.deepEqual(listed.map((x) => x.instanceId), ['web-a', 'web-b']);

    clientA = await connectInstance('web-a');
    clientB = await connectInstance('web-b');

    const tabsBefore = await clientA.listSessions();
    const tabA1Id = tabsBefore.sessions[0].targetId;
    const tabA2 = await clientA.openTab(`${base}/alpha-2`);
    assert.equal(tabA2.ok, true);

    const [rA1, rA2, rB1] = await Promise.all([
      clientA.evaluate('document.title', { targetId: tabA1Id }),
      clientA.evaluate('document.title', { targetId: tabA2.targetId }),
      clientB.evaluate('document.title'),
    ]);
    assert.equal(rA1.result.value, 'alpha-1');
    assert.equal(rA2.result.value, 'alpha-2');
    assert.equal(rB1.result.value, 'beta-1');

    await clientA.close();
    clientA = null;
    const stoppedA = await stopInstance('web-a');
    assert.equal(stoppedA.mode, 'stopped');
    assert.deepEqual(listInstances().map((x) => x.instanceId), ['web-b']);

    const stillAliveB = await clientB.evaluate('document.title');
    assert.equal(stillAliveB.result.value, 'beta-1');
  } finally {
    if (clientA) await clientA.close().catch(() => {});
    if (clientB) await clientB.close().catch(() => {});
    await stopInstance('web-a').catch(() => {});
    await stopInstance('web-b').catch(() => {});
    await new Promise((r) => server.close(r));
    if (prevInstDir === undefined) delete process.env.CDP_POOL_INSTANCES_DIR;
    else process.env.CDP_POOL_INSTANCES_DIR = prevInstDir;
    await new Promise((r) => setTimeout(r, 400));
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
        break;
      } catch (err) {
        if ((err?.code !== 'EPERM' && err?.code !== 'EBUSY') || attempt === 19) throw err;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }
});
