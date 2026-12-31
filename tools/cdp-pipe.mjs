import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  openPipe as openPoolPipe,
  openSession as openPoolSession,
  ensureInstance as ensurePoolInstance,
  stopInstance as stopPoolInstance,
  probeInstance as probePoolInstance,
  connectInstance as connectPoolInstance,
  listInstances as listPoolInstances,
  instancesRootDir,
  findDefaultChromiumExe as findPoolChromiumExe,
  createPoolExecutor,
  runPool,
  getProcessMemoryMb,
  runOptimisticBatch,
} from '../src/cdp-pool/index.mjs';

export { createPoolExecutor, runPool, getProcessMemoryMb, runOptimisticBatch };

export function figmaInstancesRootDir(overrideDir = null) {
  return instancesRootDir(overrideDir);
}

export function findDefaultChromiumExe() {
  const envExe = process.env.FIGMA_CHROMIUM_EXE;
  if (envExe && existsSync(envExe)) return envExe;
  return findPoolChromiumExe();
}

export function findDefaultFigmaExe() {
  const explicit = process.env.FIGMA_EXE || process.env.FIGMA_EXECUTABLE;
  if (explicit && existsSync(explicit)) return explicit;
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Figma.app/Contents/MacOS/Figma',
      join(process.env.HOME || '', 'Applications/Figma.app/Contents/MacOS/Figma'),
    ];
    const exe = candidates.find((candidate) => candidate && existsSync(candidate));
    if (exe) return exe;
  }
  const localAppData = process.env.LOCALAPPDATA || '';
  const root = join(localAppData, 'Figma');
  if (!existsSync(root)) return null;
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith('app-'))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const exe = dirs[0] && join(root, dirs[0], 'Figma.exe');
  return exe && existsSync(exe) ? exe : null;
}

export function toFigmaDeepLink(url) {
  if (!url) return null;
  const s = String(url).trim();
  const m = /^https:\/\/(?:www\.)?figma\.com\/(.+)$/.exec(s);
  return m ? `figma://${m[1]}` : s;
}

export function fileKeyFromUrl(url) {
  const m = String(url || '').match(/\/(?:design|file|board)\/([a-zA-Z0-9]+)/);
  return m ? m[1] : null;
}

function runningFigmaPids() {
  if (process.platform === 'win32') {
    const res = spawnSync('tasklist', ['/FI', 'IMAGENAME eq Figma.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    if (res.status !== 0) return [];
    return [...res.stdout.matchAll(/"Figma\.exe","(\d+)"/gi)].map((m) => Number(m[1]));
  }
  const res = spawnSync('pgrep', ['-x', 'Figma'], { encoding: 'utf8' });
  if (res.status !== 0) return [];
  return res.stdout.split(/\s+/).filter(Boolean).map(Number);
}

function killUnmanagedFigma() {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/IM', 'Figma.exe', '/T', '/F'], { stdio: 'ignore' });
    } else {
      spawnSync('pkill', ['-x', 'Figma'], { stdio: 'ignore' });
    }
  } catch {}
}

function guardUnmanagedFigma(takeOver) {
  if (takeOver) {
    killUnmanagedFigma();
    return;
  }
  const pids = runningFigmaPids();
  if (pids.length > 0) {
    throw new Error(`Figma is already running outside this automation instance (pid ${pids.join(', ')}); close it first or pass takeOver`);
  }
}

function figmaKeyFromOpts(opts) {
  return opts?.fileKey ?? opts?.targetKey ?? opts?.key ?? null;
}

function projectFileKey(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const { targetKey, ...rest } = obj;
  return { ...rest, fileKey: obj.fileKey ?? targetKey ?? fileKeyFromUrl(obj.url) };
}

