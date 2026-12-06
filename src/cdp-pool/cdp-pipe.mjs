import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findDefaultChromiumExe,
  listInstances,
  readInstanceRecord,
  removeInstanceRecord,
  sanitizeInstanceId,
} from './registry.mjs';
import { copySeedProfileReadOnly, spawnCdpPipe } from './transport/pipe.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defaultKeyFromOpts = (opts) => opts?.targetKey ?? opts?.key ?? null;

function errFact(e) {
  if (e instanceof Error) return { name: e.name, message: e.message };
  return { name: typeof e, message: String(e) };
}

function defaultOnError(fact) {
  process.stderr.write(`cdp-pool: ${JSON.stringify(fact)}\n`);
}

function normalizeEvalOpts(timeoutOrOpts, defaultMs = 60000, keyFromOpts = defaultKeyFromOpts) {
  if (typeof timeoutOrOpts === 'number') return { timeoutMs: timeoutOrOpts };
  if (timeoutOrOpts && typeof timeoutOrOpts === 'object') {
    return {
      timeoutMs: typeof timeoutOrOpts.timeoutMs === 'number' ? timeoutOrOpts.timeoutMs : defaultMs,
      targetId: timeoutOrOpts.targetId ?? null,
      targetKey: keyFromOpts(timeoutOrOpts),
    };
  }
  return { timeoutMs: defaultMs };
}

export function createCdpLink({ write, onError = defaultOnError, onTerminal = null, maxBufferBytes = 64 * 1024 * 1024 }) {
  let messageId = 0;
  let buffer = '';
  let terminal = null;
  const pending = new Map();
  const listeners = new Map();

  function report(source, e, extra = {}) {
    try { onError({ source, error: errFact(e), ...extra }); } catch {}
  }

  function emitEvent(method, params) {
    const set = listeners.get(method);
    if (!set) return;
    for (const cb of [...set]) {
      let r;
      try { r = cb(params); } catch (e) { report('listener', e, { method }); continue; }
      if (r && typeof r.catch === 'function') r.catch((e) => report('listener', e, { method }));
    }
  }

  function die(fact) {
    if (terminal) return;
    terminal = fact;
    for (const [, p] of pending) { clearTimeout(p.timer); p.resolve({ ok: false, ...fact }); }
    pending.clear();
    if (onTerminal) {
      try { onTerminal(fact); } catch (e) { report('onTerminal', e); }
    }
  }

  function handleData(chunk) {
    if (terminal) return;
    buffer += chunk.toString('utf8');
    for (;;) {
      const idx = buffer.indexOf('\0');
      if (idx === -1) break;
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!raw.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        die({ reason: 'protocol', detail: 'malformed frame', sample: raw.slice(0, 200) });
        return;
      }
      if (typeof msg.id === 'number') {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.resolve({ ok: false, reason: 'cdp-error', error: msg.error });
          else p.resolve({ ok: true, result: msg.result });
        }
      } else if (typeof msg.method === 'string') {
        emitEvent(msg.method, msg.params);
      }
    }
    if (buffer.length > maxBufferBytes) {
      die({ reason: 'protocol', detail: `frame buffer exceeded ${maxBufferBytes} bytes without terminator` });
    }
  }

  function send(method, params = {}, timeoutMs = 10000, sid = null) {
    if (terminal) return Promise.resolve({ ok: false, ...terminal });
    const id = ++messageId;
    return new Promise((res) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        res({ ok: false, reason: 'timeout', method, timeoutMs });
      }, timeoutMs);
      pending.set(id, { resolve: res, timer });
      const msg = { id, method, params };
      if (sid) msg.sessionId = sid;
      try {
        write(JSON.stringify(msg) + '\0');
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        res({ ok: false, reason: 'closed', detail: 'transport write failed', error: errFact(e) });
      }
    });
  }

  return {
    send,
    handleData,
    terminate: die,
    terminal: () => terminal,
    on(method, cb) {
      let set = listeners.get(method);
      if (!set) { set = new Set(); listeners.set(method, set); }
      set.add(cb);
      return () => set.delete(cb);
    },
  };
}

export function carrierToLink(carrier) {
  const unsubByListener = new Map();
  let terminalFact = null;
  carrier.onExit((fact) => {
    terminalFact = { reason: 'closed', exit: fact };
  });

  return {
    async send(method, params = {}, timeoutMs = 10000, sid = null) {
      const res = await carrier.send(method, params, { sessionId: sid ?? null, timeoutMs });
      if (res.ok) return { ok: true, result: res.result };
      if (res.kind === 'cdp_error') return { ok: false, reason: 'cdp-error', error: res.error };
      if (res.kind === 'timeout') return { ok: false, reason: 'timeout', method, timeoutMs };
      return { ok: false, reason: res.kind || 'closed', ...res };
    },
    terminal() {
      if (terminalFact) return terminalFact;
      const info = carrier.info();
      return info.closed ? { reason: 'closed', exit: info.exit } : null;
    },
    terminate(fact) {
      terminalFact = fact || { reason: 'closed' };
    },
    on(method, cb) {
      const unsub = carrier.onEvent((ev) => {
        if (ev.method === method) cb(ev.params, ev);
      });
      unsubByListener.set(cb, unsub);
      return () => {
        unsubByListener.delete(cb);
        unsub();
      };
    },
  };
}

