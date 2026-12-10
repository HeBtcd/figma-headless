import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  ensureInstance,
  findDefaultChromiumExe,
  isPidAlive,
  listInstances,
  openPipe,
  openSession,
  stopInstance,
} from '../src/cdp-pool/index.mjs';
import { createMcpRuntime } from '../src/mcp/interpreter.mjs';
import { parseToolCall } from '../src/mcp/parse.mjs';
import { createMcpHandler, runMcpStdio } from '../src/mcp/server.mjs';
import { evalOrThrow } from '../tools/activation.mjs';
import { withFigmaLock } from '../tools/figma-lock.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MCP_BIN = join(REPO_ROOT, 'bin', 'figma-mcp');

async function cleanDir(dir) {
  await new Promise((r) => setTimeout(r, 300));
  for (let i = 0; i < 20; i++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
      return;
    } catch (err) {
      if ((err?.code !== 'EPERM' && err?.code !== 'EBUSY') || i === 19) throw err;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

test('P0-5: tools/{act,call,drive}.mjs have isMain guards and orphaned CLIs are deleted', async () => {
  assert.equal(existsSync(join(REPO_ROOT, 'e2e.mjs')), false);
  assert.equal(existsSync(join(REPO_ROOT, 'tools', 'drive-fig.mjs')), false);

  const actMod = await import('../tools/act.mjs');
  const callMod = await import('../tools/call.mjs');
  await import('../tools/drive.mjs');

  assert.equal(actMod.resolveDownloadDirOption({ 'download-dir': 'out/dl' }), resolve('out/dl'));
  assert.equal(callMod.exitCodeForCallError(new Error('ambiguous module: 3 candidates')), 2);
  assert.equal(callMod.exitCodeForCallError(new Error('transport failed')), 3);
});

test('P0-2, P0-3, P0-4: real Chromium cdp_send honors sessionId & timeoutMs, attachTab tracks non-Playwright targets, evalOrThrow preserves JS errors', async () => {
  const exe = findDefaultChromiumExe();
  assert.ok(exe, 'Chrome or Edge executable required');

  const scratch = mkdtempSync(join(tmpdir(), 'fh-p0-234-'));
  const server = http.createServer((req, res) => {
    const title = req.url?.replace(/^\//, '') || 'home';
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  let pipe = null;
  try {
    pipe = await openPipe({
      exe,
      engine: 'chromium',
      url: `${base}/tab-one`,
      userDataDir: join(scratch, 'profile'),
    });

    const tabTwo = await pipe.openTab(`${base}/tab-two`, { activate: true });
    assert.equal(tabTwo.ok, true);
    const sessions = await pipe.listSessions();
    const tabOneSess = sessions.sessions.find((s) => s.url.includes('/tab-one'));
    assert.ok(tabOneSess);

    const runtime = createMcpRuntime({
      initialPipe: pipe,
      initialInstanceId: 'p0-cdp',
      acquireLock: (fn, opts) => withFigmaLock(fn, { ...opts, lockDir: join(scratch, 'locks') }),
    });
    const handler = createMcpHandler({ runtime });

    const bySessionRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'cdp_send',
        arguments: {
          sessionId: tabOneSess.sessionId,
          method: 'Runtime.evaluate',
          params: { expression: 'document.title', returnByValue: true },
        },
      },
    });
    assert.equal(bySessionRes.result.isError, false, JSON.stringify(bySessionRes.result));
    assert.equal(bySessionRes.result.structuredContent.result.value, 'tab-one');

    const rawAttach = await pipe.browser('Target.attachToTarget', { targetId: tabOneSess.targetId, flatten: true });
    assert.equal(rawAttach.ok, true);
    const byRawSessionRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'cdp_send',
        arguments: {
          sessionId: rawAttach.result.sessionId,
          method: 'Runtime.evaluate',
          params: { expression: 'location.pathname', returnByValue: true },
        },
      },
    });
    assert.equal(byRawSessionRes.result.isError, false);
    assert.equal(byRawSessionRes.result.structuredContent.result.value, '/tab-one');

    const timeoutRes = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'cdp_send',
        arguments: {
          method: 'Runtime.evaluate',
          params: { expression: 'new Promise(() => {})', awaitPromise: true },
          timeoutMs: 120,
        },
      },
    });
    assert.equal(timeoutRes.result.isError, true);
    assert.match(timeoutRes.result.structuredContent.message, /timeout/i);

    const isolatedCtx = await pipe.browser('Target.createBrowserContext');
    assert.equal(isolatedCtx.ok, true);
    const hiddenCreated = await pipe.browser('Target.createTarget', {
      url: `${base}/hidden-non-pw`,
      browserContextId: isolatedCtx.result.browserContextId,
    });
    assert.equal(hiddenCreated.ok, true);
    const hiddenId = hiddenCreated.result.targetId;

    const beforeSessions = await pipe.listSessions();
    assert.equal(beforeSessions.sessions.some((s) => s.targetId === hiddenId), false);

    const attached = await pipe.retarget(hiddenId);
    assert.equal(attached.ok, true, JSON.stringify(attached));
    const afterSessions = await pipe.listSessions();
    assert.equal(afterSessions.sessions.some((s) => s.targetId === hiddenId), true);
    let evalHidden = null;
    for (let i = 0; i < 20; i++) {
      evalHidden = await pipe.evaluate('document.title', 8000);
      assert.equal(evalHidden.ok, true, JSON.stringify(evalHidden));
      if (evalHidden.result.value === 'hidden-non-pw') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(evalHidden.result.value, 'hidden-non-pw');

    await assert.rejects(
      () => evalOrThrow(pipe, '(() => { throw new TypeError("boom-type-error"); })()', 5000),
      (err) => err instanceof TypeError && err.message.includes('boom-type-error'),
    );
    await assert.rejects(
      () => evalOrThrow(pipe, '(() => { throw new Error("ambiguous module: 2 candidates"); })()', 5000),
      (err) => err instanceof Error && err.message.includes('ambiguous module'),
    );
  } finally {
    if (pipe) await pipe.close().catch(() => {});
    await new Promise((r) => server.close(r));
    await cleanDir(scratch);
  }
});

