import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCdpLink,
  carrierToLink,
  createPipeApi as createPoolPipeApi,
  openPipe as openPoolPipe,
  openSession as openPoolSession,
  ensureDaemon as ensurePoolDaemon,
  stopDaemon as stopPoolDaemon,
  probeDaemon as probePoolDaemon,
  connectDaemon as connectPoolDaemon,
  listInstances as listPoolInstances,
  findDefaultChromiumExe as findPoolChromiumExe,
} from '../src/cdp-pool/index.mjs';

const FIGMA_TARGET_URLS = ['figma.com/design', 'figma.com/file', 'figma.com/board', 'figma.com'];
const FIGMA_KEY_PATTERN = '\\/(?:design|file|board)\\/([a-zA-Z0-9]+)';

export function figmaInstancesRootDir(overrideDir = null) {
  if (overrideDir) return resolve(overrideDir);
  if (process.env.FIGMA_HEADLESS_INSTANCES_DIR) return resolve(process.env.FIGMA_HEADLESS_INSTANCES_DIR);
  const base = process.env.LOCALAPPDATA || process.env.TMPDIR || tmpdir();
  return join(base, 'figma-headless', 'instances');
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

function killUnmanagedFigma() {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/IM', 'Figma.exe', '/T', '/F'], { stdio: 'ignore' });
    } else {
      spawnSync('pkill', ['-f', 'Figma'], { stdio: 'ignore' });
    }
  } catch {}
}

function figmaKeyFromOpts(opts) {
  return opts?.fileKey ?? opts?.targetKey ?? opts?.key ?? null;
}

function adaptPipe(pipe) {
  if (!pipe) return pipe;
  const wrapTabResult = (rt) => (rt && typeof rt === 'object' ? { ...rt, fileKey: rt.fileKey ?? rt.targetKey ?? fileKeyFromUrl(rt.url) } : rt);
  return {
    ...pipe,
    fileKey: (opts = null) => pipe.targetKey?.(opts) ?? fileKeyFromUrl(pipe.targetUrl?.(opts)),
    listSessions() {
      const res = pipe.listSessions();
      const mapSessions = (r) => ({
        ...r,
        sessions: (r?.sessions || []).map((s) => ({ ...s, fileKey: s.fileKey ?? s.targetKey ?? fileKeyFromUrl(s.url) })),
      });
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
    hostEnv: opts.hostEnv || 'FIGMA_CDP_HOST',
    portEnv: opts.portEnv || 'FIGMA_CDP_PORT',
    findExe: opts.findExe || (engine === 'chromium' ? findDefaultChromiumExe : findDefaultFigmaExe),
    transformLaunchUrl: opts.transformLaunchUrl || (engine === 'chromium' ? (u) => u : toFigmaDeepLink),
    keyFromUrl: opts.keyFromUrl || fileKeyFromUrl,
    keyFromOpts: opts.keyFromOpts || figmaKeyFromOpts,
    pidFromInfo: opts.pidFromInfo || ((info) => info.browserPid ?? info.figmaPid ?? null),
    targetUrlIncludes: opts.targetUrlIncludes ?? FIGMA_TARGET_URLS,
    preferAnyPage: opts.preferAnyPage ?? (engine === 'chromium'),
    keyPattern: opts.keyPattern || FIGMA_KEY_PATTERN,
    bootstrapExpr: opts.bootstrapExpr !== undefined ? opts.bootstrapExpr : (engine === 'figma-desktop' ? FIGMA_API_BOOTSTRAP : null),
    readyExpr: opts.readyExpr !== undefined ? opts.readyExpr : FIGMA_API_READY,
    settleMs: opts.settleMs !== undefined ? opts.settleMs : (engine === 'chromium' ? 300 : 2500),
    onBeforeLaunch: opts.onBeforeLaunch || (engine === 'figma-desktop' ? () => killUnmanagedFigma() : null),
  };
}

export function createPipeApi(opts = {}) {
  return adaptPipe(createPoolPipeApi({
    ...opts,
    keyFromUrl: opts.keyFromUrl || fileKeyFromUrl,
    keyFromOpts: opts.keyFromOpts || figmaKeyFromOpts,
    pidFromInfo: opts.pidFromInfo || ((info) => info.browserPid ?? info.figmaPid ?? null),
    targetUrlIncludes: opts.targetUrlIncludes ?? FIGMA_TARGET_URLS,
  }));
}

export async function openPipe(opts = {}) {
  return adaptPipe(await openPoolPipe(figmaSurfaceOpts(opts)));
}

export async function probeDaemon(opts = {}) {
  const res = await probePoolDaemon({ ...opts, expectedService: 'figma-headless-daemon' });
  if (!res.ok) return res;
  return {
    ...res,
    figmaPid: res.figmaPid ?? res.browserPid ?? null,
    fileKey: res.fileKey ?? res.targetKey ?? fileKeyFromUrl(res.targetUrl),
  };
}

export async function ensureDaemon(opts = {}) {
  const res = await ensurePoolDaemon(figmaSurfaceOpts(opts));
  return { ...res, figmaPid: res.browserPid ?? null };
}

export async function connectDaemon(opts = {}) {
  const res = await connectPoolDaemon(figmaSurfaceOpts(opts));
  return adaptPipe(res);
}

export async function stopDaemon(opts = {}) {
  return stopPoolDaemon(figmaSurfaceOpts(opts));
}

export async function openFigma(opts = {}) {
  const engine = opts.engine || 'figma-desktop';
  const instanceId = opts.instanceId || (engine === 'chromium' ? 'chromium' : 'default');
  return adaptPipe(await openPoolSession(figmaSurfaceOpts({ ...opts, engine, instanceId })));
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

export function listInstances(opts = {}) {
  return listPoolInstances({ rootDir: figmaInstancesRootDir(opts.rootDir ?? null) });
}

export { createCdpLink, carrierToLink };

export const FIGMA_API_BOOTSTRAP = `(function() {
  if (window.__figmaPluginApi && typeof window.__figmaPluginApi.getNodeByIdAsync === 'function' && typeof window.__figmaPluginApi.loadFontAsync === 'function') return 'already available';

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
        window.__figmaPluginApi = api;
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

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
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