function pickPageTarget(targetInfos, { preferAnyPage = true, targetUrlIncludes = null } = {}) {
  const pages = targetInfos.filter((x) => x.type === 'page');
  if (Array.isArray(targetUrlIncludes) && targetUrlIncludes.length > 0) {
    for (const pattern of targetUrlIncludes) {
      const hit = pages.find((x) => x.url.includes(pattern));
      if (hit) return hit;
    }
    if (!preferAnyPage) return null;
  }
  return pages[0] || null;
}

async function findPageTarget(link, attempts, delayMs, { preferAnyPage = true, targetUrlIncludes = null } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (link.terminal()) return { error: { kind: 'transport', evidence: link.terminal() } };
    const r = await link.send('Target.getTargets', {}, 8000);
    if (r.ok) {
      if (!r.result || !Array.isArray(r.result.targetInfos)) {
        return { error: { kind: 'malformed-result', evidence: { method: 'Target.getTargets', result: r.result ?? null } } };
      }
      const t = pickPageTarget(r.result.targetInfos, { preferAnyPage, targetUrlIncludes });
      if (t) return { target: t };
    } else if (r.reason !== 'timeout') {
      return { error: { kind: 'transport', evidence: r } };
    }
    await sleep(delayMs);
  }
  return { target: null };
}

function killPidTree(pid, onError) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch (e) {
    try { onError({ source: 'killTree', error: errFact(e) }); } catch {}
  }
}

let openQueue = Promise.resolve();

export function openPipe(opts = {}) {
  const p = openQueue.then(() => spawnAndAttach(opts));
  openQueue = p.then(() => {}, () => {});
  return p;
}