function adaptPipe(pipe) {
  if (!pipe) return pipe;
  const wrapTabResult = projectFileKey;
  return {
    ...pipe,
    fileKey: (opts = null) => pipe.targetKey?.(opts) ?? fileKeyFromUrl(pipe.targetUrl?.(opts)),
    listSessions() {
      const res = pipe.listSessions();
      const mapSessions = (r) => (r && typeof r === 'object'
        ? { ...r, sessions: (r.sessions || []).map(projectFileKey) }
        : r);
      return res && typeof res.then === 'function' ? res.then(mapSessions) : mapSessions(res);
    },
    async attachTab(targetId = null, tabOpts = {}) {
      return wrapTabResult(await pipe.attachTab(targetId, tabOpts));
    },
    async openTab(tabUrl, tabOpts = {}) {
      return wrapTabResult(await pipe.openTab(tabUrl, tabOpts));
    },
    async retarget(targetId = null, tabOpts = {}) {
      return wrapTabResult(await pipe.retarget(targetId, tabOpts));
    },
  };
}

function figmaSurfaceOpts(opts = {}) {
  const engine = opts.engine || 'figma-desktop';
  const rootDir = figmaInstancesRootDir(opts.rootDir ?? null);
  return {
    ...opts,
    engine,
    rootDir,
    serviceName: opts.serviceName || 'figma-headless-daemon',
    expectedService: opts.expectedService ?? 'figma-headless-daemon',
    findExe: opts.findExe || (engine === 'chromium' ? findDefaultChromiumExe : findDefaultFigmaExe),
    transformLaunchUrl: opts.transformLaunchUrl || (engine === 'chromium' ? (u) => u : toFigmaDeepLink),
    keyFromUrl: opts.keyFromUrl || fileKeyFromUrl,
    keyFromOpts: opts.keyFromOpts || figmaKeyFromOpts,
    onBeforeLaunch: opts.onBeforeLaunch || (engine === 'figma-desktop' ? () => guardUnmanagedFigma(Boolean(opts.takeOver)) : null),
  };
}

export async function openPipe(opts = {}) {
  return adaptPipe(await openPoolPipe(figmaSurfaceOpts(opts)));
}

export async function probeInstance(opts = {}) {
  const res = await probePoolInstance({ ...opts, expectedService: 'figma-headless-daemon' });
  if (!res.ok) return res;
  const { targetKey, ...rest } = res;
  return {
    ...rest,
    figmaPid: res.figmaPid ?? res.browserPid ?? null,
    fileKey: res.fileKey ?? targetKey ?? fileKeyFromUrl(res.targetUrl),
  };
}

export async function ensureInstance(opts = {}) {
  const res = await ensurePoolInstance(figmaSurfaceOpts(opts));
  return { ...res, figmaPid: res.browserPid ?? null };
}

export async function connectInstance(instanceIdOrOpts = 'default') {
  const opts = typeof instanceIdOrOpts === 'string' ? { instanceId: instanceIdOrOpts } : instanceIdOrOpts;
  const res = await connectPoolInstance(figmaSurfaceOpts(opts));
  return adaptPipe(res);
}

export async function stopInstance(instanceIdOrOpts = 'default') {
  const opts = typeof instanceIdOrOpts === 'string' ? { instanceId: instanceIdOrOpts } : instanceIdOrOpts;
  return stopPoolInstance(figmaSurfaceOpts(opts));
}

export function httpsFormOfFigmaUrl(url) {
  const m = /^figma:\/\/(.+)$/.exec(String(url || ''));
  return m ? `https://www.figma.com/${m[1]}` : url;
}

export async function openFigma(opts = {}) {
  const engine = opts.engine || 'figma-desktop';
  const instanceId = opts.instanceId || (engine === 'chromium' ? 'chromium' : 'default');
  const pipe = adaptPipe(await openPoolSession(figmaSurfaceOpts({ ...opts, engine, instanceId })));
  if (opts.url && pipe.mode?.() === 'daemon' && pipe.reused?.() === true) {
    const wantKey = fileKeyFromUrl(opts.url);
    const wantUrl = httpsFormOfFigmaUrl(opts.url);
    const pagesFact = await pipe.listPages().catch(() => null);
    if (!pagesFact || pagesFact.ok !== true || !Array.isArray(pagesFact.pages)) return pipe;
    const alreadyOpen = pagesFact.pages.some((p) => (wantKey && typeof p.url === 'string' && p.url.includes(wantKey)) || p.url === wantUrl);
    if (!alreadyOpen && typeof pipe.openTab === 'function') {
      const opened = await pipe.openTab(wantUrl);
      if (!opened?.ok) throw new Error(`openFigma: reused instance is missing requested document and openTab failed: ${JSON.stringify(opened)}`);
    }
  }
  return pipe;
}

