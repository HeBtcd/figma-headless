import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPoolExecutor,
  findDefaultChromiumExe,
  getProcessMemoryMb,
  listInstances,
  openPipe,
  runOptimisticBatch,
  runPool,
} from '../../src/cdp-pool/index.mjs';
import { exportAuthCookies } from '../../tools/cdp-pipe.mjs';

test('runOptimisticBatch fast path verifies once when all ops succeed', async () => {
  const state = [];
  const ops = Array.from({ length: 16 }, (_, i) => ({ id: i, bad: false }));
  const res = await runOptimisticBatch({
    ops,
    apply: async (op) => {
      state.push(op.id);
      return op.id;
    },
    verify: async () => ({ ok: true }),
    rollback: async (records) => {
      for (const r of records) {
        const idx = state.lastIndexOf(r.op.id);
        if (idx >= 0) state.splice(idx, 1);
      }
    },
  });
  assert.equal(res.fallbackUsed, false);
  assert.equal(res.verifyCount, 1);
  assert.equal(res.applied.length, 16);
  assert.equal(res.rejected.length, 0);
  assert.deepEqual(state, ops.map((o) => o.id));
});

test('runOptimisticBatch bisects and isolates a single bad op', async () => {
  const state = [];
  const ops = Array.from({ length: 16 }, (_, i) => ({ id: i, bad: i === 11 }));
  const res = await runOptimisticBatch({
    ops,
    apply: async (op) => {
      state.push(op);
      return op.id;
    },
    verify: async () => {
      const bad = state.find((o) => o.bad);
      return bad ? { ok: false, reason: `bad-${bad.id}` } : { ok: true };
    },
    rollback: async (records) => {
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const idx = state.indexOf(records[i].op);
        if (idx >= 0) state.splice(idx, 1);
      }
    },
  });
  assert.equal(res.fallbackUsed, true);
  assert.equal(res.applied.length, 15);
  assert.equal(res.rejected.length, 1);
  assert.equal(res.rejected[0].index, 11);
  assert.equal(res.rejected[0].evidence.reason, 'bad-11');
  assert.ok(res.verifyCount <= 10, `expected <=10 verifies, got ${res.verifyCount}`);
  assert.deepEqual(state.map((o) => o.id), ops.filter((o) => !o.bad).map((o) => o.id));
});

test('runOptimisticBatch isolates multiple bad ops and handles edge cases', async () => {
  const emptyRes = await runOptimisticBatch({
    ops: [],
    apply: async () => {},
    verify: async () => ({ ok: true }),
    rollback: async () => {},
  });
  assert.deepEqual(emptyRes, { applied: [], rejected: [], verifyCount: 0, fallbackUsed: false });

  const singlePass = await runOptimisticBatch({
    ops: [{ id: 0, bad: false }],
    apply: async (op) => op.id,
    verify: async () => ({ ok: true }),
    rollback: async () => {},
  });
  assert.equal(singlePass.applied.length, 1);
  assert.equal(singlePass.rejected.length, 0);
  assert.equal(singlePass.verifyCount, 1);

  const singleFail = await runOptimisticBatch({
    ops: [{ id: 0, bad: true }],
    apply: async (op) => op.id,
    verify: async () => ({ ok: false, reason: 'boom' }),
    rollback: async () => {},
  });
  assert.equal(singleFail.applied.length, 0);
  assert.equal(singleFail.rejected.length, 1);
  assert.equal(singleFail.rejected[0].evidence.reason, 'boom');

  const state = [];
  const ops = Array.from({ length: 8 }, (_, i) => ({ id: i, bad: i === 2 || i === 6 }));
  const multi = await runOptimisticBatch({
    ops,
    applyBatch: async (slice) => slice.map((e) => {
      state.push(e.op);
      return e.op.id;
    }),
    verify: async () => ({ ok: !state.some((o) => o.bad) }),
    rollback: async (records) => {
      for (const r of records) {
        const idx = state.indexOf(r.op);
        if (idx >= 0) state.splice(idx, 1);
      }
    },
  });
  assert.equal(multi.applied.length, 6);
  assert.deepEqual(multi.rejected.map((r) => r.index), [2, 6]);
  assert.deepEqual(state.map((o) => o.id), [0, 1, 3, 4, 5, 7]);
});

