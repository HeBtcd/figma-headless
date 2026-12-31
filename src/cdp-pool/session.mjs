import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { WebSocket } from 'ws';
import { killProcessTree, openPipeWsBridge } from './pipe-ws-bridge.mjs';
import {
  findDefaultChromiumExe,
  instancesRootDir,
  isPidAlive,
  readInstanceRecord,
  removeInstanceRecord,
  sanitizeInstanceId,
  writeInstanceRecord,
} from './registry.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DAEMON_ENTRY = join(HERE, 'daemon.mjs');

function defaultKeyFromOpts(opts) {
  return opts?.targetKey ?? opts?.fileKey ?? opts?.key ?? null;
}

function withTimeout(promise, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`CDP timeout: ${label} (${timeoutMs}ms)`)), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function createWsCdpClient(wsUrl) {
  let ws = null;
  let connectPromise = null;
  let nextId = 1;
  let closed = false;
  const pending = new Map();

  function failAll(message) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve({ ok: false, error: { message } });
    }
  }

  function ensureOpen() {
    if (closed) return Promise.reject(new Error('CDP WebSocket client closed'));
    if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws);
    if (connectPromise) return connectPromise;
    connectPromise = new Promise((resolveConn, rejectConn) => {
      const sock = new WebSocket(wsUrl);
      const onError = (err) => {
        sock.removeListener('open', onOpen);
        connectPromise = null;
        const msg = err?.message || String(err);
        failAll(msg);
        rejectConn(new Error(msg));
      };
      const onOpen = () => {
        sock.removeListener('error', onError);
        ws = sock;
        connectPromise = null;
        sock.on('message', (data) => {
          let msg;
          try {
            msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
          } catch {
            return;
          }
          if (msg?.id !== undefined && pending.has(msg.id)) {
            const entry = pending.get(msg.id);
            pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) entry.resolve({ ok: false, error: msg.error });
            else entry.resolve({ ok: true, result: msg.result ?? {} });
          }
        });
        sock.on('close', () => {
          ws = null;
          failAll('CDP WebSocket closed');
        });
        sock.on('error', (err) => {
          failAll(err?.message || String(err));
        });
        resolveConn(sock);
      };
      sock.once('error', onError);
      sock.once('open', onOpen);
    });
    return connectPromise;
  }

  async function send(method, params = {}, sessionId = null, timeoutMs = 10000) {
    let sock;
    try {
      sock = await ensureOpen();
    } catch (err) {
      return { ok: false, error: { message: err?.message || String(err) } };
    }
    const id = nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolveRpc) => {
      let settled = false;
      const settle = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pending.delete(id);
        resolveRpc(val);
      };
      const timer = setTimeout(() => {
        settle({ ok: false, error: { message: `CDP timeout: ${method} (${timeoutMs}ms)` } });
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve: settle, timer });
      try {
        sock.send(JSON.stringify(payload), (err) => {
          if (err) settle({ ok: false, error: { message: err?.message || String(err) } });
        });
      } catch (err) {
        settle({ ok: false, error: { message: err?.message || String(err) } });
      }
    });
  }

  async function sendOrThrow(method, params = {}, sessionId = null, timeoutMs = 10000) {
    const res = await send(method, params, sessionId, timeoutMs);
    if (!res.ok) throw new Error(res.error?.message || `${method} failed`);
    return res.result;
  }

  async function close() {
    closed = true;
    failAll('CDP WebSocket client closed');
    if (ws) {
      try { ws.close(); } catch {}
      ws = null;
    }
  }

  return { send, sendOrThrow, close };
}