export function createPipeApi({
  link,
  initialTargetId = null,
  initialSessionId,
  initialTargetUrl,
  mode,
  engine = 'chromium',
  instanceId = 'default',
  keyFromUrl = null,
  keyFromOpts = defaultKeyFromOpts,
  targetUrlIncludes = null,
  preferAnyPage = engine === 'chromium' || !targetUrlIncludes,
  getPid = () => null,
  getExited = () => null,
  closeImpl,
  onError = defaultOnError,
}) {
  const extractKey = typeof keyFromUrl === 'function' ? keyFromUrl : () => null;
  const sessions = new Map();
  let activeTargetId = initialTargetId || (initialSessionId ? '__initial__' : null);
  if (initialSessionId && activeTargetId) {
    sessions.set(activeTargetId, {
      targetId: activeTargetId,
      sessionId: initialSessionId,
      url: initialTargetUrl || null,
      targetKey: extractKey(initialTargetUrl),
    });
  }
  let closePromise = null;

  const offDetached = link.on('Target.detachedFromTarget', (params) => {
    const sid = params?.sessionId;
    if (!sid) return;
    for (const [tid, entry] of sessions.entries()) {
      if (entry.sessionId === sid) {
        sessions.delete(tid);
        if (activeTargetId === tid) {
          const next = sessions.keys().next();
          activeTargetId = next.done ? null : next.value;
        }
        break;
      }
    }
  });

  function resolveSession(opts = null) {
    if (link.terminal()) return { ok: false, ...link.terminal() };
    if (opts && opts.targetId && sessions.has(opts.targetId)) {
      return { ok: true, session: sessions.get(opts.targetId) };
    }
    const wantKey = keyFromOpts(opts);
    if (wantKey) {
      for (const s of sessions.values()) {
        if (s.targetKey === wantKey) return { ok: true, session: s };
      }
      return { ok: false, reason: 'closed', detail: `no attached session for key "${wantKey}"` };
    }
    if (activeTargetId && sessions.has(activeTargetId)) {
      return { ok: true, session: sessions.get(activeTargetId) };
    }
    const first = sessions.values().next();
    if (!first.done) return { ok: true, session: first.value };
    return { ok: false, reason: 'closed', detail: 'not attached — call retarget() or attachTab()' };
  }

  async function detachTab(targetId = activeTargetId) {
    if (!targetId || !sessions.has(targetId)) return null;
    const entry = sessions.get(targetId);
    sessions.delete(targetId);
    if (activeTargetId === targetId) {
      const next = sessions.keys().next();
      activeTargetId = next.done ? null : next.value;
    }
    return link.send('Target.detachFromTarget', { sessionId: entry.sessionId }, 3000);
  }

  async function attachTab(targetId = null, { activate = true, detachPrevious = false, forceReattach = false } = {}) {
    if (link.terminal()) return { ok: false, ...link.terminal() };

    let t = null;
    if (targetId) {
      const r = await link.send('Target.getTargets', {}, 8000);
      if (!r.ok) return r;
      if (!r.result || !Array.isArray(r.result.targetInfos)) {
        return { ok: false, reason: 'malformed-result', method: 'Target.getTargets', result: r.result };
      }
      t = r.result.targetInfos.find((x) => x.targetId === targetId) || null;
    } else {
      const found = await findPageTarget(link, 15, 2000, { preferAnyPage, targetUrlIncludes });
      if (found.error) {
        return {
          ok: false,
          reason: found.error.kind,
          detail: 'Target.getTargets failed during attachTab',
          evidence: found.error.evidence,
        };
      }
      t = found.target;
    }
    if (!t) return { ok: false, reason: 'no-target', detail: 'no page target found' };

    if (detachPrevious && activeTargetId && activeTargetId !== t.targetId) {
      await detachTab(activeTargetId);
    }

    const existing = sessions.get(t.targetId);
    if (existing && !forceReattach) {
      existing.url = t.url;
      existing.targetKey = extractKey(t.url);
      if (activate) {
        activeTargetId = t.targetId;
        await link.send('Target.activateTarget', { targetId: t.targetId }, 8000).catch(() => {});
        await link.send('Page.bringToFront', {}, 5000, existing.sessionId).catch(() => {});
      }
      return {
        ok: true,
        reused: true,
        targetId: t.targetId,
        url: t.url,
        targetKey: existing.targetKey,
        sessionId: existing.sessionId,
      };
    }

    const act = activate ? await link.send('Target.activateTarget', { targetId: t.targetId }, 8000) : null;
    const a = await link.send('Target.attachToTarget', { targetId: t.targetId, flatten: true }, 10000);
    if (!a.ok) return a;
    const sid = a.result.sessionId;
    const entry = {
      targetId: t.targetId,
      sessionId: sid,
      url: t.url,
      targetKey: extractKey(t.url),
    };
    sessions.set(t.targetId, entry);
    if (activate || !activeTargetId) activeTargetId = t.targetId;
    const en = await link.send('Runtime.enable', {}, 8000, sid);
    if (!en.ok) return en;
    if (activate) {
      await link.send('Page.bringToFront', {}, 5000, sid).catch(() => {});
    }
    return {
      ok: true,
      targetId: t.targetId,
      url: t.url,
      targetKey: entry.targetKey,
      sessionId: sid,
      activateResult: act,
    };
  }

  async function openTab(url, { activate = true } = {}) {
    if (link.terminal()) return { ok: false, ...link.terminal() };
    const targetUrl = url || 'about:blank';
    const created = await link.send('Target.createTarget', { url: targetUrl }, 12000, null);
    if (!created.ok) return created;
    return await attachTab(created.result.targetId, { activate, detachPrevious: false });
  }

  return {
    async evaluate(expression, timeoutOrOpts = 60000) {
      const opts = normalizeEvalOpts(timeoutOrOpts, 60000, keyFromOpts);
      const resolved = resolveSession(opts);
      if (!resolved.ok) return resolved;
      const r = await link.send(
        'Runtime.evaluate',
        { expression: String(expression), awaitPromise: true, returnByValue: true },
        opts.timeoutMs,
        resolved.session.sessionId,
      );
      if (!r.ok) return r;
      return { ok: true, ...(r.result || {}) };
    },
    targetKey(opts = null) {
      const resolved = resolveSession(opts);
      if (!resolved.ok) return null;
      return resolved.session.targetKey ?? extractKey(resolved.session.url);
    },
    targetUrl(opts = null) {
      const resolved = resolveSession(opts);
      return resolved.ok ? resolved.session.url : null;
    },
    sessionId(opts = null) {
      const resolved = resolveSession(opts);
      return resolved.ok ? resolved.session.sessionId : null;
    },
    listSessions() {
      return {
        activeTargetId,
        sessions: [...sessions.values()].map((s) => ({ ...s })),
      };
    },
    attachTab,
    detachTab,
    openTab,
    async listPages() {
      const r = await link.send('Target.getTargets', {}, 8000);
      if (!r.ok) return r;
      if (!r.result || !Array.isArray(r.result.targetInfos)) {
        return { ok: false, reason: 'malformed-result', method: 'Target.getTargets', result: r.result };
      }
      return { ok: true, pages: r.result.targetInfos.filter((x) => x.type === 'page') };
    },
    async retarget(targetId = null, opts = {}) {
      return attachTab(targetId, { activate: true, detachPrevious: Boolean(opts.detachPrevious) });
    },
    async screenshot(opts = null) {
      const resolved = resolveSession(opts);
      if (!resolved.ok) return resolved;
      const r = await link.send('Page.captureScreenshot', { format: 'png' }, 20000, resolved.session.sessionId);
      if (!r.ok) return r;
      return { ok: true, data: r.result && r.result.data };
    },
    async dropFiles(x, y, files, opts = null) {
      const resolved = resolveSession(opts);
      if (!resolved.ok) return resolved;
      const sid = resolved.session.sessionId;
      const data = { items: [], files: files.map(String), dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        const r = await link.send('Input.dispatchDragEvent', { type, x, y, data }, 8000, sid);
        if (!r.ok) return r;
        await sleep(300);
      }
      return { ok: true };
    },
    async pageEnable(opts = null) {
      const resolved = resolveSession(opts);
      if (!resolved.ok) return resolved;
      return link.send('Page.enable', {}, 8000, resolved.session.sessionId);
    },
    async click(x, y, opts = null) {
      const resolved = resolveSession(opts);
      if (!resolved.ok) return resolved;
      for (const type of ['mousePressed', 'mouseReleased']) {
        const r = await link.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, 8000, resolved.session.sessionId);
        if (!r.ok) return r;
      }
      return { ok: true };
    },
    async keyChord(key, { ctrl = false, shift = false, alt = false, text = '', targetId = null, targetKey = null, key: optKey = null } = {}) {
      const resolved = resolveSession({ targetId, targetKey: targetKey ?? optKey });
      if (!resolved.ok) return resolved;
      const sid = resolved.session.sessionId;
      const modifiers = (ctrl ? 2 : 0) | (alt ? 1 : 0) | (shift ? 8 : 0);
      const params = { type: 'keyDown', key, modifiers };
      if (text) params.text = text;
      const down = await link.send('Input.dispatchKeyEvent', params, 8000, sid);
      if (!down.ok) return down;
      const up = await link.send('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers }, 8000, sid);
      if (!up.ok) return up;
      return { ok: true };
    },
    cdp(method, params = {}, timeoutOrOpts = 10000) {
      const opts = normalizeEvalOpts(timeoutOrOpts, 10000, keyFromOpts);
      const resolved = resolveSession(opts);
      if (!resolved.ok) return Promise.resolve(resolved);
      return link.send(method, params, opts.timeoutMs, resolved.session.sessionId);
    },
    on(method, cb) {
      return link.on(method, cb);
    },
    async interceptFileChooser(files, opts = null) {
      const resolved = resolveSession(opts);
      if (!resolved.ok) return resolved;
      const sid = resolved.session.sessionId;
      const pe = await link.send('Page.enable', {}, 8000, sid);
      if (!pe.ok) return pe;
      const ic = await link.send('Page.setInterceptFileChooserDialog', { enabled: true }, 8000, sid);
      if (!ic.ok) return ic;
      const off = link.on('Page.fileChooserOpened', async (p) => {
        const paths = typeof files === 'function' ? await files(p) : files;
        const r = await link.send('DOM.setFileInputFiles', {
          files: (paths || []).map(String),
          backendNodeId: p.backendNodeId,
        }, 8000, sid);
        if (!r.ok) {
          try { onError({ source: 'interceptFileChooser', fact: r }); } catch {}
        }
      });
      return {
        ok: true,
        stop: () => {
          off();
          if (sessions.size > 0) link.send('Page.setInterceptFileChooserDialog', { enabled: false }, 5000, sid);
        },
      };
    },
    browser(method, params = {}, timeoutMs = 10000) {
      return link.send(method, params, timeoutMs, null);
    },
    connected: () => !link.terminal() && sessions.size > 0,
    exited: getExited,
    pid: getPid,
    mode: () => mode,
    engine: () => engine,
    instanceId: () => instanceId,
    close() {
      if (closePromise) return closePromise.then((r) => ({ ...r, repeated: true }));
      closePromise = (async () => {
        offDetached();
        const detachResults = [];
        for (const tid of [...sessions.keys()]) {
          detachResults.push(await detachTab(tid));
        }
        activeTargetId = null;
        return await closeImpl(detachResults[0] ?? null);
      })();
      return closePromise;
    },
  };
}