export function listInstances(opts = {}) {
  return listPoolInstances({ rootDir: figmaInstancesRootDir(opts.rootDir ?? null) });
}

export async function exportAuthCookies(pipe, { domain = 'figma.com' } = {}) {
  if (!pipe || typeof pipe.getCookies !== 'function') {
    throw new TypeError('pipe.getCookies is required');
  }
  const res = await pipe.getCookies();
  if (!res?.ok || !Array.isArray(res.cookies)) {
    throw new Error(res?.error?.message || 'getCookies failed');
  }
  const suffix = String(domain || '').toLowerCase().replace(/^\./, '');
  if (!suffix) return res.cookies;
  return res.cookies.filter((c) => {
    const d = String(c?.domain || '').toLowerCase().replace(/^\./, '');
    return d === suffix || d.endsWith(`.${suffix}`);
  });
}

async function waitForFigmaApi(pipe, wantKey, { timeoutMs = 60000, pollMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const listed = await pipe.listPages();
      const pages = Array.isArray(listed?.pages) ? listed.pages : [];
      const tab = wantKey
        ? pages.find((p) => typeof p.url === 'string' && p.url.includes(wantKey))
        : pages.find((p) => /figma\.com\/(?:design|file)\//.test(p.url || ''));
      if (tab && pipe.targetUrl() !== tab.url) {
        await pipe.retarget(tab.targetId);
      }
      if (tab) {
        await pipe.evaluate(FIGMA_API_BOOTSTRAP, 20000);
        const ready = await pipe.evaluate(FIGMA_API_READY, 10000);
        if (ready?.ok && ready.result?.value === true) return true;
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(lastErr?.message || `Figma API not ready within ${timeoutMs}ms`);
}

export function createFigmaPool({
  workers,
  onReady,
  readyTimeoutMs = 60000,
  readyPollMs = 500,
  ...rest
} = {}) {
  return createPoolExecutor({
    ...rest,
    workers,
    openWorker: async (spec) => {
      const pipe = await openFigma({
        engine: spec.engine || 'chromium',
        instanceId: spec.instanceId,
        url: spec.url,
        ...(spec.cookies !== undefined ? { cookies: spec.cookies } : {}),
        ...(spec.cookiesPath !== undefined ? { cookiesPath: spec.cookiesPath } : {}),
        ...(spec.profileSource !== undefined ? { profileSource: spec.profileSource } : {}),
        ...(spec.gpu !== undefined ? { gpu: spec.gpu } : {}),
        ...(spec.headless !== undefined ? { headless: spec.headless } : {}),
        ...(spec.rootDir !== undefined ? { rootDir: spec.rootDir } : {}),
        ...(spec.exe !== undefined ? { exe: spec.exe } : {}),
        ...(spec.port !== undefined ? { port: spec.port } : {}),
      });
      try {
        const wantKey = spec.fileKey || fileKeyFromUrl(spec.url);
        await waitForFigmaApi(pipe, wantKey, { timeoutMs: readyTimeoutMs, pollMs: readyPollMs });
        if (typeof spec.onReady === 'function') {
          await spec.onReady(pipe, spec);
        } else if (typeof onReady === 'function') {
          await onReady(pipe, spec);
        }
        return { pipe, spec };
      } catch (err) {
        await pipe.close().catch(() => {});
        throw err;
      }
    },
    recycleWorker: async (handle) => {
      const spec = handle.spec;
      const wantKey = spec.fileKey || fileKeyFromUrl(spec.url);
      const reloaded = await handle.pipe?.cdp?.('Page.reload', {}).catch(() => null);
      if (reloaded?.ok) {
        await waitForFigmaApi(handle.pipe, wantKey, { timeoutMs: readyTimeoutMs, pollMs: readyPollMs });
        if (typeof spec.onReady === 'function') {
          await spec.onReady(handle.pipe, spec);
        } else if (typeof onReady === 'function') {
          await onReady(handle.pipe, spec);
        }
        return handle;
      }
      await handle.pipe?.close?.().catch(() => {});
      const pipe = await openFigma({
        engine: spec.engine || 'chromium',
        instanceId: spec.instanceId,
        url: spec.url,
        ...(spec.cookies !== undefined ? { cookies: spec.cookies } : {}),
        ...(spec.cookiesPath !== undefined ? { cookiesPath: spec.cookiesPath } : {}),
        ...(spec.profileSource !== undefined ? { profileSource: spec.profileSource } : {}),
        ...(spec.gpu !== undefined ? { gpu: spec.gpu } : {}),
        ...(spec.headless !== undefined ? { headless: spec.headless } : {}),
        ...(spec.rootDir !== undefined ? { rootDir: spec.rootDir } : {}),
        ...(spec.exe !== undefined ? { exe: spec.exe } : {}),
        ...(spec.port !== undefined ? { port: spec.port } : {}),
      });
      await waitForFigmaApi(pipe, wantKey, { timeoutMs: readyTimeoutMs, pollMs: readyPollMs });
      if (typeof spec.onReady === 'function') {
        await spec.onReady(pipe, spec);
      } else if (typeof onReady === 'function') {
        await onReady(pipe, spec);
      }
      return { pipe, spec };
    },
  });
}

export const FIGMA_API_BOOTSTRAP = `(function() {
  const attachSceneGraph = (api) => {
    if (!api || api.__sceneGraph) return api;
    let sg = null;
    try {
      const r = window.__webpackRequire__;
      if (r && r.m) {
        for (const id in r.m) {
          let s;
          try { s = r.m[id].toString(); } catch { continue; }
          if (!s.includes('getActiveTSSceneGraph')) continue;
          let mod;
          try { mod = r(id); } catch { continue; }
          if (mod && typeof mod.getActiveTSSceneGraph === 'function') {
            try {
              const cand = mod.getActiveTSSceneGraph();
              if (cand && typeof cand.get === 'function') { sg = cand; break; }
            } catch {}
          }
        }
      }
    } catch (e) {}
    if (!sg) return api;
    if (Object.isExtensible(api)) {
      api.__sceneGraph = sg;
      return api;
    }
    return new Proxy(api, {
      get(target, prop) {
        if (prop === '__sceneGraph') return sg;
        return Reflect.get(target, prop, target);
      },
      has(target, prop) {
        return prop === '__sceneGraph' || Reflect.has(target, prop);
      },
    });
  };
  if (window.__figmaPluginApi && typeof window.__figmaPluginApi.getNodeByIdAsync === 'function' && typeof window.__figmaPluginApi.loadFontAsync === 'function') {
    window.__figmaPluginApi = attachSceneGraph(window.__figmaPluginApi);
    return 'already available';
  }

  if (!window.__webpackRequire__) {
    var _chunk = window.webpackChunk_figma_web_bundler || window.rspackChunk_figma_web_bundler;
    if (!_chunk) throw new Error('no webpack/rspack chunk on page');
    _chunk.push([
      ['__rt_' + Date.now()], {},
      r => window.__webpackRequire__ = r
    ]);
  }

  const r = window.__webpackRequire__;
  const cands = [];
  const diag = [];
  for (const id in r.m) {
    let src;
    try { src = r.m[id].toString(); } catch (e) { continue; }
    if (!src.includes('apiMode') || !src.includes('pluginID') || !src.includes('sceneGraph')) continue;
    let mod;
    try { mod = r(id); } catch (e) { diag.push(id + ':require threw ' + (e && e.message)); continue; }
    const kinds = [];
    for (const k of Object.keys(mod)) {
      const v = mod[k];
      kinds.push(typeof v === 'function' ? k + '/' + v.length : k + ':' + typeof v);
      if (typeof v === 'function' && v.toString().includes('apiMode') && v.toString().includes('sceneGraph')) {
        cands.push({ id: id + '.' + k, v });
      }
    }
    diag.push(id + ':{' + kinds.join(',') + '}');
  }
  if (!cands.length) throw new Error('defineVmFunction not found in module table [' + diag.join(' | ') + ']');

  let validatedPermissions;
  try {
    for (const id in r.m) {
      let src;
      try { src = r.m[id].toString(); } catch (e) { continue; }
      if (!src.includes('forFirstPartyPlugin')) continue;
      let mod;
      try { mod = r(id); } catch (e) { continue; }
      for (const k of Object.keys(mod || {})) {
        const v = mod[k];
        if (v && typeof v.forFirstPartyPlugin === 'function') {
          try { validatedPermissions = v.forFirstPartyPlugin(); } catch (e) {}
          if (validatedPermissions) break;
        }
      }
      if (validatedPermissions) break;
    }
  } catch (e) {}
  let userID = '', openFileKey = '';
  try {
    for (const id in r.m) {
      let mod;
      try { mod = r(id); } catch (e) { continue; }
      if (mod && mod.globalReduxStore && mod.globalReduxStore.getState) {
        const st = mod.globalReduxStore.getState();
        userID = (st.user && st.user.id) || '';
        openFileKey = (st.openFile && st.openFile.key) || '';
        break;
      }
    }
  } catch (e) {}

  const args = {
    apiMode: { type: 'PLUGIN', noOpUI: true },
    pluginID: 'rt-headless-bridge',
    enableNativeJsx: false,
    disableWebpageSync: true,
    sceneGraph: null,
    userID,
    openFileKey,
    apiVersion: '1.0.0',
    validatedPermissions
  };
  const errs = [];
  for (const c of cands) {
    try {
      const result = c.v(args);
      const api = (result && result.vm && result.vm.scope) ? result.vm.scope.figma : result;
      if (api && typeof api.getNodeByIdAsync === 'function' && typeof api.loadFontAsync === 'function') {
        window.__figmaPluginApi = attachSceneGraph(api);
        window.__figmaApiDiag = diag.join(' | ');
        return 'bootstrapped via ' + c.id + ' (' + cands.length + ' candidates, perms:' + (validatedPermissions ? 'yes' : 'no') + ')';
      }
      errs.push(c.id + ': result has no figma api');
    } catch (e) {
      errs.push(c.id + ': ' + (e && e.message));
    }
  }
  window.__figmaApiDiag = diag.join(' | ');
  throw new Error('no candidate yielded figma — ' + errs.join(' ; ') + ' [' + diag.join(' | ') + ']');
})()`;

export const FIGMA_API_READY =
  `(() => { const a = window.__figmaPluginApi; return !!a && typeof a.getNodeByIdAsync === 'function' && typeof a.loadFontAsync === 'function'; })()`;

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const args = process.argv.slice(2);
  const opt = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : '1';
  }
  if ((!opt.exe && !opt.attach && !opt.port && !opt.instance) || !opt.eval) {
    process.stderr.write('usage: node cdp-pipe.mjs [--exe <exe>] [--instance <id>] [--engine figma-desktop|chromium] [--port <n>] [--attach] [--url <url>] --eval "<js>" [--bootstrap]\n');
    process.exit(2);
  }
  try {
    const pipe = (opt.port || opt.attach || opt.instance)
      ? await openFigma({
          exe: opt.exe || null,
          url: opt.url || null,
          instanceId: opt.instance || 'default',
          engine: opt.engine || 'figma-desktop',
          ...(opt.port ? { port: Number(opt.port) } : {}),
          attachOnly: Boolean(opt.attach),
        })
      : await openPipe({ exe: opt.exe, url: opt.url || null, engine: opt.engine || 'figma-desktop' });
    if (opt.bootstrap) {
      const verdict = await pipe.evaluate(FIGMA_API_BOOTSTRAP, 30000);
      process.stderr.write(`bootstrap: ${JSON.stringify(verdict)}\n`);
    }
    const fact = await pipe.evaluate(String(opt.eval), opt.timeout ? Number(opt.timeout) * 1000 : 60000);
    process.stdout.write(JSON.stringify({ fact, fileKey: pipe.fileKey(), instanceId: pipe.instanceId?.() }) + '\n');
    await pipe.close();
  } catch (e) {
    process.stderr.write(`cdp-pipe: ${e.message}\n`);
    process.exit(3);
  }
}