function validateAndLoadCookies(cookiesPath) {
  if (cookiesPath === undefined || cookiesPath === null) return null;
  if (typeof cookiesPath !== 'string' || !cookiesPath) {
    throw new TypeError('cookiesPath must be a non-empty string');
  }
  if (!existsSync(cookiesPath)) {
    throw new Error(`cookiesPath file not found: ${cookiesPath}`);
  }
  const parsed = JSON.parse(readFileSync(cookiesPath, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error(`cookiesPath must contain a JSON array: ${cookiesPath}`);
  }
  return parsed;
}

function prepareLaunchConfig(opts, { engine, instanceId, defaultUserDataDir }) {
  if (opts.port !== undefined && opts.port !== null) {
    if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
      throw new RangeError(`port must be an integer 0..65535, got ${opts.port}`);
    }
  }
  if (opts.headless !== undefined && opts.headless !== null) {
    const validHeadless = typeof opts.headless === 'boolean' || opts.headless === 'new' || opts.headless === 'none';
    if (!validHeadless) {
      throw new TypeError(`headless must be a boolean, "new", or "none", got ${JSON.stringify(opts.headless)}`);
    }
  }
  if (engine === 'figma-desktop' && (opts.headless === true || opts.headless === 'new')) {
    throw new Error('headless mode is not supported for engine "figma-desktop"');
  }
  if (opts.userDataDir !== undefined && opts.userDataDir !== null && engine !== 'chromium') {
    throw new Error('userDataDir is only supported for engine "chromium"');
  }
  if (opts.profileSource !== undefined && opts.profileSource !== null) {
    if (engine !== 'chromium') {
      throw new Error('profileSource is only supported for engine "chromium"');
    }
    if (typeof opts.profileSource !== 'string' || !opts.profileSource) {
      throw new TypeError('profileSource must be a non-empty string');
    }
    if (!existsSync(opts.profileSource) || !statSync(opts.profileSource).isDirectory()) {
      throw new Error(`profileSource directory not found: ${opts.profileSource}`);
    }
  }
  let cookies;
  if (opts.cookies !== undefined && opts.cookies !== null) {
    if (opts.cookiesPath !== undefined && opts.cookiesPath !== null) {
      throw new Error('cookies and cookiesPath are mutually exclusive');
    }
    if (!Array.isArray(opts.cookies)) {
      throw new TypeError('cookies must be an array');
    }
    cookies = opts.cookies;
  } else {
    cookies = validateAndLoadCookies(opts.cookiesPath);
  }

  const args = ['--remote-debugging-pipe'];
  let windowsHide = Boolean(opts.windowsHide);
  if (engine === 'chromium') {
    const dir = opts.userDataDir || defaultUserDataDir;
    mkdirSync(dir, { recursive: true });
    if (opts.profileSource) {
      cpSync(opts.profileSource, dir, {
        recursive: true,
        force: true,
        filter: (src) => !/(?:^|[\\/])Singleton(?:Lock|Cookie|Socket)$/i.test(src),
      });
    }
    const wantsHeadless = opts.headless === undefined || opts.headless === null
      ? true
      : (opts.headless === true || opts.headless === 'new');
    if (wantsHeadless) args.push('--headless=new');
    if (opts.windowsHide === undefined) windowsHide = wantsHeadless;
    if (opts.gpu !== true) args.push('--disable-gpu');
    args.push(
      '--disable-crash-reporter',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${dir}`,
    );
  }
  const launchUrl = opts.url ? (opts.transformLaunchUrl ? opts.transformLaunchUrl(opts.url) : opts.url) : null;
  if (launchUrl) args.push(launchUrl);

  return {
    args,
    port: opts.port ?? 0,
    windowsHide,
    cookies,
  };
}

function httpRequestJson(url, { method = 'GET', timeoutMs = 2000 } = {}) {
  return new Promise((resolveReq) => {
    const req = http.request(url, { method, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          resolveReq({ ok: false, status: res.statusCode, text });
          return;
        }
        try {
          resolveReq({ ok: true, data: JSON.parse(text) });
        } catch (err) {
          resolveReq({ ok: false, error: err?.message || 'invalid json' });
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (err) => {
      resolveReq({ ok: false, error: err?.message || String(err) });
    });
    req.end();
  });
}

async function buildPlaywrightPipeApi({
  browser,
  wsEndpoint = null,
  mode = 'pipe',
  pid = null,
  instanceId = 'default',
  engine = 'chromium',
  reused = false,
  keyFromUrl = () => null,
  keyFromOpts = defaultKeyFromOpts,
  onClose = null,
}) {
  const browserSession = await browser.newBrowserCDPSession();
  const targetSessions = new Map();
  let wsClient = null;
  let activeTargetId = null;
  let closed = false;

  function ensureWsClient() {
    if (!wsEndpoint) return null;
    if (!wsClient) wsClient = createWsCdpClient(wsEndpoint);
    return wsClient;
  }

  async function syncTargets() {
    const pages = browser.contexts().flatMap((c) => c.pages());
    for (const page of pages) {
      let existing = null;
      for (const entry of targetSessions.values()) {
        if (entry.page === page) {
          existing = entry;
          break;
        }
      }
      if (existing) {
        existing.url = page.url();
        existing.targetKey = keyFromUrl(existing.url);
        continue;
      }
      const cdpSession = await page.context().newCDPSession(page);
      const infoRes = await cdpSession.send('Target.getTargetInfo').catch(() => null);
      const targetId = infoRes?.targetInfo?.targetId;
      if (!targetId) continue;
      const url = infoRes?.targetInfo?.url || page.url() || '';
      targetSessions.set(targetId, {
        targetId,
        sessionId: cdpSession._guid || targetId,
        page,
        cdpSession,
        type: infoRes?.targetInfo?.type || 'page',
        url,
        targetKey: keyFromUrl(url),
      });
      page.once('close', () => {
        targetSessions.delete(targetId);
        if (activeTargetId === targetId) {
          activeTargetId = targetSessions.keys().next().value ?? null;
        }
      });
      if (!activeTargetId) activeTargetId = targetId;
    }

    const hasRawTargets = [...targetSessions.values()].some((s) => !s.page);
    if (hasRawTargets) {
      const targetsRes = await browserSession.send('Target.getTargets').catch(() => null);
      const byId = new Map((targetsRes?.targetInfos || []).map((t) => [t.targetId, t]));
      for (const [tid, entry] of targetSessions) {
        if (entry.page) continue;
        const info = byId.get(tid);
        if (!info) {
          targetSessions.delete(tid);
          if (activeTargetId === tid) activeTargetId = targetSessions.keys().next().value ?? null;
        } else {
          entry.url = info.url || entry.url;
          entry.targetKey = keyFromUrl(entry.url);
        }
      }
    }

    if (!activeTargetId && targetSessions.size > 0) {
      activeTargetId = targetSessions.keys().next().value;
    }
  }

  await syncTargets();

  async function resolveTarget(opts = null) {
    await syncTargets();
    const wantedKey = keyFromOpts(opts);
    if (wantedKey) {
      for (const entry of targetSessions.values()) {
        if (entry.targetKey === wantedKey) return entry;
      }
      return null;
    }
    if (opts?.sessionId) {
      for (const entry of targetSessions.values()) {
        if (entry.sessionId === opts.sessionId) return entry;
      }
      return null;
    }
    if (opts?.targetId) {
      return targetSessions.get(opts.targetId) ?? null;
    }
    if (activeTargetId && targetSessions.has(activeTargetId)) {
      return targetSessions.get(activeTargetId);
    }
    return targetSessions.values().next().value ?? null;
  }

  function readTargetUrl(opts = null) {
    const wantedKey = keyFromOpts(opts);
    if (wantedKey) {
      for (const s of targetSessions.values()) if (s.targetKey === wantedKey) return s.page?.url?.() || s.url;
    }
    if (opts?.targetId && targetSessions.has(opts.targetId)) {
      const s = targetSessions.get(opts.targetId);
      return s.page?.url?.() || s.url;
    }
    const cur = activeTargetId ? targetSessions.get(activeTargetId) : targetSessions.values().next().value;
    return cur ? (cur.page?.url?.() || cur.url) : null;
  }

  return {
    mode: () => mode,
    pid: () => pid,
    instanceId: () => instanceId,
    engine: () => engine,
    reused: () => Boolean(reused),
    connected: () => !closed && browser.isConnected(),
    targetUrl: readTargetUrl,
    targetKey: (opts = null) => keyFromUrl(readTargetUrl(opts)),
    fileKey: (opts = null) => keyFromUrl(readTargetUrl(opts)),
    async listPages() {
      const res = await browserSession.send('Target.getTargets');
      return {
        ok: true,
        pages: (res?.targetInfos || []).map((t) => ({
          targetId: t.targetId,
          type: t.type,
          url: t.url || '',
          title: t.title || '',
        })),
      };
    },
    async listSessions() {
      await syncTargets();
      return {
        ok: true,
        activeTargetId,
        sessions: [...targetSessions.values()].map((s) => ({
          targetId: s.targetId,
          sessionId: s.sessionId,
          type: s.type,
          url: s.page?.url?.() || s.url,
          targetKey: keyFromUrl(s.page?.url?.() || s.url),
        })),
      };
    },
    async attachTab(targetId = null, tabOpts = {}) {
      await syncTargets();
      let tid = targetId || activeTargetId;
      if (!tid) {
        tid = targetSessions.keys().next().value ?? null;
      }
      if (tid && targetSessions.has(tid)) {
        activeTargetId = tid;
        if (tabOpts.activate === true) {
          await browserSession.send('Target.activateTarget', { targetId: tid });
        }
        const rec = targetSessions.get(tid);
        const url = rec.page?.url?.() || rec.url;
        return { ok: true, targetId: tid, sessionId: rec.sessionId, url, targetKey: keyFromUrl(url) };
      }
      if (tid) {
        const ws = ensureWsClient();
        if (!ws) {
          return { ok: false, error: { message: `Cannot attach non-Playwright target ${tid} without wsEndpoint` } };
        }
        const att = await ws.send('Target.attachToTarget', { targetId: tid, flatten: true }, null, 8000);
        if (!att.ok || !att.result?.sessionId) {
          return { ok: false, error: { message: att.error?.message || `Target not found: ${tid}` } };
        }
        const sessionId = att.result.sessionId;
        const info = (await this.listPages()).pages?.find((p) => p.targetId === tid);
        const url = info?.url || '';
        const rawSession = {
          send: (method, params = {}, timeoutMs = 10000) => ws.sendOrThrow(method, params, sessionId, timeoutMs),
          detach: () => ws.send('Target.detachFromTarget', { sessionId }, null, 2000).catch(() => {}),
        };
        targetSessions.set(tid, {
          targetId: tid,
          sessionId,
          page: null,
          cdpSession: rawSession,
          type: info?.type || 'page',
          url,
          targetKey: keyFromUrl(url),
        });
        activeTargetId = tid;
        if (tabOpts.activate === true) {
          await browserSession.send('Target.activateTarget', { targetId: tid });
        }
        return { ok: true, targetId: tid, sessionId, url, targetKey: keyFromUrl(url) };
      }
      return { ok: false, error: { message: 'no target to attach' } };
    },
    async retarget(targetId = null, tabOpts = {}) {
      return this.attachTab(targetId, tabOpts);
    },
    async openTab(url, tabOpts = {}) {
      const ctx = browser.contexts()[0] || await browser.newContext();
      const page = await ctx.newPage();
      if (url) {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
      }
      await syncTargets();
      let entry = null;
      for (const s of targetSessions.values()) {
        if (s.page === page) {
          entry = s;
          break;
        }
      }
      if (!entry) return { ok: false, error: { message: 'failed to track newly opened Playwright page' } };
      activeTargetId = entry.targetId;
      if (tabOpts.activate === true) {
        await browserSession.send('Target.activateTarget', { targetId: entry.targetId });
      }
      const finalUrl = page.url();
      return {
        ok: true,
        targetId: entry.targetId,
        sessionId: entry.sessionId,
        url: finalUrl,
        targetKey: keyFromUrl(finalUrl),
      };
    },
    async browser(method, params = {}, optsOrTimeout = {}) {
      const timeoutMs = typeof optsOrTimeout === 'number' ? optsOrTimeout : (optsOrTimeout?.timeoutMs ?? 10000);
      if (wsEndpoint && (method === 'Target.attachToTarget' || method === 'Target.detachFromTarget')) {
        return ensureWsClient().send(method, params, null, timeoutMs);
      }
      try {
        const result = await withTimeout(browserSession.send(method, params), timeoutMs, method);
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: { message: err?.message || String(err) } };
      }
    },
    async cdp(method, params = {}, optsOrTimeout = {}) {
      const optObj = typeof optsOrTimeout === 'object' && optsOrTimeout ? optsOrTimeout : {};
      const timeoutMs = typeof optsOrTimeout === 'number' ? optsOrTimeout : (optObj.timeoutMs ?? 10000);
      if (optObj.sessionId) {
        await syncTargets();
        const matched = await resolveTarget({ sessionId: optObj.sessionId });
        if (matched) {
          try {
            const result = await withTimeout(matched.cdpSession.send(method, params, timeoutMs), timeoutMs, method);
            return { ok: true, result };
          } catch (err) {
            return { ok: false, error: { message: err?.message || String(err) } };
          }
        }
        const ws = ensureWsClient();
        if (ws) {
          return ws.send(method, params, optObj.sessionId, timeoutMs);
        }
        return { ok: false, error: { message: `Unknown sessionId: ${optObj.sessionId}` } };
      }
      if (wsEndpoint && (method === 'Target.attachToTarget' || method === 'Target.detachFromTarget')) {
        return ensureWsClient().send(method, params, null, timeoutMs);
      }
      const rec = await resolveTarget(optObj);
      if (!rec) {
        return {
          ok: false,
          error: { message: optObj.targetId ? `Target not found: ${optObj.targetId}` : 'no active CDP target' },
        };
      }
      try {
        const result = await withTimeout(rec.cdpSession.send(method, params, timeoutMs), timeoutMs, method);
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: { message: err?.message || String(err) } };
      }
    },
    async evaluate(expression, optsOrTimeout = {}) {
      const optObj = typeof optsOrTimeout === 'object' && optsOrTimeout ? optsOrTimeout : {};
      const timeoutMs = typeof optsOrTimeout === 'number' ? optsOrTimeout : (optObj.timeoutMs ?? 60000);
      const rec = await resolveTarget(optObj);
      if (!rec) return { ok: false, error: { message: 'no active page target' } };
      try {
        const res = await withTimeout(
          rec.cdpSession.send(
            'Runtime.evaluate',
            { expression, awaitPromise: true, returnByValue: true },
            timeoutMs,
          ),
          timeoutMs,
          'Runtime.evaluate',
        );
        if (res?.exceptionDetails) {
          return {
            ok: false,
            error: {
              message: res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate threw',
              details: res.exceptionDetails,
            },
          };
        }
        return { ok: true, result: res?.result ?? {} };
      } catch (err) {
        return { ok: false, error: { message: err?.message || String(err) } };
      }
    },
    async pageEnable(opts = {}) {
      return this.cdp('Page.enable', {}, opts);
    },
    async screenshot(opts = {}) {
      const r = await this.cdp('Page.captureScreenshot', { format: 'png' }, opts);
      return r.ok ? { ok: true, data: r.result?.data } : r;
    },
    async dropFiles(x, y, files, opts = {}) {
      const data = { items: [], files, dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        const r = await this.cdp('Input.dispatchDragEvent', { type, x, y, data }, opts);
        if (!r?.ok) return r;
        await sleep(200);
      }
      return { ok: true, x, y, files };
    },
    async interceptFileChooser(handler, opts = {}) {
      const rec = await resolveTarget(opts);
      if (!rec?.page) return { ok: false, error: { message: 'no active page target' } };
      rec.page.once('filechooser', async (chooser) => {
        const files = await handler({ mode: chooser.isMultiple() ? 'selectMultiple' : 'selectSingle' });
        if (Array.isArray(files) && files.length > 0) {
          await chooser.setFiles(files);
        }
      });
      return { ok: true };
    },
    async getCookies({ urls } = {}) {
      try {
        if (Array.isArray(urls) && urls.length > 0) {
          const r = await this.cdp('Network.getCookies', { urls });
          if (!r?.ok) return r;
          return { ok: true, cookies: Array.isArray(r.result?.cookies) ? r.result.cookies : [] };
        }
        const res = await withTimeout(browserSession.send('Storage.getCookies'), 5000, 'Storage.getCookies');
        return { ok: true, cookies: Array.isArray(res?.cookies) ? res.cookies : [] };
      } catch (err) {
        return { ok: false, error: { message: err?.message || String(err) } };
      }
    },
    async getMetrics(opts = {}) {
      try {
        const rec = await resolveTarget(opts);
        if (!rec) return { ok: false, error: { message: 'no active page target' } };
        await withTimeout(rec.cdpSession.send('Performance.enable'), 5000, 'Performance.enable').catch(() => {});
        const res = await withTimeout(rec.cdpSession.send('Performance.getMetrics'), 5000, 'Performance.getMetrics');
        const raw = {};
        for (const m of res?.metrics || []) {
          raw[m.name] = m.value;
        }
        return {
          ok: true,
          jsHeapUsedMB: Number.isFinite(raw.JSHeapUsedSize) ? Math.round((raw.JSHeapUsedSize / (1024 * 1024)) * 100) / 100 : null,
          jsHeapTotalMB: Number.isFinite(raw.JSHeapTotalSize) ? Math.round((raw.JSHeapTotalSize / (1024 * 1024)) * 100) / 100 : null,
          nodes: raw.Nodes ?? null,
          documents: raw.Documents ?? null,
          raw,
        };
      } catch (err) {
        return { ok: false, error: { message: err?.message || String(err) } };
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      if (wsClient) await wsClient.close().catch(() => {});
      await browserSession.detach().catch(() => {});
      if (typeof onClose === 'function') await onClose();
    },
  };
}

export async function openPipe(opts = {}) {
  const engine = opts.engine || 'chromium';
  const findExe = opts.findExe || findDefaultChromiumExe;
  const exe = opts.exe || findExe();
  if (!exe) {
    throw new Error(`Executable not found for engine "${engine}"`);
  }
  const instanceId = sanitizeInstanceId(opts.instanceId || 'default');
  const defaultUserDataDir = join(tmpdir(), `fh-pipe-${instanceId}-${process.pid}`);
  const launch = prepareLaunchConfig(opts, { engine, instanceId, defaultUserDataDir });

  if (typeof opts.onBeforeLaunch === 'function') {
    await opts.onBeforeLaunch();
  }

  const bridge = await openPipeWsBridge({
    exe,
    args: launch.args,
    env: opts.env,
    port: launch.port,
    windowsHide: launch.windowsHide,
  });
  try {
    if (launch.cookies && launch.cookies.length > 0) {
      const cookieRes = await bridge.sendRaw('Storage.setCookies', { cookies: launch.cookies }, 5000);
      if (!cookieRes.ok) {
        throw new Error(cookieRes.error?.message || 'Storage.setCookies failed');
      }
    }
    const browser = await chromium.connectOverCDP(bridge.httpEndpoint, { timeout: opts.timeoutMs ?? 20000, noDefaults: true });
    return await buildPlaywrightPipeApi({
      browser,
      wsEndpoint: bridge.wsEndpoint,
      mode: 'pipe',
      pid: bridge.pid,
      instanceId,
      engine,
      keyFromUrl: opts.keyFromUrl || (() => null),
      keyFromOpts: opts.keyFromOpts || defaultKeyFromOpts,
      onClose: async () => {
        await browser.close().catch(() => {});
        await bridge.close();
      },
    });
  } catch (err) {
    await bridge.close().catch(() => {});
    throw err;
  }
}

export async function probeInstance({
  host = '127.0.0.1',
  port = null,
  instanceId = 'default',
  rootDir = null,
  expectedService = null,
  timeoutMs = 2000,
} = {}) {
  let targetPort = port;
  let rec = null;
  if (!targetPort) {
    rec = readInstanceRecord(instanceId, rootDir);
    targetPort = rec?.port ?? null;
  }
  if (!targetPort) return { ok: false, error: { message: `No running daemon record for "${instanceId}"` } };

  const res = await httpRequestJson(`http://${host}:${targetPort}/health`, { timeoutMs });
  if (!res.ok) return { ok: false, error: { message: res.error || `HTTP ${res.status}` } };
  if (expectedService && res.data?.service && res.data.service !== expectedService) {
    return { ok: false, error: { message: `Service mismatch: expected ${expectedService}, got ${res.data.service}` } };
  }
  return {
    ok: true,
    host,
    port: targetPort,
    ...res.data,
  };
}

export async function ensureInstance(opts = {}) {
  const instanceId = sanitizeInstanceId(opts.instanceId || 'default');
  const rootDir = instancesRootDir(opts.rootDir ?? null);
  const host = opts.host || '127.0.0.1';
  const engine = opts.engine || 'chromium';

  if (opts.takeOver) {
    await stopInstance({ instanceId, rootDir, host, port: opts.port || null }).catch(() => {});
  }

  const existing = await probeInstance({
    host,
    port: opts.port || null,
    instanceId,
    rootDir,
    expectedService: opts.expectedService || null,
  });
  if (existing.ok) {
    return { ...existing, mode: 'daemon', reused: true, instanceId };
  }
  if (opts.port && opts.port > 0) {
    const portBusy = await httpRequestJson(`http://${host}:${opts.port}/health`, { timeoutMs: 800 });
    if (portBusy.status !== undefined || (portBusy.error && !/ECONNREFUSED|timeout/i.test(portBusy.error))) {
      return { ok: false, error: { message: `Requested port ${opts.port} is unavailable (${portBusy.error || `HTTP ${portBusy.status}`})` } };
    }
  }

  const findExe = opts.findExe || findDefaultChromiumExe;
  const exe = opts.exe || findExe();
  if (!exe || !existsSync(exe)) {
    return { ok: false, error: { message: `Executable not found for engine "${engine}"` } };
  }

  let launch;
  try {
    launch = prepareLaunchConfig(opts, {
      engine,
      instanceId,
      defaultUserDataDir: join(rootDir, `profile-${instanceId}`),
    });
  } catch (err) {
    return { ok: false, error: { message: err?.message || String(err) } };
  }

  if (typeof opts.onBeforeLaunch === 'function') {
    await opts.onBeforeLaunch();
  }

  const cfg = {
    instanceId,
    serviceName: opts.serviceName || 'cdp-pool-daemon',
    engine,
    exe,
    args: launch.args,
    port: launch.port,
    cookies: launch.cookies,
    rootDir,
    windowsHide: launch.windowsHide,
  };

  const child = spawn(process.execPath, [DAEMON_ENTRY], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      FH_DAEMON_CONFIG_B64: Buffer.from(JSON.stringify(cfg), 'utf8').toString('base64'),
    },
  });
  child.unref();

  const deadline = Date.now() + (opts.timeoutMs ?? 20000);
  while (Date.now() < deadline) {
    if (!isPidAlive(child.pid)) {
      removeInstanceRecord(instanceId, rootDir);
      return { ok: false, error: { message: `Daemon process exited before becoming ready for "${instanceId}"` } };
    }
    const rec = readInstanceRecord(instanceId, rootDir);
    if (rec?.port) {
      const probed = await probeInstance({ host, port: rec.port, instanceId, rootDir, timeoutMs: 1500 });
      if (probed.ok) {
        if (!opts.url || engine !== 'chromium' || (probed.targetUrl && probed.targetUrl !== 'about:blank')) {
          return {
            ok: true,
            mode: 'daemon',
            reused: false,
            instanceId,
            host,
            port: rec.port,
            daemonPid: probed.daemonPid ?? rec.daemonPid,
            browserPid: probed.browserPid ?? rec.browserPid,
            httpEndpoint: probed.httpEndpoint ?? rec.httpEndpoint,
            wsEndpoint: probed.wsEndpoint ?? rec.wsEndpoint,
            targetUrl: probed.targetUrl ?? null,
          };
        }
      }
    }
    await sleep(150);
  }
  killProcessTree(child.pid);
  removeInstanceRecord(instanceId, rootDir);
  return { ok: false, error: { message: `Timed out starting daemon for "${instanceId}"` } };
}

