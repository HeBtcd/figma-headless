import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findDefaultChromiumExe } from '../tools/cdp-pipe.mjs';
import { createMcpRuntime } from '../src/mcp/interpreter.mjs';
import { parseToolCall } from '../src/mcp/parse.mjs';
import { createMcpHandler } from '../src/mcp/server.mjs';
import { stopInstance } from '../src/cdp-pool/index.mjs';
import { DOC_MUTATE_OPS, DOC_SESSION_OPS, LIVE_READ_OPS, MCP_TOOLS } from '../src/mcp/spec.mjs';
import { lockPathFor, withFigmaLock } from '../tools/figma-lock.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MCP_BIN = join(REPO_ROOT, 'bin', 'figma-mcp');

function runMcpSubprocess(requests, timeoutMs = 15000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [MCP_BIN], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (d) => outChunks.push(d));
    child.stderr.on('data', (d) => errChunks.push(d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`figma-mcp timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({
        status: code ?? 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    for (const msg of requests) {
      child.stdin.write((typeof msg === 'string' ? msg : JSON.stringify(msg)) + '\n');
    }
    child.stdin.end();
  });
}

function makeFakePipe({ fileKey = 'ABC123DEF', writable = true, connected = true } = {}) {
  const calls = [];
  let curKey = fileKey;
  let curUrl = `https://www.figma.com/design/${fileKey}/TestDoc`;
  let isConnected = connected;
  return {
    calls,
    setFileKey(k) {
      curKey = k;
      curUrl = `https://www.figma.com/design/${k}/OtherDoc`;
    },
    setConnected(v) {
      isConnected = v;
    },
    fileKey: () => curKey,
    targetUrl: () => curUrl,
    mode: () => 'daemon',
    pid: () => 4242,
    connected: () => isConnected,
    async listPages() {
      return {
        ok: true,
        pages: [{ targetId: 'tab-1', type: 'page', url: curUrl, title: 'TestDoc' }],
      };
    },
    async listSessions() {
      return {
        ok: true,
        activeTargetId: 'tab-1',
        sessions: [{ targetId: 'tab-1', sessionId: 's-1', type: 'page', url: curUrl, fileKey: curKey }],
      };
    },
    async retarget() {
      return { ok: true, url: curUrl };
    },
    async browser(method, params) {
      calls.push({ kind: 'browser', method, params });
      return { ok: true, result: { targetInfos: [{ targetId: 'tab-1', type: 'page', url: curUrl }] } };
    },
    async cdp(method, params, opts) {
      calls.push({ kind: 'cdp', method, params, opts });
      if (method === 'Page.captureScreenshot') return { ok: true, result: { data: 'iVBORw0KGgo=' } };
      return { ok: true, result: { method, echoed: true } };
    },
    async evaluate(expr) {
      calls.push({ kind: 'evaluate', expr });
      if (expr.includes('setCurrentPageAsync')) {
        if (expr.includes('__actCli.')) {
          return { ok: false, error: { message: 'action API not set up' } };
        }
        return { ok: true, result: { value: { found: true, page: { id: '0:1', name: 'Page 1' } } } };
      }
      if (expr.includes('window.__figmaPluginApi') && expr.includes('typeof a.getNodeByIdAsync')) {
        return { ok: true, result: { value: writable } };
      }
      if (expr.includes('window.__actCli2')) {
        if (expr.includes('actions: names.length')) return { ok: true, result: { value: { actions: 2, reused: false } } };
        if (expr.includes('__actCli2.names')) return { ok: true, result: { value: ['copy', 'paste'] } };
        return { ok: true, result: { value: { ret: null, threw: null } } };
      }
      if (expr.includes('window.__callCli')) {
        if (expr.includes('__callCli.summary')) return { ok: true, result: { value: { handles: 1 } } };
        if (expr.includes('typeof window.__callCli.call')) return { ok: true, result: { value: true } };
        return { ok: true, result: { value: [{ value: 99 }] } };
      }
      if (expr.includes('f.currentPage.children.map') || expr.includes('selection:p.selection')) {
        return {
          ok: true,
          result: {
            value: {
              file: 'TestDoc',
              fileKey: curKey,
              page: { id: '0:1', name: 'Page 1' },
              pages: Array.from({ length: 12 }, (_, i) => ({ id: `0:${i + 1}`, name: `Page ${i + 1}` })),
              selection: [],
            },
          },
        };
      }
      if (expr.includes('typeof __rtPayload') || expr.includes('window.__figmaPluginApi')) {
        return { ok: true, result: { value: { mutated: true } } };
      }
      return { ok: true, result: { value: null } };
    },
    async close() {
      return { ok: true };
    },
  };
}

test('MCP surface keeps strict N=5 orthogonal live tool contract', () => {
  assert.equal(MCP_TOOLS.length, 5);
  const byName = Object.fromEntries(MCP_TOOLS.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName), [
    'inspect_live',
    'doc_session',
    'doc_mutate',
    'wp_call',
    'cdp_send',
  ]);
  assert.equal(byName.inspect_live.annotations.readOnlyHint, true);
  assert.equal(byName.doc_session.annotations.destructiveHint, false);
  assert.equal(byName.doc_mutate.annotations.destructiveHint, true);
  assert.equal(byName.wp_call.annotations.destructiveHint, true);
  assert.equal(byName.cdp_send.annotations.destructiveHint, true);

  assert.equal(LIVE_READ_OPS.includes('cdp.fetchLog'), false);
  assert.equal(DOC_SESSION_OPS.includes('spawn_instance'), true);
  assert.equal(DOC_MUTATE_OPS.includes('act'), true);

  const parsedCdp = parseToolCall('cdp_send', {
    method: 'Runtime.evaluate',
    params: { expression: '1+1' },
    sessionId: 'tab-1',
  });
  assert.equal(parsedCdp.ok, true);
  assert.equal(parsedCdp.value.sessionId, 'tab-1');
});