async function spawnChromiumPipeApi({
  exe = null,
  url = null,
  userDataDir = null,
  profileSource = null,
  cookies = null,
  headless = 'new',
  extraArgs = [],
  instanceId = 'chromium',
  keyFromUrl = null,
  keyFromOpts = defaultKeyFromOpts,
  targetUrlIncludes = null,
  onError = defaultOnError,
} = {}) {
  const browserExe = exe || findDefaultChromiumExe();
  if (!browserExe || !existsSync(browserExe)) {
    throw new Error('ERR_CHROMIUM_NOT_FOUND: Chrome/Edge executable not found — pass exe');
  }
  const carrier = await spawnCdpPipe({
    executablePath: browserExe,
    headless,
    extraArgs,
    url,
    userDataDir,
    seedProfileDir: profileSource,
    windowsHide: headless === 'new' || headless === true,
  });

  try {
    if (Array.isArray(cookies) && cookies.length > 0) {
      const cRes = await carrier.setCookies(cookies, { sessionId: null });
      if (!cRes.ok) throw new Error(`setCookies failed: ${JSON.stringify(cRes)}`);
    }
    const link = carrierToLink(carrier);
    const found = await findPageTarget(link, 20, 500, { preferAnyPage: true, targetUrlIncludes });
    if (found.error) throw new Error(`${found.error.kind}: ${JSON.stringify(found.error.evidence)}`);
    let target = found.target;
    if (!target) {
      const created = await link.send('Target.createTarget', { url: url || 'about:blank' }, 10000, null);
      if (!created.ok) throw new Error(`Target.createTarget failed: ${JSON.stringify(created)}`);
      target = { targetId: created.result.targetId, url: url || 'about:blank' };
    }
    const attached = await link.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, 10000);
    if (!attached.ok) throw new Error(`attach failed: ${JSON.stringify(attached)}`);
    const sid = attached.result.sessionId;
    const en = await link.send('Runtime.enable', {}, 8000, sid);
    if (!en.ok) throw new Error(`Runtime.enable failed: ${JSON.stringify(en)}`);

    const api = createPipeApi({
      link,
      initialTargetId: target.targetId,
      initialSessionId: sid,
      initialTargetUrl: target.url,
      mode: 'pipe',
      engine: 'chromium',
      instanceId,
      keyFromUrl,
      keyFromOpts,
      targetUrlIncludes,
      preferAnyPage: true,
      getPid: () => (carrier.info().closed ? null : carrier.pid),
      getExited: () => carrier.info().exit,
      onError,
      closeImpl: async (detach) => {
        const closed = await carrier.close();
        return { ok: closed.ok, mode: 'pipe', engine: 'chromium', detached: !!(detach && detach.ok), closeFact: closed };
      },
    });
    return { api, carrier };
  } catch (err) {
    await carrier.close({ force: true }).catch(() => {});
    throw err;
  }
}