export async function connectInstance(instanceIdOrOpts = 'default', maybeOpts = {}) {
  const opts = typeof instanceIdOrOpts === 'string'
    ? { ...maybeOpts, instanceId: instanceIdOrOpts }
    : (instanceIdOrOpts || {});
  const instanceId = sanitizeInstanceId(opts.instanceId || 'default');
  const rootDir = instancesRootDir(opts.rootDir ?? null);
  const host = opts.host || '127.0.0.1';
  const rec = readInstanceRecord(instanceId, rootDir);
  const port = opts.port || rec?.port;
  if (!port) {
    throw new Error(`No active daemon found for instance "${instanceId}"`);
  }
  const httpEndpoint = `http://${host}:${port}`;
  const wsEndpoint = `ws://${host}:${port}/devtools/browser`;
  const browser = await chromium.connectOverCDP(httpEndpoint, { timeout: opts.timeoutMs ?? 15000, noDefaults: true });
  const pages = browser.contexts().flatMap((c) => c.pages());
  await Promise.all(pages.map((p) => p.waitForLoadState('domcontentloaded').catch(() => {})));
  return buildPlaywrightPipeApi({
    browser,
    wsEndpoint,
    mode: 'daemon',
    pid: rec?.browserPid ?? null,
    instanceId,
    engine: rec?.engine ?? opts.engine ?? 'chromium',
    reused: Boolean(opts.reused),
    keyFromUrl: opts.keyFromUrl || (() => null),
    keyFromOpts: opts.keyFromOpts || defaultKeyFromOpts,
    onClose: async () => {
      await browser.close().catch(() => {});
    },
  });
}