test('figma-mcp stdio subprocess handles initialize, tools/list, inspect_live, and strict error envelopes', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fh-mcp-e2e-'));
  const prevInstDir = process.env.FIGMA_HEADLESS_INSTANCES_DIR;
  process.env.FIGMA_HEADLESS_INSTANCES_DIR = join(scratch, 'instances');
  try {
    const res = await runMcpSubprocess([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inspect_live', arguments: { op: 'list_instances' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cdp_send', arguments: {} } },
    ]);

    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 4);
    const msgs = lines.map((l) => JSON.parse(l));
    const byId = Object.fromEntries(msgs.map((m) => [m.id, m]));

    assert.equal(byId[1].result.protocolVersion, '2025-03-26');
    assert.equal(byId[2].result.tools.length, 5);
    assert.equal(byId[3].result.isError, false);
    assert.deepEqual(byId[3].result.structuredContent.pool, []);
    assert.equal(byId[4].result.isError, true);
    assert.equal(byId[4].result.structuredContent.code, 'MISSING_FIELD');
  } finally {
    if (prevInstDir === undefined) delete process.env.FIGMA_HEADLESS_INSTANCES_DIR;
    else process.env.FIGMA_HEADLESS_INSTANCES_DIR = prevInstDir;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('Oversized live responses offload to ArtifactStore resource_link and paginate via resources/read', async () => {
  const pipe = makeFakePipe({ fileKey: 'ART123456', writable: true });
  const runtime = createMcpRuntime({
    inlineLimitChars: 60,
    initialPipe: pipe,
    initialFileKey: 'ART123456',
    initialWritable: true,
    acquireLock: (fn) => fn({ fenceEpoch: 0 }),
  });
  const handler = createMcpHandler({ runtime });

  const callRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'inspect_live', arguments: { op: 'doc_summary' } },
  });

  assert.equal(callRes.result.isError, false);
  assert.equal(callRes.result.structuredContent.offloaded, true);
  const link = callRes.result.content.find((c) => c.type === 'resource_link');
  assert.ok(link && link.uri.startsWith('figma://artifact/'));

  const page1 = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 11,
    method: 'resources/read',
    params: { uri: `${link.uri}?offset=0&limit=5` },
  });
  const slice1 = JSON.parse(page1.result.contents[0].text);
  assert.equal(slice1.returnedLines, 5);
  assert.equal(slice1.nextCursor, '5');
});