test('P0-6: advertised options fail-closed/wire cleanly (cookiesPath, profileSource, port, takeOver, persistent, headless, SIGTERM/release)', async () => {
  const exe = findDefaultChromiumExe();
  assert.ok(exe, 'Chrome or Edge executable required');

  const scratch = mkdtempSync(join(tmpdir(), 'fh-p0-6-'));
  const prevInstDir = process.env.FIGMA_HEADLESS_INSTANCES_DIR;
  process.env.FIGMA_HEADLESS_INSTANCES_DIR = join(scratch, 'instances');

  const server = http.createServer((req, res) => {
    const title = req.url?.replace(/^\//, '') || 'root';
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html><head><title>${title}</title></head><body>${title}</body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port: httpPort } = server.address();
  const base = `http://127.0.0.1:${httpPort}`;

  const probePortServer = http.createServer();
  await new Promise((r) => probePortServer.listen(0, '127.0.0.1', r));
  const reservedPort = probePortServer.address().port;
  await new Promise((r) => probePortServer.close(r));

  let ephem = null;
  let cookiePipe = null;
  try {
    await assert.rejects(() => openPipe({ exe, engine: 'chromium', headless: 'bogus' }), /headless/i);
    await assert.rejects(() => openPipe({ exe, engine: 'figma-desktop', headless: true }), /headless/i);
    await assert.rejects(() => openPipe({ exe, engine: 'chromium', profileSource: join(scratch, 'missing-prof') }), /profileSource/i);
    await assert.rejects(() => openPipe({ exe, engine: 'chromium', cookiesPath: join(scratch, 'missing.json') }), /cookiesPath/i);
    await assert.rejects(() => openPipe({ exe, engine: 'figma-desktop', userDataDir: join(scratch, 'ignored-prof') }), /userDataDir/);
    await assert.rejects(() => openSession({ exe, engine: 'chromium', forcePipe: true, attachOnly: true }), /contradictory/);
    await assert.rejects(() => openSession({ exe, engine: 'chromium', attachOnly: true, takeOver: true }), /contradictory/);

    const srcProf = join(scratch, 'src-prof');
    mkdirSync(srcProf, { recursive: true });
    writeFileSync(join(srcProf, 'marker.txt'), 'copied-ok');
    const cookiesFile = join(scratch, 'cookies.json');
    writeFileSync(cookiesFile, JSON.stringify([{ name: 'fh_cookie', value: 'yes', url: base }]));

    const destProf = join(scratch, 'dest-prof');
    cookiePipe = await openPipe({
      exe,
      engine: 'chromium',
      url: `${base}/cookie-page`,
      userDataDir: destProf,
      profileSource: srcProf,
      cookiesPath: cookiesFile,
      headless: 'new',
    });
    assert.equal(readFileSync(join(destProf, 'marker.txt'), 'utf8'), 'copied-ok');
    const cookiesRes = await cookiePipe.cdp('Storage.getCookies', {});
    assert.equal(cookiesRes.ok, true);
    assert.equal(cookiesRes.result.cookies.some((c) => c.name === 'fh_cookie' && c.value === 'yes'), true);
    await cookiePipe.close();
    cookiePipe = null;

    ephem = await openSession({
      exe,
      engine: 'chromium',
      url: `${base}/ephemeral`,
      userDataDir: join(scratch, 'ephem-prof'),
      persistent: false,
    });
    assert.equal(ephem.mode(), 'pipe');
    await ephem.close();
    ephem = null;
    assert.equal(listInstances().length, 0);

    const first = await ensureInstance({
      instanceId: 'takeover-inst',
      engine: 'chromium',
      exe,
      port: reservedPort,
      url: `${base}/v1`,
      userDataDir: join(scratch, 'prof-1'),
    });
    assert.equal(first.ok, true);
    assert.equal(first.port, reservedPort);

    const replaced = await ensureInstance({
      instanceId: 'takeover-inst',
      engine: 'chromium',
      exe,
      takeOver: true,
      url: `${base}/v2`,
      userDataDir: join(scratch, 'prof-2'),
    });
    assert.equal(replaced.ok, true);
    assert.notEqual(replaced.browserPid, first.browserPid);
    assert.match(replaced.targetUrl, /\/v2$/);
    await stopInstance('takeover-inst');

    const mcpChild = spawn(process.execPath, [MCP_BIN], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        FIGMA_HEADLESS_INSTANCES_DIR: join(scratch, 'instances'),
        FIGMA_HEADLESS_LOCK_DIR: join(scratch, 'locks'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let spawnedBrowserPid = null;
    const errChunks = [];
    mcpChild.stderr.on('data', (d) => errChunks.push(d));
    try {
      const lines = [];
      mcpChild.stdout.on('data', (d) => {
        for (const line of d.toString('utf8').split(/\r?\n/)) {
          if (line.trim()) lines.push(JSON.parse(line));
        }
      });
      mcpChild.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'doc_session',
          arguments: {
            op: 'spawn_instance',
            instanceId: 'bin-cleanup',
            engine: 'chromium',
            exe,
            doc: `${base}/bin-doc`,
            userDataDir: join(scratch, 'bin-prof'),
          },
        },
      }) + '\n');
      const deadline = Date.now() + 25000;
      while (lines.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(lines.length, 1, Buffer.concat(errChunks).toString('utf8'));
      assert.equal(lines[0].result.isError, false);
      spawnedBrowserPid = lines[0].result.structuredContent.browserPid;
      assert.equal(isPidAlive(spawnedBrowserPid), true);
      mcpChild.stdin.end();
      await new Promise((r) => mcpChild.once('close', r));
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(isPidAlive(spawnedBrowserPid), true);
      assert.equal(listInstances().length, 1);
      await stopInstance('bin-cleanup');
      assert.equal(isPidAlive(spawnedBrowserPid), false);
      assert.equal(listInstances().length, 0);
    } finally {
      if (!mcpChild.killed) mcpChild.kill();
    }

    let stoppedByRelease = false;
    const fakeDaemonPipe = {
      mode: () => 'daemon',
      reused: () => false,
      connected: () => true,
      fileKey: () => 'REL123456',
      targetUrl: () => 'https://www.figma.com/design/REL123456/Doc',
      async listPages() {
        return { ok: true, pages: [{ targetId: 't1', type: 'page', url: 'https://www.figma.com/design/REL123456/Doc', title: 'Doc' }] };
      },
      async retarget() {
        return { ok: true, url: 'https://www.figma.com/design/REL123456/Doc' };
      },
      async evaluate(expr) {
        if (expr.includes('createRectangle')) return { ok: true, result: { value: 'ok' } };
        if (expr.includes('getNodeByIdAsync')) return { ok: true, result: { value: true } };
        return { ok: true, result: { value: 'already available' } };
      },
      async close() {},
    };
    const relRuntime = createMcpRuntime({
      openFigma: async () => fakeDaemonPipe,
      stopInstance: async () => {
        stoppedByRelease = true;
        return { ok: true, mode: 'stopped' };
      },
      acquireLock: (fn) => fn({ fenceEpoch: 0 }),
    });
    const relHandler = createMcpHandler({ runtime: relRuntime });
    const openRes = await relHandler.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'doc_session', arguments: { op: 'open', doc: 'REL123456', exe } },
    });
    assert.equal(openRes.result.isError, false);
    const relRes = await relHandler.handleRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'doc_session', arguments: { op: 'release' } },
    });
    assert.equal(relRes.result.isError, false);
    assert.equal(relRes.result.structuredContent.mode, 'detached');
    assert.equal(stoppedByRelease, false);
  } finally {
    if (cookiePipe) await cookiePipe.close().catch(() => {});
    if (ephem) await ephem.close().catch(() => {});
    await stopInstance('takeover-inst').catch(() => {});
    await stopInstance('bin-cleanup').catch(() => {});
    await new Promise((r) => server.close(r));
    if (prevInstDir === undefined) delete process.env.FIGMA_HEADLESS_INSTANCES_DIR;
    else process.env.FIGMA_HEADLESS_INSTANCES_DIR = prevInstDir;
    await cleanDir(scratch);
  }
});