export async function stopInstance(instanceIdOrOpts = 'default', maybeOpts = {}) {
  const opts = typeof instanceIdOrOpts === 'string'
    ? { ...maybeOpts, instanceId: instanceIdOrOpts }
    : (instanceIdOrOpts || {});
  const instanceId = sanitizeInstanceId(opts.instanceId || 'default');
  const rootDir = instancesRootDir(opts.rootDir ?? null);
  const rec = readInstanceRecord(instanceId, rootDir);
  const port = opts.port || rec?.port;
  const host = opts.host || '127.0.0.1';
  if (port) {
    await httpRequestJson(`http://${host}:${port}/shutdown`, { method: 'POST', timeoutMs: 2500 });
    const waitEnd = Date.now() + 3000;
    while (Date.now() < waitEnd) {
      if ((!rec?.browserPid || !isPidAlive(rec.browserPid)) && (!rec?.daemonPid || !isPidAlive(rec.daemonPid))) {
        break;
      }
      await sleep(100);
    }
  }
  if (rec?.browserPid && isPidAlive(rec.browserPid)) killProcessTree(rec.browserPid);
  if (rec?.daemonPid && isPidAlive(rec.daemonPid)) killProcessTree(rec.daemonPid);
  const killWaitEnd = Date.now() + 3000;
  while (Date.now() < killWaitEnd) {
    if ((!rec?.browserPid || !isPidAlive(rec.browserPid)) && (!rec?.daemonPid || !isPidAlive(rec.daemonPid))) {
      break;
    }
    await sleep(100);
  }
  removeInstanceRecord(instanceId, rootDir);
  return { ok: true, mode: 'stopped', instanceId };
}

export async function openSession(opts = {}) {
  if (opts.forcePipe && opts.attachOnly) {
    throw new Error('forcePipe and attachOnly are contradictory: forcePipe spawns a new ephemeral browser, attachOnly connects to an existing daemon');
  }
  if (opts.attachOnly && opts.takeOver) {
    throw new Error('attachOnly and takeOver are contradictory: attachOnly connects to the existing instance, takeOver replaces it');
  }
  if (opts.forcePipe) {
    return openPipe(opts);
  }
  if (opts.attachOnly) {
    return connectInstance(opts);
  }
  if (opts.persistent === false) {
    return openPipe(opts);
  }
  const ensured = await ensureInstance(opts);
  if (!ensured.ok) {
    throw new Error(ensured.error?.message || 'ensureInstance failed');
  }
  return connectInstance({ ...opts, host: ensured.host, port: ensured.port, reused: Boolean(ensured.reused) });
}