async function spawnAndAttach(opts = {}) {
  const {
    engine = 'chromium',
    exe,
    url = null,
    userDataDir = null,
    profileSource = null,
    cookies = null,
    headless = 'new',
    extraArgs = [],
    instanceId = 'default',
    settleMs = 1000,
    attachAttempts = 30,
    attachDelayMs = 2000,
    keyFromUrl = null,
    keyFromOpts = defaultKeyFromOpts,
    targetUrlIncludes = null,
    preferAnyPage = engine === 'chromium' || !targetUrlIncludes,
    onError = defaultOnError,
  } = opts;

  if (engine === 'chromium') {
    const { api } = await spawnChromiumPipeApi({
      exe,
      url,
      userDataDir,
      profileSource,
      cookies,
      headless,
      extraArgs,
      instanceId,
      keyFromUrl,
      keyFromOpts,
      targetUrlIncludes,
      onError,
    });
    return api;
  }

  if (!exe) throw new Error('exe required');
  if (!Number.isFinite(settleMs) || settleMs < 0) throw new TypeError(`openPipe settleMs must be finite and non-negative, got ${settleMs}`);
  if (!Number.isInteger(attachAttempts) || attachAttempts < 1) throw new TypeError(`openPipe attachAttempts must be a positive integer, got ${attachAttempts}`);
  if (!Number.isFinite(attachDelayMs) || attachDelayMs <= 0) throw new TypeError(`openPipe attachDelayMs must be finite and positive, got ${attachDelayMs}`);

  let effUserDataDir = userDataDir;
  let createdTempProfile = false;
  if (!effUserDataDir && profileSource) {
    effUserDataDir = mkdtempSync(join(tmpdir(), 'cdp-pool-profile-'));
    createdTempProfile = true;
  }
  if (effUserDataDir) {
    mkdirSync(effUserDataDir, { recursive: true });
    if (profileSource) {
      await copySeedProfileReadOnly(profileSource, effUserDataDir);
    }
  }

  const args = ['--remote-debugging-pipe'];
  if (effUserDataDir) args.push(`--user-data-dir=${effUserDataDir}`);
  for (const a of extraArgs) args.push(a);
  if (url) args.push(url);
  const proc = spawn(exe, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: false });

  let pipeIn = proc.stdio[3] || null;
  let pipeOut = proc.stdio[4] || null;
  let sessionId = null;
  let target = null;
  let killed = false;
  let exitedFact = null;

  function killTree() {
    if (killed) return;
    killed = true;
    killPidTree(proc.pid, onError);
    if (createdTempProfile && effUserDataDir) {
      try { rmSync(effUserDataDir, { recursive: true, force: true }); } catch {}
    }
  }

  const link = createCdpLink({
    write: (s) => {
      if (!pipeIn) throw new Error('pipe input gone');
      return pipeIn.write(s);
    },
    onError,
    onTerminal: () => { killTree(); process.removeListener('exit', killTree); },
  });

  proc.on('error', (e) => {
    link.terminate({ reason: 'closed', detail: 'spawn error', error: errFact(e) });
  });
  proc.on('exit', (code, signal) => {
    exitedFact = { code, signal };
    pipeIn = null;
    pipeOut = null;
    link.terminate({ reason: 'closed', detail: `process exited (${code})`, exit: { code, signal } });
  });
  process.once('exit', killTree);

  try {
    if (!pipeIn || !pipeOut) throw new Error('fd3/fd4 pipes did not open');
    pipeOut.on('data', (c) => link.handleData(c));
    pipeIn.on('error', (e) => { try { onError({ source: 'pipeIn', error: errFact(e) }); } catch {} });
    pipeOut.on('error', (e) => { try { onError({ source: 'pipeOut', error: errFact(e) }); } catch {} });

    await sleep(settleMs);

    const ver = await link.send('Browser.getVersion', {}, 10000);
    if (!ver.ok) throw new Error(`Browser.getVersion failed: ${JSON.stringify(ver)}`);

    const found = await findPageTarget(link, attachAttempts, attachDelayMs, { preferAnyPage, targetUrlIncludes });
    if (found.error) throw new Error(`${found.error.kind}: ${JSON.stringify(found.error.evidence)}`);
    target = found.target;
    if (!target) throw new Error('no matching page target found — pass url to open a page');

    const attached = await link.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, 10000);
    if (!attached.ok) throw new Error(`attach failed: ${JSON.stringify(attached)}`);
    sessionId = attached.result.sessionId;
    const en = await link.send('Runtime.enable', {}, 8000, sessionId);
    if (!en.ok) throw new Error(`Runtime.enable failed: ${JSON.stringify(en)}`);
  } catch (e) {
    link.terminate({ reason: 'closed', detail: 'startup failed' });
    killTree();
    process.removeListener('exit', killTree);
    throw e;
  }

  return createPipeApi({
    link,
    initialTargetId: target.targetId,
    initialSessionId: sessionId,
    initialTargetUrl: target.url,
    mode: 'pipe',
    engine,
    instanceId,
    keyFromUrl,
    keyFromOpts,
    targetUrlIncludes,
    preferAnyPage,
    getPid: () => (killed ? null : proc.pid),
    getExited: () => exitedFact,
    onError,
    closeImpl: async (detach) => {
      link.terminate({ reason: 'closed', detail: 'pipe closed by close()' });
      killTree();
      process.removeListener('exit', killTree);
      return { ok: true, mode: 'pipe', detached: !!(detach && detach.ok), ...(detach && !detach.ok ? { detachFact: detach } : {}) };
    },
  });
}