test('FenceEpoch preemption, stage gates, target drift, pipe disconnect, and idempotency', async () => {
  const pipe = makeFakePipe({ fileKey: 'DOC111222', writable: true });
  let lockEpoch = 0;
  const runtime = createMcpRuntime({
    initialPipe: pipe,
    initialFileKey: 'DOC111222',
    initialWritable: true,
    acquireLock: (fn) => fn({ fenceEpoch: lockEpoch }),
  });
  const handler = createMcpHandler({ runtime });

  const unreadyPipe = makeFakePipe({ fileKey: 'DOC999999', writable: true });
  const unreadyRuntime = createMcpRuntime({
    initialPipe: unreadyPipe,
    initialFileKey: 'DOC999999',
    initialWritable: false,
    acquireLock: (fn) => fn({ fenceEpoch: 0 }),
  });
  const unreadyHandler = createMcpHandler({ runtime: unreadyRuntime });
  const notWritableRes = await unreadyHandler.handleRequest({
    jsonrpc: '2.0',
    id: 29,
    method: 'tools/call',
    params: { name: 'doc_mutate', arguments: { op: 'drive', expectedFileKey: 'DOC999999', params: { script: 'return 1;' } } },
  });
  assert.equal(notWritableRes.result.isError, true);
  assert.equal(notWritableRes.result.structuredContent.code, 'NOT_WRITABLE');
  assert.equal(unreadyPipe.calls.length, 0);

  const okRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 30,
    method: 'tools/call',
    params: {
      name: 'doc_mutate',
      arguments: {
        op: 'drive',
        expectedFileKey: 'DOC111222',
        fenceEpoch: 0,
        idempotencyKey: 'idem-1',
        params: { script: 'return 1;' },
      },
    },
  });
  assert.equal(okRes.result.isError, false);
  assert.equal(pipe.calls.filter((c) => c.kind === 'evaluate' && c.expr.includes('return 1;')).length, 1);

  const replayRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 31,
    method: 'tools/call',
    params: {
      name: 'doc_mutate',
      arguments: {
        op: 'drive',
        expectedFileKey: 'DOC111222',
        fenceEpoch: 0,
        idempotencyKey: 'idem-1',
        params: { script: 'return 1;' },
      },
    },
  });
  assert.equal(replayRes.result._meta.replayed, true);
  assert.equal(pipe.calls.filter((c) => c.kind === 'evaluate' && c.expr.includes('return 1;')).length, 1);

  const conflictRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 32,
    method: 'tools/call',
    params: {
      name: 'doc_mutate',
      arguments: {
        op: 'drive',
        expectedFileKey: 'DOC111222',
        fenceEpoch: 0,
        idempotencyKey: 'idem-1',
        params: { script: 'return 2;' },
      },
    },
  });
  assert.equal(conflictRes.result.isError, true);
  assert.equal(conflictRes.result.structuredContent.code, 'IDEMPOTENCY_CONFLICT');

  lockEpoch = 3;
  const staleRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 33,
    method: 'tools/call',
    params: {
      name: 'wp_call',
      arguments: {
        expectedFileKey: 'DOC111222',
        fenceEpoch: 0,
        calls: [{ module: '123', path: 'run', args: [] }],
      },
    },
  });
  assert.equal(staleRes.result.isError, true);
  assert.equal(staleRes.result.structuredContent.code, 'STALE_FENCE_EPOCH');
  assert.equal(staleRes.result.structuredContent.currentFenceEpoch, 3);
  assert.equal(pipe.calls.filter((c) => c.kind === 'evaluate' && c.expr.includes('__callCli')).length, 0);

  pipe.setFileKey('OTHER777');
  const driftRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 34,
    method: 'tools/call',
    params: {
      name: 'doc_mutate',
      arguments: {
        op: 'act',
        expectedFileKey: 'DOC111222',
        params: { action: 'copy' },
      },
    },
  });
  assert.equal(driftRes.result.isError, true);
  assert.equal(driftRes.result.structuredContent.code, 'TARGET_DRIFT');
  assert.equal(driftRes.result.structuredContent.actualFileKey, 'OTHER777');

  pipe.setConnected(false);
  const lostRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 35,
    method: 'tools/call',
    params: {
      name: 'doc_mutate',
      arguments: { op: 'act', expectedFileKey: 'OTHER777', params: { action: 'copy' } },
    },
  });
  assert.equal(lostRes.result.isError, true);
  assert.equal(lostRes.result.structuredContent.code, 'TRANSPORT_LOST');

  lockEpoch = 5;
  const statusRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 36,
    method: 'tools/call',
    params: { name: 'doc_session', arguments: { op: 'status' } },
  });
  assert.equal(statusRes.result.isError, false, JSON.stringify(statusRes.result));
  assert.equal(statusRes.result.structuredContent.stage, 'Detached');
  assert.equal(statusRes.result.structuredContent.connected, false);
});

