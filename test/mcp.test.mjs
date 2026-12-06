import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findDefaultChromiumExe } from '../tools/cdp-pipe.mjs';
import { LIVE_OPS, STATIC_OPS } from '../src/core/protocol.mjs';
import { createMcpRuntime } from '../src/mcp/interpreter.mjs';
import { parseToolCall } from '../src/mcp/parse.mjs';
import { createMcpHandler } from '../src/mcp/server.mjs';
import { CDP_CONTROL_OPS, LIVE_READ_OPS, MCP_TOOLS } from '../src/mcp/spec.mjs';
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
  let isWritable = writable;
  return {
    calls,
    setFileKey(k) {
      curKey = k;
      curUrl = `https://www.figma.com/design/${k}/OtherDoc`;
    },
    setConnected(v) {
      isConnected = v;
    },
    setWritable(v) {
      isWritable = v;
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
    async retarget() {
      return { ok: true, url: curUrl };
    },
    async browser(method, params) {
      calls.push({ kind: 'browser', method, params });
      return { ok: true, result: { targetInfos: [{ targetId: 'tab-1', type: 'page', url: curUrl }] } };
    },
    async cdp(method, params) {
      calls.push({ kind: 'cdp', method, params });
      if (method === 'Page.captureScreenshot') return { ok: true, result: { data: 'iVBORw0KGgo=' } };
      return { ok: true, result: { method, echoed: true } };
    },
    async evaluate(expr) {
      calls.push({ kind: 'evaluate', expr });
      if (expr.includes('window.__figmaPluginApi') && expr.includes('typeof a.getNodeByIdAsync')) {
        return { ok: true, result: { value: isWritable } };
      }
      if (expr.includes('window.__actCli2')) {
        if (expr.includes('actions: names.length')) return { ok: true, result: { value: { actions: 2, reused: false } } };
        return { ok: true, result: { value: { ret: null, threw: null } } };
      }
      if (expr.includes('window.__callCli')) {
        if (expr.includes('__callCli.summary')) return { ok: true, result: { value: { handles: 1 } } };
        if (expr.includes('typeof window.__callCli.call')) return { ok: true, result: { value: true } };
        return { ok: true, result: { value: [{ value: 99 }] } };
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

test('MCP surface keeps strict N=6 bijection over all STATIC_OPS and LIVE_OPS', () => {
  assert.equal(MCP_TOOLS.length, 6);
  const byName = Object.fromEntries(MCP_TOOLS.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName), [
    'inspect_static',
    'inspect_live',
    'doc_session',
    'doc_mutate',
    'wp_call',
    'cdp_control',
  ]);
  assert.equal(byName.inspect_static.annotations.readOnlyHint, true);
  assert.equal(byName.inspect_static.annotations.openWorldHint, false);
  assert.equal(byName.inspect_live.annotations.readOnlyHint, true);
  assert.equal(byName.doc_session.annotations.destructiveHint, false);
  assert.equal(byName.doc_mutate.annotations.destructiveHint, true);
  assert.equal(byName.wp_call.annotations.destructiveHint, true);
  assert.equal(byName.cdp_control.annotations.destructiveHint, true);

  for (const op of STATIC_OPS) {
    assert.ok(byName.inspect_static.inputSchema.properties.op.enum.includes(op), `missing static op ${op}`);
  }
  const coveredLive = new Set([...LIVE_READ_OPS, ...CDP_CONTROL_OPS]);
  for (const op of LIVE_OPS) {
    assert.ok(coveredLive.has(op), `missing live op ${op}`);
  }

  const parsedDiff = parseToolCall('inspect_static', {
    op: 'diff',
    source: { value: { x: 1 } },
    sourceB: { value: { x: 2 } },
  });
  assert.equal(parsedDiff.ok, true);
  assert.equal(parsedDiff.value.cliRequest.op, 'diff');
});

test('figma-mcp stdio subprocess handles initialize, static tools, lazy schema errors, and strict single-line stdout', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fh-mcp-e2e-'));
  try {
    const jsonA = join(scratch, 'a.json');
    const jsonB = join(scratch, 'b.json');
    writeFileSync(jsonA, '{"a":1,"b":2}\n');
    writeFileSync(jsonB, '{"a":1,"b":3}\n');

    const res = await runMcpSubprocess([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inspect_static', arguments: { op: 'diff', source: jsonA, sourceB: jsonB } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'inspect_static', arguments: { op: 'wasm.diff' } } },
      { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'figma://schema/wasm.diff' } },
    ]);

    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 5);
    const msgs = lines.map((l) => JSON.parse(l));

    assert.equal(msgs[0].result.protocolVersion, '2025-03-26');
    assert.equal(msgs[1].result.tools.length, 6);
    assert.equal(msgs[2].result.isError, false);
    assert.equal(msgs[2].result.structuredContent.equal, false);

    assert.equal(msgs[3].result.isError, true);
    assert.equal(msgs[3].result.structuredContent.opSchema.op, 'wasm.diff');

    const schemaJson = JSON.parse(msgs[4].result.contents[0].text);
    assert.equal(schemaJson.op, 'wasm.diff');
    assert.equal(schemaJson.variants.length, 4);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('Axiom A4: oversized responses offload to ArtifactStore resource_link and paginate via resources/read', async () => {
  const runtime = createMcpRuntime({ inlineLimitChars: 80 });
  const handler = createMcpHandler({ runtime });

  const big = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`key_${i}`, `val_${i}`]));
  const callRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'inspect_static', arguments: { op: 'diff', source: { value: big }, sourceB: { value: { ...big, key_0: 'changed' } } } },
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

test('Axiom A1: inspect_static completes immediately while live lock is blocked', async () => {
  let releaseLock;
  const blockedLock = new Promise((r) => {
    releaseLock = r;
  });
  const runtime = createMcpRuntime({
    acquireLock: async () => blockedLock,
  });
  const handler = createMcpHandler({ runtime });

  const res = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: { name: 'inspect_static', arguments: { op: 'hash', source: { value: { ok: true } } } },
  });
  assert.equal(res.result.isError, false);
  assert.equal(typeof res.result.structuredContent.sha256, 'string');
  releaseLock();
});