export async function probeDaemon({
  host = '127.0.0.1',
  port = 19222,
  timeoutMs = 1500,
  expectedService = null,
} = {}) {
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, status: res.status };
    const raw = await res.json();
    if (!raw?.ok || !raw?.service || (expectedService && raw.service !== expectedService)) {
      return { ok: false, reason: raw?.service ? `unexpected-service:${raw.service}` : 'not-cdp-daemon' };
    }
    return { ok: true, host, port, ...raw };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

function resolveInstanceEndpoint(opts = {}) {
  const instanceId = sanitizeInstanceId(opts.instanceId || 'default');
  const hostEnv = opts.hostEnv || 'CDP_POOL_HOST';
  const portEnv = opts.portEnv || 'CDP_POOL_PORT';
  const defaultPort = opts.defaultPort ?? 19222;
  const fallbackHost = opts.host || process.env[hostEnv] || '127.0.0.1';
  if (opts.port !== undefined && opts.port !== null) {
    return { instanceId, host: fallbackHost, port: Number(opts.port) };
  }
  const rec = readInstanceRecord(instanceId, opts.rootDir ?? null);
  if (rec && rec.port) {
    return { instanceId, host: rec.host || fallbackHost, port: Number(rec.port) };
  }
  if (instanceId === 'default') {
    return { instanceId, host: fallbackHost, port: Number(process.env[portEnv] || defaultPort) };
  }
  return { instanceId, host: fallbackHost, port: 0 };
}