test('system color scheme emulation follows OS for pooled browser targets', async () => {
  const exe = findDefaultChromiumExe();
  assert.ok(exe, 'Chrome or Edge executable required');

  let expected = null;
  if (process.platform === 'win32') {
    const res = spawnSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', '/v', 'AppsUseLightTheme'], { encoding: 'utf8' });
    const m = res.status === 0 ? /AppsUseLightTheme\s+REG_DWORD\s+(0x[01])/i.exec(res.stdout) : null;
    if (m) expected = m[1].toLowerCase() === '0x0';
  } else if (process.platform === 'darwin') {
    const res = spawnSync('defaults', ['read', '-g', 'AppleInterfaceStyle'], { encoding: 'utf8' });
    expected = res.status === 0 && /dark/i.test(res.stdout);
  }
  if (expected === null) return;

  const pipe = await openPipe({ exe, engine: 'chromium' });
  try {
    const dark = await evalOrThrow(pipe, `matchMedia('(prefers-color-scheme: dark)').matches`, 8000);
    const light = await evalOrThrow(pipe, `matchMedia('(prefers-color-scheme: light)').matches`, 8000);
    assert.equal(dark, expected);
    assert.equal(light, !expected);
  } finally {
    await pipe.close().catch(() => {});
  }
});

test('openFigma reuse of a live daemon opens the requested document in a new tab exactly once', async () => {
  const exe = findDefaultChromiumExe();
  assert.ok(exe, 'Chrome or Edge executable required');
  const { openFigma } = await import('../tools/cdp-pipe.mjs');

  const scratch = mkdtempSync(join(tmpdir(), 'fh-reuse-'));
  const prevInstDir = process.env.FIGMA_HEADLESS_INSTANCES_DIR;
  process.env.FIGMA_HEADLESS_INSTANCES_DIR = join(scratch, 'instances');

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body>doc</body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const tabUrls = async (pipe) => {
    const fact = await pipe.listPages();
    return (fact?.pages || []).map((p) => p.url);
  };

  try {
    const first = await openFigma({ exe, engine: 'chromium', url: `${base}/doc-a` });
    assert.equal(first.reused?.(), false);
    await first.close();

    const second = await openFigma({ exe, engine: 'chromium', url: `${base}/doc-b` });
    assert.equal(second.reused?.(), true);
    const urlsB = await tabUrls(second);
    assert.ok(urlsB.some((u) => u.includes('/doc-a')), `doc-a tab missing: ${urlsB}`);
    assert.ok(urlsB.some((u) => u.includes('/doc-b')), `doc-b tab was not opened on reuse: ${urlsB}`);
    await second.close();

    const third = await openFigma({ exe, engine: 'chromium', url: `${base}/doc-b` });
    const urlsC = await tabUrls(third);
    assert.equal(urlsC.filter((u) => u.includes('/doc-b')).length, 1, `doc-b duplicated: ${urlsC}`);
    await third.close();
  } finally {
    await stopInstance('chromium').catch(() => {});
    await new Promise((r) => server.close(r));
    if (prevInstDir === undefined) delete process.env.FIGMA_HEADLESS_INSTANCES_DIR;
    else process.env.FIGMA_HEADLESS_INSTANCES_DIR = prevInstDir;
    await cleanDir(scratch);
  }
});