test('Axiom A2 & A3 & A5: fenceEpoch preemption, stage gates, target drift, pipe disconnect, and idempotency', async () => {
  const pipe = makeFakePipe({ fileKey: 'DOC111222', writable: true });
  let lockEpoch = 0;
  const runtime = createMcpRuntime({
    initialPipe: pipe,
    initialFileKey: 'DOC111222',
    initialWritable: true,
    enableTestHooks: true,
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
  const evalsAfterFirst = pipe.calls.filter((c) => c.kind === 'evaluate' && c.expr.includes('return 1;')).length;
  assert.equal(evalsAfterFirst, 1);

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
  assert.equal(runtime._test.getState().stage, 'Detached');
});

test('All remaining tools work cleanly: inspect_live (image), doc_mutate (act+screenshot & input), wp_call, cdp_control, and figma://actions pagination', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fh-mcp-act-'));
  try {
    const actionsPath = join(scratch, 'actions.json');
    writeFileSync(actionsPath, JSON.stringify({
      count: 3,
      actions: {
        copy: { handler: 'js', team: 'design', isEdit: false },
        paste: { handler: 'js', team: 'design', isEdit: true },
        'delete-selection': { handler: 'js', team: 'design', isEdit: true },
      },
    }));

    const pipe = makeFakePipe({ fileKey: 'LIVEKEY88', writable: true });
    const runtime = createMcpRuntime({
      initialPipe: pipe,
      initialFileKey: 'LIVEKEY88',
      initialWritable: true,
      actionsPath,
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

    const actRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {
        name: 'doc_mutate',
        arguments: {
          op: 'act',
          expectedFileKey: 'LIVEKEY88',
          params: { action: 'copy', settleMs: 10, screenshot: true },
        },
      },
    });
    assert.equal(actRes.result.isError, false);
    assert.ok(actRes.result.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'));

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

    const cdpRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 44,
      method: 'tools/call',
      params: {
        name: 'cdp_control',
        arguments: { op: 'cdp.send', method: 'Browser.getVersion', params: {} },
      },
    });
    assert.equal(cdpRes.result.isError, false);
    assert.equal(cdpRes.result.structuredContent.echoed, true);

    const actPage = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 45,
      method: 'resources/read',
      params: { uri: 'figma://actions?query=e&cursor=0&limit=1' },
    });
    const parsedActions = JSON.parse(actPage.result.contents[0].text);
    assert.equal(parsedActions.total, 2);
    assert.equal(parsedActions.nextCursor, '1');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('Multi-tab routing (A): concurrent fileKeys on one pipe route independently without detaching siblings', async () => {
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

test('Scoped locks (B): distinct instanceIds do not block each other in withFigmaLock', async () => {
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

test('Multi-instance Chromium Web pool (B+C): spawn_instance, open_tab, list_instances, cdp_control, and selective stop_instance via MCP', async () => {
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
        name: 'cdp_control',
        arguments: {
          op: 'cdp.send',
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
        name: 'cdp_control',
        arguments: {
          op: 'cdp.send',
          instanceId: 'mcp-web-2',
          method: 'Runtime.evaluate',
          params: { expression: 'document.title', returnByValue: true },
        },
      },
    });
    assert.equal(evalTwo.result.isError, false);
    assert.equal(evalTwo.result.structuredContent.result.value, 'mcp-two');
  } finally {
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