export async function connectDaemon(opts = {}) {
  const { host, port, instanceId } = resolveInstanceEndpoint(opts);
  if (!port) {
    throw new Error(`No cdp-pool daemon reachable for instance "${instanceId}"`);
  }
  const url = opts.url ?? null;
  const attachAttempts = opts.attachAttempts ?? 30;
  const attachDelayMs = opts.attachDelayMs ?? 1500;
  const extractKey = typeof opts.keyFromUrl === 'function' ? opts.keyFromUrl : () => null;
  const keyFromOpts = typeof opts.keyFromOpts === 'function' ? opts.keyFromOpts : defaultKeyFromOpts;
  const transformLaunchUrl = typeof opts.transformLaunchUrl === 'function' ? opts.transformLaunchUrl : (u) => u;
  const pidFromInfo = typeof opts.pidFromInfo === 'function' ? opts.pidFromInfo : (d) => d.browserPid ?? null;

  const info = await probeDaemon({ host, port, expectedService: opts.expectedService ?? null });
  if (!info.ok) {
    throw new Error(`No cdp-pool daemon reachable at http://${host}:${port} (${info.error || info.reason || info.status || 'unreachable'})`);
  }

  let curTargetUrl = info.targetUrl || null;
  let curTargetKey = info.targetKey ?? extractKey(curTargetUrl);
  let curConnected = Boolean(info.connected);

  async function rpc(method, args = [], timeoutMs = 120000) {
    const res = await fetch(`http://${host}:${port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, args }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json();
    if (!res.ok || !body?.ok) {
      throw new Error(body?.error || `Daemon RPC "${method}" failed (${res.status})`);
    }
    if (body.targetUrl !== undefined) curTargetUrl = body.targetUrl;
    if (body.targetKey !== undefined) curTargetKey = body.targetKey;
    return body.value;
  }

  const wantKey = extractKey(url);
  if (wantKey && wantKey !== curTargetKey) {
    const findHit = async () => {
      const lp = await rpc('listPages', [], 10000);
      const infos = lp?.pages || [];
      return infos.find((x) => extractKey(x.url) === wantKey) || null;
    };
    let hit = await findHit();
    if (!hit && url) {
      if ((info.engine || 'chromium') === 'chromium') {
        await rpc('openTab', [url], 15000).catch(() => {});
      } else {
        await rpc('openUrl', [transformLaunchUrl(url)], 15000).catch(() => {});
      }
      for (let i = 0; i < attachAttempts && !hit; i++) {
        await sleep(attachDelayMs);
        hit = await findHit();
      }
    }
    if (hit) {
      const rt = await rpc('attachTab', [hit.targetId, { activate: true }], 20000);
      if (rt?.ok) {
        curTargetUrl = rt.url || hit.url;
        curTargetKey = extractKey(curTargetUrl);
        curConnected = true;
      }
    }
  }

  return {
    async evaluate(expression, timeoutOrOpts = 60000) {
      const n = normalizeEvalOpts(timeoutOrOpts, 60000, keyFromOpts);
      return await rpc('evaluate', [String(expression), timeoutOrOpts], Math.max(n.timeoutMs + 5000, 15000));
    },
    targetKey: () => curTargetKey || extractKey(curTargetUrl),
    async listPages() {
      return await rpc('listPages', [], 15000);
    },
    async listSessions() {
      return await rpc('listSessions', [], 10000);
    },
    async attachTab(targetId = null, tabOpts = {}) {
      const rt = await rpc('attachTab', [targetId, tabOpts], 25000);
      if (rt?.ok) {
        curTargetUrl = rt.url || curTargetUrl;
        curTargetKey = rt.targetKey || extractKey(curTargetUrl);
        curConnected = true;
      }
      return rt;
    },
    async detachTab(targetId = null) {
      return await rpc('detachTab', [targetId], 10000);
    },
    async openTab(tabUrl, tabOpts = {}) {
      const rt = await rpc('openTab', [tabUrl, tabOpts], 25000);
      if (rt?.ok) {
        curTargetUrl = rt.url || curTargetUrl;
        curTargetKey = rt.targetKey || extractKey(curTargetUrl);
        curConnected = true;
      }
      return rt;
    },
    async retarget(targetId = null, tabOpts = {}) {
      const rt = await rpc('retarget', [targetId, tabOpts], 25000);
      if (rt?.ok) {
        curTargetUrl = rt.url || curTargetUrl;
        curTargetKey = rt.targetKey || extractKey(curTargetUrl);
        curConnected = true;
      }
      return rt;
    },
    targetUrl: () => curTargetUrl,
    sessionId: () => 'daemon',
    async screenshot(shotOpts = null) {
      return await rpc('screenshot', shotOpts ? [shotOpts] : [], 25000);
    },
    cdp(method, params = {}, timeoutOrOpts = 10000) {
      const n = normalizeEvalOpts(timeoutOrOpts, 10000, keyFromOpts);
      return rpc('cdp', [method, params, timeoutOrOpts], n.timeoutMs + 5000);
    },
    browser(method, params = {}, timeoutMs = 10000) {
      return rpc('browser', [method, params, timeoutMs], timeoutMs + 5000);
    },
    connected: () => curConnected,
    exited: () => null,
    pid: () => pidFromInfo(info),
    mode: () => 'daemon',
    engine: () => info.engine || 'chromium',
    instanceId: () => info.instanceId || instanceId,
    endpoint: () => ({ host, port }),
    async close() {
      return { ok: true, mode: 'daemon', detached: true, instanceId: info.instanceId || instanceId };
    },
  };
}

export async function ensureDaemon({
  exe = null,
  findExe = findDefaultChromiumExe,
  url = null,
  transformLaunchUrl = (u) => u,
  host = '127.0.0.1',
  port = undefined,
  hostEnv = 'CDP_POOL_HOST',
  portEnv = 'CDP_POOL_PORT',
  defaultPort = 19222,
  rootDir = null,
  instanceId = 'default',
  engine = 'chromium',
  serviceName = 'cdp-pool-daemon',
  expectedService = serviceName,
  userDataDir = null,
  profileSource = null,
  cookies = null,
  cookiesPath = null,
  headless = 'new',
  takeOver = false,
  onBeforeLaunch = null,
  bootstrapExpr = null,
  readyExpr = null,
  targetUrlIncludes = null,
  preferAnyPage = undefined,
  keyPattern = null,
  settleMs = undefined,
  waitSec = 25,
} = {}) {
  const safeId = sanitizeInstanceId(instanceId);
  const resolved = resolveInstanceEndpoint({ host, port, hostEnv, portEnv, defaultPort, rootDir, instanceId: safeId });
  const effHost = resolved.host;
  const effPort = resolved.port;
  const launchUrl = url ? transformLaunchUrl(url) : null;

  if (effPort > 0) {
    const existing = await probeDaemon({ host: effHost, port: effPort, expectedService });
    if (existing.ok) {
      if (launchUrl) {
        const rpcMethod = (existing.engine || engine) === 'chromium' ? 'openTab' : 'openUrl';
        await fetch(`http://${effHost}:${effPort}/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method: rpcMethod, args: [launchUrl] }),
        }).catch(() => {});
      }
      return {
        ok: true,
        mode: 'already-running',
        engine: existing.engine || engine,
        instanceId: existing.instanceId || safeId,
        host: effHost,
        port: effPort,
        daemonPid: existing.daemonPid ?? null,
        browserPid: existing.browserPid ?? null,
      };
    }
  }

  const chosenExe = exe || (typeof findExe === 'function' ? findExe() : null);
  if (!chosenExe || !existsSync(chosenExe)) {
    throw new Error(`ERR_EXE_NOT_FOUND: executable for engine "${engine}" not found`);
  }

  if (takeOver && typeof onBeforeLaunch === 'function') {
    await onBeforeLaunch({ host: effHost, port: effPort, engine, exe: chosenExe });
  }

  const daemonPath = join(dirname(fileURLToPath(import.meta.url)), 'daemon.mjs');
  const spawnPort = effPort > 0 ? effPort : 0;
  const args = [
    daemonPath,
    '--port',
    String(spawnPort),
    '--host',
    effHost,
    '--instance-id',
    safeId,
    '--engine',
    engine,
    '--service',
    serviceName,
    '--exe',
    chosenExe,
  ];
  if (rootDir) args.push('--instances-dir', String(rootDir));
  if (launchUrl) args.push('--url', launchUrl);
  if (userDataDir) args.push('--user-data-dir', String(userDataDir));
  if (profileSource) args.push('--profile-source', String(profileSource));
  if (cookiesPath) args.push('--cookies', String(cookiesPath));
  else if (Array.isArray(cookies) && cookies.length > 0) args.push('--cookies-json', JSON.stringify(cookies));
  if (engine === 'chromium') args.push('--headless', String(headless));
  if (settleMs !== undefined) args.push('--settle-ms', String(settleMs));
  if (bootstrapExpr) args.push('--bootstrap-expr-b64', Buffer.from(bootstrapExpr, 'utf8').toString('base64'));
  if (readyExpr) args.push('--ready-expr-b64', Buffer.from(readyExpr, 'utf8').toString('base64'));
  if (Array.isArray(targetUrlIncludes) && targetUrlIncludes.length > 0) {
    args.push('--target-url-match', JSON.stringify(targetUrlIncludes));
  }
  if (preferAnyPage !== undefined) args.push('--prefer-any-page', preferAnyPage ? '1' : '0');
  if (keyPattern) args.push('--key-regex', String(keyPattern));

  const proc = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  proc.unref();

  for (let i = 0; i < waitSec * 2; i++) {
    await sleep(500);
    let checkHost = effHost;
    let checkPort = effPort;
    if (checkPort === 0) {
      const rec = readInstanceRecord(safeId, rootDir);
      if (rec?.port) {
        checkHost = rec.host || effHost;
        checkPort = Number(rec.port);
      }
    }
    if (checkPort > 0) {
      const probe = await probeDaemon({ host: checkHost, port: checkPort, expectedService });
      if (probe.ok) {
        return {
          ok: true,
          mode: takeOver ? 'restarted' : 'launched',
          engine: probe.engine || engine,
          instanceId: probe.instanceId || safeId,
          host: checkHost,
          port: checkPort,
          daemonPid: probe.daemonPid ?? null,
          browserPid: probe.browserPid ?? null,
        };
      }
    }
  }

  throw new Error(`ERR_DAEMON_TIMEOUT: "${serviceName}" instance "${safeId}" failed to become ready on ${effHost}:${spawnPort}`);
}