test('P0-8: runMcpStdio dispatches concurrent requests without head-of-line blocking', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const responses = [];
  output.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (line.trim()) responses.push(JSON.parse(line));
    }
  });

  const fakeRuntime = {
    async executeTool(cmd) {
      if (cmd.instanceId === 'slow') {
        await new Promise((r) => setTimeout(r, 350));
      }
      return { content: [{ type: 'text', text: cmd.instanceId }], structuredContent: { instanceId: cmd.instanceId }, isError: false };
    },
    async readResource() {
      return { contents: [] };
    },
    async dispose() {},
  };

  const stdioDone = runMcpStdio({ input, output, runtime: fakeRuntime });
  input.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 'slow-1',
    method: 'tools/call',
    params: { name: 'inspect_live', arguments: { op: 'list_instances', instanceId: 'slow' } },
  }) + '\n');
  await new Promise((r) => setTimeout(r, 30));
  input.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 'fast-2',
    method: 'tools/call',
    params: { name: 'inspect_live', arguments: { op: 'list_instances', instanceId: 'fast' } },
  }) + '\n');
  input.end();
  await stdioDone;

  assert.deepEqual(responses.map((r) => r.id), ['fast-2', 'slow-1']);
});

test('P0-9: real cross-process withFigmaLock fenceEpoch preemption invalidates stale caller without mocks', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'fh-p0-9-'));
  const lockDir = join(scratch, 'locks');
  try {
    let mutCount = 0;
    const fakePipe = {
      connected: () => true,
      fileKey: () => 'FENCE1234',
      targetUrl: () => 'https://www.figma.com/design/FENCE1234/Fence',
      async evaluate(expr) {
        if (expr.includes('typeof a.getNodeByIdAsync')) return { ok: true, result: { value: true } };
        mutCount += 1;
        return { ok: true, result: { value: mutCount } };
      },
      async close() {},
    };

    const runtime = createMcpRuntime({
      initialPipe: fakePipe,
      initialInstanceId: 'fence-inst',
      initialFileKey: 'FENCE1234',
      initialWritable: true,
      acquireLock: (fn, opts) => withFigmaLock(fn, { ...opts, lockDir, timeoutMs: 5000 }),
    });
    const handler = createMcpHandler({ runtime });

    const r1 = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'doc_mutate',
        arguments: {
          op: 'drive',
          expectedFileKey: 'FENCE1234',
          fenceEpoch: 0,
          idempotencyKey: 'k-fence',
          params: { script: 'return 1;' },
        },
      },
    });
    assert.equal(r1.result.isError, false);
    assert.equal(r1.result.structuredContent.fenceEpoch, 0);

    const preemptScript = `
      import { withFigmaLock } from './tools/figma-lock.mjs';
      await withFigmaLock(async (meta) => {
        if (typeof meta.fenceEpoch !== 'number') throw new Error('missing fenceEpoch');
      }, { instanceId: 'fence-inst', lockDir: ${JSON.stringify(lockDir)}, timeoutMs: 5000 });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', preemptScript], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
      windowsHide: true,
    });
    const code = await new Promise((r) => child.once('close', r));
    assert.equal(code, 0);

    const stale = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'doc_mutate',
        arguments: {
          op: 'drive',
          expectedFileKey: 'FENCE1234',
          fenceEpoch: 0,
          idempotencyKey: 'k-fence',
          params: { script: 'return 1;' },
        },
      },
    });
    assert.equal(stale.result.isError, true);
    assert.equal(stale.result.structuredContent.code, 'STALE_FENCE_EPOCH');
    const newEpoch = stale.result.structuredContent.currentFenceEpoch;
    assert.ok(newEpoch >= 2);

    const replay = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'doc_mutate',
        arguments: {
          op: 'drive',
          expectedFileKey: 'FENCE1234',
          fenceEpoch: newEpoch,
          idempotencyKey: 'k-fence',
          params: { script: 'return 1;' },
        },
      },
    });
    assert.equal(replay.result.isError, false, JSON.stringify(replay.result));
    assert.equal(replay.result._meta.replayed, true);
  } finally {
    await cleanDir(scratch);
  }
});

test('P1 regressions: inspect_live readOnly, export_png renders 1..N, readResource limits, drive IIFE, parse/spec parity', async () => {
  const evalExprs = [];
  const pipe = {
    connected: () => true,
    fileKey: () => 'P1DOC1234',
    targetUrl: () => 'https://www.figma.com/design/P1DOC1234/P1',
    async evaluate(expr) {
      evalExprs.push(expr);
      if (expr.includes('typeof a.getNodeByIdAsync')) return { ok: true, result: { value: true } };
      if (expr.includes('exportAsync')) {
        return {
          ok: true,
          result: {
            value: {
              file: 'P1',
              page: 'Page 1',
              renders: [
                { id: '1:1', name: 'A', type: 'FRAME', w: 10, h: 10, png_b64: 'AAAA' },
                { id: '1:2', name: 'B', type: 'FRAME', w: 10, h: 10, png_b64: 'BBBB' },
                { id: '1:3', name: 'C', type: 'FRAME', w: 10, h: 10, png_b64: 'CCCC' },
              ],
            },
          },
        };
      }
      if (expr.includes('selection:p.selection')) {
        return {
          ok: true,
          result: {
            value: {
              file: 'P1',
              fileKey: 'P1DOC1234',
              page: { id: '0:1', name: 'Page 1' },
              pages: Array.from({ length: 10 }, (_, i) => ({ id: `0:${i + 1}`, name: `Page ${i + 1}` })),
              selection: [],
            },
          },
        };
      }
      return { ok: true, result: { value: 'ok' } };
    },
    async close() {},
  };

  const runtime = createMcpRuntime({
    inlineLimitChars: 60,
    initialPipe: pipe,
    initialFileKey: 'P1DOC1234',
    initialWritable: false,
    acquireLock: (fn) => fn({ fenceEpoch: 0 }),
  });
  const handler = createMcpHandler({ runtime });

  const sumRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'inspect_live', arguments: { op: 'doc_summary' } },
  });
  assert.equal(sumRes.result.isError, false, JSON.stringify(sumRes.result));
  assert.equal(evalExprs.some((e) => e.includes('createRectangle')), false);

  const exportRes = await handler.handleRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'inspect_live', arguments: { op: 'export_png' } },
  });
  assert.equal(exportRes.result.isError, false);
  const imgs = exportRes.result.content.filter((c) => c.type === 'image');
  assert.deepEqual(imgs.map((i) => i.data), ['AAAA', 'BBBB', 'CCCC']);

  const artLink = sumRes.result.content.find((c) => c.type === 'resource_link');
  assert.ok(artLink);
  for (const badQuery of ['?limit=-5', '?limit=0', '?offset=-1', '?limit=abc']) {
    const badRead = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: `${artLink.uri}${badQuery}` },
    });
    assert.ok(badRead.error, `expected error for ${badQuery}`);
    assert.equal(badRead.error.data.code, 'INVALID_RESOURCE_URI');
  }

  assert.equal(parseToolCall('doc_session', { op: 'spawn_instance', headless: 'bad' }).ok, false);
  assert.equal(parseToolCall('doc_session', { op: 'spawn_instance', takeOver: 'yes' }).ok, false);
  assert.equal(parseToolCall('doc_session', { op: 'spawn_instance', forcePipe: 1 }).ok, false);
  assert.equal(parseToolCall('doc_session', { op: 'spawn_instance', port: 70000 }).ok, false);
  assert.equal(parseToolCall('doc_session', { op: 'spawn_instance', exe: '' }).ok, false);
  assert.equal(parseToolCall('wp_call', {
    expectedFileKey: 'P1DOC1234',
    calls: [{ module: '1', path: 'x', extraProp: true }],
  }).ok, false);
  assert.equal(parseToolCall('wp_call', {
    expectedFileKey: 'P1DOC1234',
    calls: [{ msource: { source: 'abc', extra: 1 }, path: 'x' }],
  }).ok, false);
  assert.equal(parseToolCall('doc_mutate', {
    op: 'import_fig',
    expectedFileKey: 'import',
    params: { figPath: 'a.fig' },
  }).ok, true);

  const writableRuntime = createMcpRuntime({
    initialPipe: pipe,
    initialFileKey: 'P1DOC1234',
    initialWritable: true,
    acquireLock: (fn) => fn({ fenceEpoch: 0 }),
  });
  const wHandler = createMcpHandler({ runtime: writableRuntime });
  const driveRes = await wHandler.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'doc_mutate',
      arguments: {
        op: 'drive',
        expectedFileKey: 'P1DOC1234',
        params: { script: 'const msg = "__rtJob"; return msg;' },
      },
    },
  });
  assert.equal(driveRes.result.isError, false, JSON.stringify(driveRes.result));
  assert.match(evalExprs.at(-1), /^\(async function\(figma\)\{/);
});
