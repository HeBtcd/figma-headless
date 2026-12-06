import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  connectInstance,
  createPipeApi,
  ensureInstance,
  findDefaultChromiumExe,
  listInstances,
  stopInstance,
} from '../../src/cdp-pool/index.mjs';

test('createPipeApi routes across multiple attached tabs without detaching siblings', async () => {
  const sent = [];
  const targets = [
    { targetId: 't1', type: 'page', url: 'https://example.com/doc/KEYONE123/One' },
    { targetId: 't2', type: 'page', url: 'https://example.com/doc/KEYTWO456/Two' },
  ];
  let sidSeq = 1;
  const link = {
    async send(method, params = {}, _timeoutMs = 10000, sid = null) {
      sent.push({ method, params, sid });
      if (method === 'Target.getTargets') return { ok: true, result: { targetInfos: targets } };
      if (method === 'Target.createTarget') {
        const created = { targetId: 't3', type: 'page', url: params.url };
        targets.push(created);
        return { ok: true, result: { targetId: 't3' } };
      }
      if (method === 'Target.attachToTarget') return { ok: true, result: { sessionId: `s-${++sidSeq}` } };
      if (method === 'Runtime.evaluate') return { ok: true, result: { result: { value: sid } } };
      return { ok: true, result: {} };
    },
    terminal: () => null,
    on: () => () => {},
  };

  const api = createPipeApi({
    link,
    initialTargetId: 't1',
    initialSessionId: 's-1',
    initialTargetUrl: targets[0].url,
    mode: 'pipe',
    keyFromUrl: (u) => /\/doc\/([A-Z0-9]+)/.exec(String(u || ''))?.[1] ?? null,
  });

  await api.retarget('t2');
  const t3 = await api.openTab('https://example.com/doc/KEYTHR789/Three');
  assert.equal(t3.ok, true);
  assert.equal(api.listSessions().sessions.length, 3);
  assert.equal(sent.some((m) => m.method === 'Target.detachFromTarget'), false);

  const eval1 = await api.evaluate('location.href', { targetKey: 'KEYONE123' });
  const eval2 = await api.evaluate('location.href', { targetId: 't2' });
  assert.equal(eval1.result.value, 's-1');
  assert.equal(eval2.result.value, 's-2');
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

    const clientA = await connectInstance('web-a');
    const clientB = await connectInstance('web-b');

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

    const stoppedA = await stopInstance('web-a');
    assert.equal(stoppedA.mode, 'stopped');
    assert.deepEqual(listInstances().map((x) => x.instanceId), ['web-b']);

    const stillAliveB = await clientB.evaluate('document.title');
    assert.equal(stillAliveB.result.value, 'beta-1');
  } finally {
    await stopInstance('web-a').catch(() => {});
    await stopInstance('web-b').catch(() => {});
    await new Promise((r) => server.close(r));
    if (prevInstDir === undefined) delete process.env.CDP_POOL_INSTANCES_DIR;
    else process.env.CDP_POOL_INSTANCES_DIR = prevInstDir;
    await new Promise((r) => setTimeout(r, 400));
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
});