export async function stopDaemon({
  host = '127.0.0.1',
  port = undefined,
  hostEnv = 'CDP_POOL_HOST',
  portEnv = 'CDP_POOL_PORT',
  defaultPort = 19222,
  rootDir = null,
  instanceId = 'default',
  expectedService = null,
} = {}) {
  const safeId = sanitizeInstanceId(instanceId);
  const resolved = resolveInstanceEndpoint({ host, port, hostEnv, portEnv, defaultPort, rootDir, instanceId: safeId });
  const effHost = resolved.host;
  const effPort = resolved.port;
  if (!effPort) {
    removeInstanceRecord(safeId, rootDir);
    return { ok: true, mode: 'not-running', instanceId: safeId, host: effHost, port: null };
  }
  const existing = await probeDaemon({ host: effHost, port: effPort, expectedService });
  if (!existing.ok) {
    removeInstanceRecord(safeId, rootDir);
    return { ok: true, mode: 'not-running', instanceId: safeId, host: effHost, port: effPort };
  }
  await fetch(`http://${effHost}:${effPort}/shutdown`, {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
  }).catch(() => {});
  removeInstanceRecord(safeId, rootDir);
  return { ok: true, mode: 'stopped', instanceId: existing.instanceId || safeId, host: effHost, port: effPort };
}

export async function openSession(opts = {}) {
  const engine = opts.engine || 'chromium';
  const instanceId = sanitizeInstanceId(opts.instanceId || 'default');
  const resolved = resolveInstanceEndpoint({
    host: opts.host,
    port: opts.port,
    hostEnv: opts.hostEnv,
    portEnv: opts.portEnv,
    defaultPort: opts.defaultPort,
    rootDir: opts.rootDir ?? null,
    instanceId,
  });
  const persistent = opts.forcePipe ? false : (opts.persistent !== false);

  if (!opts.forcePipe) {
    if (resolved.port > 0) {
      const probe = await probeDaemon({
        host: resolved.host,
        port: resolved.port,
        expectedService: opts.expectedService ?? null,
      });
      if (probe.ok) {
        return await connectDaemon({ ...opts, host: resolved.host, port: resolved.port, instanceId });
      }
    }
    if (opts.attachOnly) {
      throw new Error(`ERR_NO_DAEMON: No daemon active for instance "${instanceId}"`);
    }
    if (persistent) {
      const started = await ensureDaemon({ ...opts, host: resolved.host, port: opts.port, instanceId, engine });
      return await connectDaemon({ ...opts, host: started.host, port: started.port, instanceId: started.instanceId });
    }
  }
  return await openPipe({ ...opts, instanceId, engine });
}

export async function ensureInstance(opts = {}) {
  return ensureDaemon(opts);
}

export async function connectInstance(instanceIdOrOpts = 'default') {
  const opts = typeof instanceIdOrOpts === 'string' ? { instanceId: instanceIdOrOpts } : instanceIdOrOpts;
  return connectDaemon(opts);
}

export async function stopInstance(instanceIdOrOpts = 'default') {
  const opts = typeof instanceIdOrOpts === 'string' ? { instanceId: instanceIdOrOpts } : instanceIdOrOpts;
  return stopDaemon(opts);
}

export { listInstances };