test('doc_mutate(act, page), inspect_live, wp_call, and cdp_send(outFile+base64Field) work over single bridge', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fh-mcp-act-'));
  try {
    const pipe = makeFakePipe({ fileKey: 'LIVEKEY88', writable: true });
    const runtime = createMcpRuntime({
      initialPipe: pipe,
      initialFileKey: 'LIVEKEY88',
      initialWritable: true,
      acquireLock: (fn) => fn({ fenceEpoch: 0 }),
    });
    const handler = createMcpHandler({ runtime });

    const tabsRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: { name: 'inspect_live', arguments: { op: 'list_tabs' } },
    });
    assert.equal(tabsRes.result.isError, false);
    assert.equal(tabsRes.result.structuredContent.count, 1);

    const wpFindRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'inspect_live', arguments: { op: 'wp_find', query: { substr: 'scene' } } },
    });
    assert.equal(wpFindRes.result.isError, false);

    const listActRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 410,
      method: 'tools/call',
      params: { name: 'inspect_live', arguments: { op: 'actions_list', query: { search: 'co' } } },
    });
    assert.equal(listActRes.result.isError, false);
    assert.deepEqual(listActRes.result.structuredContent.items, [{ id: 'copy' }]);

    const actWithPageRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {
        name: 'doc_mutate',
        arguments: {
          op: 'act',
          expectedFileKey: 'LIVEKEY88',
          params: { page: 'Page 1', action: 'copy', settleMs: 10, screenshot: true },
        },
      },
    });
    assert.equal(actWithPageRes.result.isError, false, JSON.stringify(actWithPageRes.result));
    assert.ok(actWithPageRes.result.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'));

    const wpRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 43,
      method: 'tools/call',
      params: {
        name: 'wp_call',
        arguments: {
          expectedFileKey: 'LIVEKEY88',
          calls: [{ module: '101', path: 'doThing', args: [1] }],
        },
      },
    });
    assert.equal(wpRes.result.isError, false);
    assert.equal(wpRes.result.structuredContent.results[0].value, 99);

    const outShot = join(scratch, 'shot.png');
    const cdpRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 44,
      method: 'tools/call',
      params: {
        name: 'cdp_send',
        arguments: {
          method: 'Page.captureScreenshot',
          params: { format: 'png' },
          sessionId: 's-1',
          outFile: outShot,
          base64Field: 'data',
        },
      },
    });
    assert.equal(cdpRes.result.isError, false);
    assert.equal(existsSync(outShot), true);
    assert.deepEqual([...readFileSync(outShot)], [...Buffer.from('iVBORw0KGgo=', 'base64')]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('Multi-tab routing: concurrent fileKeys on one pipe route independently without detaching siblings', async () => {
  const routed = [];
  const sessions = [
    { targetId: 't-a', sessionId: 's-a', fileKey: 'FILEAAA11', url: 'https://www.figma.com/design/FILEAAA11/DocA' },
    { targetId: 't-b', sessionId: 's-b', fileKey: 'FILEBBB22', url: 'https://www.figma.com/design/FILEBBB22/DocB' },
  ];
  const multiPipe = {
    connected: () => true,
    mode: () => 'daemon',
    pid: () => 5001,
    listSessions: () => ({ activeTargetId: 't-b', sessions }),
    fileKey(opts) {
      if (opts?.fileKey) return opts.fileKey;
      if (opts?.targetId) return sessions.find((s) => s.targetId === opts.targetId)?.fileKey ?? null;
      return 'FILEBBB22';
    },
    targetUrl(opts) {
      if (opts?.targetId) return sessions.find((s) => s.targetId === opts.targetId)?.url ?? null;
      return sessions[1].url;
    },
    async evaluate(expr, opts = {}) {
      const targetId = typeof opts === 'object' ? opts.targetId : null;
      routed.push({ targetId, expr: expr.slice(0, 40) });
      if (expr.includes('typeof a.getNodeByIdAsync')) return { ok: true, result: { value: true } };
      if (expr.includes('createRectangle')) return { ok: true, result: { value: 'ok' } };
      if (expr.includes('window.__figmaPluginApi') && !expr.includes('window.__rtPayload') && !expr.includes('return "')) {
        return { ok: true, result: { value: 'bootstrapped' } };
      }
      return { ok: true, result: { value: { onTarget: targetId } } };
    },
    async close() {
      return { ok: true };
    },
  };

  const runtime = createMcpRuntime({
    initialPipe: multiPipe,
    initialFileKey: 'FILEBBB22',
    initialWritable: true,
    acquireLock: (fn, opts) => fn({ fenceEpoch: 0, ...opts }),
  });
  const handler = createMcpHandler({ runtime });

  const attachA = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 51,
    method: 'tools/call',
    params: { name: 'doc_session', arguments: { op: 'await_writable', doc: 'FILEAAA11', waitMs: 5000 } },
  });
  assert.equal(attachA.result.isError, false);

  const mutA = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 52,
    method: 'tools/call',
    params: { name: 'doc_mutate', arguments: { op: 'drive', expectedFileKey: 'FILEAAA11', params: { script: 'return "A";' } } },
  });
  const mutB = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 53,
    method: 'tools/call',
    params: { name: 'doc_mutate', arguments: { op: 'drive', expectedFileKey: 'FILEBBB22', params: { script: 'return "B";' } } },
  });
  assert.equal(mutA.result.isError, false);
  assert.equal(mutB.result.isError, false);
  assert.equal(mutA.result.structuredContent.value.onTarget, 't-a');
  assert.equal(mutB.result.structuredContent.value.onTarget, 't-b');

  const wrong = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 54,
    method: 'tools/call',
    params: { name: 'doc_mutate', arguments: { op: 'drive', expectedFileKey: 'FILECCC33', params: { script: 'return 1;' } } },
  });
  assert.equal(wrong.result.isError, true);
  assert.equal(wrong.result.structuredContent.code, 'TARGET_DRIFT');
});