test('createPoolExecutor handles memory recycle, transient retry, and overlapped onResult', async () => {
  let nextId = 1;
  let memValue = 100;
  let failOnceDone = false;
  const events = [];

  const pool = createPoolExecutor({
    workers: [{ id: 'w1' }, { id: 'w2' }],
    memLimitMb: 500,
    memCheckEvery: 2,
    retries: 1,
    postConcurrency: 2,
    readMemoryMb: async () => memValue,
    openWorker: async (spec) => ({ pipe: { id: `${spec.id}-${nextId++}` }, spec }),
    recycleWorker: async (handle) => ({ pipe: { id: `${handle.spec.id}-${nextId++}` }, spec: handle.spec }),
    closeWorker: async () => {},
  });

  try {
    const items = [0, 1, 2, 3, 4, 5];
    const { results, stats } = await pool.map(
      items,
      async (item, { pipe, workerIndex }) => {
        events.push(`start:${item}`);
        if (item === 2 && !failOnceDone) {
          failOnceDone = true;
          throw new Error('transient');
        }
        if (item === 1) memValue = 900;
        await new Promise((r) => setTimeout(r, 20));
        return { item, workerIndex, pipeId: pipe.id };
      },
      {
        onResult: async (item) => {
          events.push(`post-start:${item}`);
          await new Promise((r) => setTimeout(r, 60));
          events.push(`post-done:${item}`);
        },
      },
    );

    assert.equal(results.length, 6);
    assert.deepEqual(results.map((r) => r.item), [0, 1, 2, 3, 4, 5]);
    assert.equal(stats.ok, 6);
    assert.equal(stats.failed, 0);
    assert.equal(stats.retries, 1);
    assert.ok(stats.recycles >= 2, `expected >=2 recycles (retry + mem), got ${stats.recycles}`);
    const lastStartIdx = events.findLastIndex((e) => e.startsWith('start:'));
    const firstPostDoneIdx = events.findIndex((e) => e.startsWith('post-done:'));
    assert.ok(firstPostDoneIdx > lastStartIdx || events.indexOf('post-start:0') < lastStartIdx);
  } finally {
    await pool.close();
  }
});

test('getProcessMemoryMb returns finite MB for current process', () => {
  const mb = getProcessMemoryMb(process.pid);
  assert.ok(Number.isFinite(mb) && mb > 1, `expected finite MB > 1, got ${mb}`);
});

test('real 2-worker headless Chromium pool executes in parallel with metrics, cookies, and gpu option', async (t) => {
  const exe = findDefaultChromiumExe();
  if (!exe) {
    t.skip('No Chromium/Edge executable found');
    return;
  }
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<html><body><div id="path">${req.url}</div></body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const rootDir = mkdtempSync(join(tmpdir(), 'fh-pool-exec-'));

  try {
    const cookies = [
      { name: 'auth_a', value: 'v1', domain: '.figma.com', path: '/', secure: true },
      { name: 'other_c', value: 'v2', domain: 'example.com', path: '/' },
    ];
    const { results, stats } = await runPool(
      [0, 1, 2, 3, 4, 5],
      async (item, { pipe, workerIndex }) => {
        const evalRes = await pipe.evaluate(`new Promise(r => setTimeout(() => r(${item} * 10), 120))`);
        assert.equal(evalRes.ok, true);
        const metrics = await pipe.getMetrics();
        assert.equal(metrics.ok, true);
        assert.ok(Number.isFinite(metrics.jsHeapUsedMB) && metrics.jsHeapUsedMB >= 0);
        const cookieRes = await pipe.getCookies();
        assert.equal(cookieRes.ok, true);
        const filtered = await exportAuthCookies(pipe, { domain: 'figma.com' });
        assert.equal(filtered.some((c) => c.name === 'auth_a' && c.value === 'v1'), true);
        assert.equal(filtered.some((c) => c.name === 'other_c'), false);
        return { item, val: evalRes.result.value, workerIndex };
      },
      {
        workers: [
          { instanceId: 'exec-w1', engine: 'chromium', url: `http://127.0.0.1:${port}/w1`, rootDir, exe, cookies, headless: true },
          { instanceId: 'exec-w2', engine: 'chromium', url: `http://127.0.0.1:${port}/w2`, rootDir, exe, cookies, headless: true },
        ],
        stopOnClose: true,
        retries: 0,
      },
    );

    assert.equal(stats.ok, 6);
    assert.equal(stats.failed, 0);
    assert.deepEqual(results.map((r) => r.val), [0, 10, 20, 30, 40, 50]);
    const usedWorkers = new Set(results.map((r) => r.workerIndex));
    assert.equal(usedWorkers.size, 2, `expected both workers used, got ${[...usedWorkers]}`);
    assert.equal(listInstances({ rootDir }).length, 0);

    const gpuPipe = await openPipe({ exe, engine: 'chromium', gpu: true, headless: true, url: `http://127.0.0.1:${port}/gpu` });
    try {
      const m = await gpuPipe.getMetrics();
      assert.equal(m.ok, true);
    } finally {
      await gpuPipe.close();
    }
  } finally {
    server.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