test('Scoped locks: distinct instanceIds do not block each other in withFigmaLock', async () => {
  const lockDir = mkdtempSync(join(tmpdir(), 'fh-locks-'));
  try {
    let enteredSecondWhileFirstHeld = false;
    await withFigmaLock(
      async (meta1) => {
        assert.equal(existsSync(meta1.lockPath), true);
        assert.equal(meta1.lockPath, lockPathFor('web-1', lockDir));
        await withFigmaLock(
          async (meta2) => {
            enteredSecondWhileFirstHeld = true;
            assert.equal(existsSync(meta2.lockPath), true);
            assert.notEqual(meta1.lockPath, meta2.lockPath);
          },
          { instanceId: 'web-2', lockDir },
        );
      },
      { instanceId: 'web-1', lockDir },
    );
    assert.equal(enteredSecondWhileFirstHeld, true);
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test('Multi-instance Chromium Web pool: spawn_instance, open_tab, list_instances, cdp_send, and selective stop_instance via MCP', async () => {
  const exe = findDefaultChromiumExe();
  assert.ok(exe, 'Chrome or Edge executable required for MCP pool E2E test');

  const scratch = mkdtempSync(join(tmpdir(), 'fh-mcp-pool-'));
  const prevInstDir = process.env.FIGMA_HEADLESS_INSTANCES_DIR;
  process.env.FIGMA_HEADLESS_INSTANCES_DIR = join(scratch, 'instances');

  const server = http.createServer((req, res) => {
    const title = req.url?.replace(/^\//, '') || 'index';
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html><head><title>${title}</title></head><body><p>${title}</p></body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const runtime = createMcpRuntime({
    acquireLock: (fn, opts) => withFigmaLock(fn, { ...opts, lockDir: join(scratch, 'locks') }),
  });
  const handler = createMcpHandler({ runtime });

  try {
    const [s1, s2] = await Promise.all([
      handler.handleRequest({
        jsonrpc: '2.0',
        id: 60,
        method: 'tools/call',
        params: {
          name: 'doc_session',
          arguments: {
            op: 'spawn_instance',
            instanceId: 'mcp-web-1',
            engine: 'chromium',
            exe,
            doc: `${base}/mcp-one`,
            userDataDir: join(scratch, 'u1'),
          },
        },
      }),
      handler.handleRequest({
        jsonrpc: '2.0',
        id: 61,
        method: 'tools/call',
        params: {
          name: 'doc_session',
          arguments: {
            op: 'spawn_instance',
            instanceId: 'mcp-web-2',
            engine: 'chromium',
            exe,
            doc: `${base}/mcp-two`,
            userDataDir: join(scratch, 'u2'),
          },
        },
      }),
    ]);
    assert.equal(s1.result.isError, false, JSON.stringify(s1.result));
    assert.equal(s2.result.isError, false, JSON.stringify(s2.result));
    assert.notEqual(s1.result.structuredContent.port, s2.result.structuredContent.port);

    const openSecondTab = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 62,
      method: 'tools/call',
      params: {
        name: 'doc_session',
        arguments: { op: 'open_tab', instanceId: 'mcp-web-1', doc: `${base}/mcp-one-tab2` },
      },
    });
    assert.equal(openSecondTab.result.isError, false, JSON.stringify(openSecondTab.result));

    const listRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 63,
      method: 'tools/call',
      params: { name: 'inspect_live', arguments: { op: 'list_instances' } },
    });
    assert.equal(listRes.result.isError, false);
    assert.deepEqual(listRes.result.structuredContent.pool.map((x) => x.instanceId), ['mcp-web-1', 'mcp-web-2']);

    const evalTab2 = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 64,
      method: 'tools/call',
      params: {
        name: 'cdp_send',
        arguments: {
          instanceId: 'mcp-web-1',
          method: 'Runtime.evaluate',
          params: { expression: 'document.title', returnByValue: true },
        },
      },
    });
    assert.equal(evalTab2.result.isError, false);
    assert.equal(evalTab2.result.structuredContent.result.value, 'mcp-one-tab2');

    const stopOne = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 65,
      method: 'tools/call',
      params: { name: 'doc_session', arguments: { op: 'stop_instance', instanceId: 'mcp-web-1' } },
    });
    assert.equal(stopOne.result.isError, false);
    assert.equal(stopOne.result.structuredContent.mode, 'stopped');

    const evalTwo = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 66,
      method: 'tools/call',
      params: {
        name: 'cdp_send',
        arguments: {
          instanceId: 'mcp-web-2',
          method: 'Runtime.evaluate',
          params: { expression: 'document.title', returnByValue: true },
        },
      },
    });
    assert.equal(evalTwo.result.isError, false);
    assert.equal(evalTwo.result.structuredContent.result.value, 'mcp-two');
  } finally {
    await stopInstance('mcp-web-1').catch(() => {});
    await stopInstance('mcp-web-2').catch(() => {});
    await runtime.dispose().catch(() => {});
    await new Promise((r) => server.close(r));
    if (prevInstDir === undefined) delete process.env.FIGMA_HEADLESS_INSTANCES_DIR;
    else process.env.FIGMA_HEADLESS_INSTANCES_DIR = prevInstDir;
    await new Promise((r) => setTimeout(r, 400));
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        break;
      } catch (err) {
        if (err?.code !== 'EPERM' || attempt === 7) throw err;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }
});
