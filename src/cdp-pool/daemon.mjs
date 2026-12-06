import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { openPipe } from './cdp-pipe.mjs';
import {
  findDefaultChromiumExe,
  removeInstanceRecord,
  sanitizeInstanceId,
  writeInstanceRecord,
} from './registry.mjs';

const MAX_BODY_BYTES = 64 * 1024 * 1024;

function parseCliArgs(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        opt[k] = next;
        i++;
      } else {
        opt[k] = '1';
      }
    }
  }
  return opt;
}

function readJsonBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        rejectPromise(new Error(`Request body exceeded ${MAX_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolvePromise(raw ? JSON.parse(raw) : {});
      } catch (e) {
        rejectPromise(new Error(`Invalid JSON body: ${e.message}`));
      }
    });
    req.on('error', rejectPromise);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

const opt = parseCliArgs(process.argv.slice(2));
const instanceId = sanitizeInstanceId(opt['instance-id'] || process.env.CDP_POOL_INSTANCE_ID || 'default');
const engine = opt.engine || 'chromium';
const serviceName = opt.service || 'cdp-pool-daemon';
const rootDir = opt['instances-dir'] ? resolve(String(opt['instances-dir'])) : null;
const port = opt.port !== undefined ? Number(opt.port) : Number(process.env.CDP_POOL_PORT || 19222);
const host = opt.host || process.env.CDP_POOL_HOST || '127.0.0.1';
const exe = opt.exe ? resolve(String(opt.exe)) : (engine === 'chromium' ? findDefaultChromiumExe() : null);
const initialUrl = opt.url || null;
const userDataDir = opt['user-data-dir'] ? resolve(String(opt['user-data-dir'])) : null;
const profileSource = opt['profile-source'] ? resolve(String(opt['profile-source'])) : null;
const headless = opt.headless === 'none' || opt.headless === 'false' ? false : (opt.headless || 'new');
const settleMs = opt['settle-ms'] !== undefined ? Number(opt['settle-ms']) : (engine === 'chromium' ? 300 : 2500);
const bootstrapExpr = opt['bootstrap-expr-b64'] ? Buffer.from(String(opt['bootstrap-expr-b64']), 'base64').toString('utf8') : null;
const readyExpr = opt['ready-expr-b64'] ? Buffer.from(String(opt['ready-expr-b64']), 'base64').toString('utf8') : null;
const targetUrlIncludes = opt['target-url-match'] ? JSON.parse(String(opt['target-url-match'])) : null;
const preferAnyPage = opt['prefer-any-page'] !== undefined ? opt['prefer-any-page'] !== '0' : (engine === 'chromium' || !targetUrlIncludes);
const keyRe = opt['key-regex'] ? new RegExp(String(opt['key-regex'])) : null;
const keyFromUrl = keyRe ? (u) => { const m = String(u || '').match(keyRe); return m ? m[1] : null; } : null;

let cookies = null;
if (opt['cookies-json']) {
  cookies = JSON.parse(String(opt['cookies-json']));
} else if (opt.cookies) {
  cookies = JSON.parse(readFileSync(resolve(String(opt.cookies)), 'utf8'));
}

if (!exe || !existsSync(exe)) {
  process.stderr.write(`daemon: ${engine} executable not found — pass --exe\n`);
  process.exit(2);
}

const pipe = await openPipe({
  engine,
  exe,
  url: initialUrl,
  userDataDir,
  profileSource,
  cookies,
  headless,
  instanceId,
  settleMs,
  targetUrlIncludes,
  preferAnyPage,
  keyFromUrl,
  onError: (fact) => {
    try { process.stderr.write(`daemon-cdp(${instanceId}): ${JSON.stringify(fact)}\n`); } catch {}
  },
});

if (bootstrapExpr) {
  await pipe.evaluate(bootstrapExpr, 15000).catch(() => {});
}

let closing = false;
let rpcQueue = Promise.resolve();
let server = null;

function enqueueRpc(fn) {
  const next = rpcQueue.then(fn, fn);
  rpcQueue = next.then(() => {}, () => {});
  return next;
}

async function handleMethod(method, args = []) {
  if (method === 'evaluate') return await pipe.evaluate(args[0], args[1]);
  if (method === 'listPages') return await pipe.listPages();
  if (method === 'listSessions') return pipe.listSessions();
  if (method === 'attachTab') return await pipe.attachTab(args[0] ?? null, args[1] ?? {});
  if (method === 'detachTab') return await pipe.detachTab(args[0] ?? null);
  if (method === 'openTab') return await pipe.openTab(args[0] ?? 'about:blank', args[1] ?? {});
  if (method === 'retarget') return await pipe.retarget(args[0] ?? null, args[1] ?? {});
  if (method === 'targetUrl') return pipe.targetUrl();
  if (method === 'targetKey') return pipe.targetKey();
  if (method === 'sessionId') return pipe.sessionId();
  if (method === 'screenshot') return await pipe.screenshot(args[0] ?? null);
  if (method === 'cdp') return await pipe.cdp(args[0], args[1], args[2]);
  if (method === 'browser') return await pipe.browser(args[0], args[1], args[2]);
  if (method === 'connected') return pipe.connected();
  if (method === 'pid') return pipe.pid();
  if (method === 'ready') return readyExpr ? await pipe.evaluate(readyExpr, args[0] ?? 8000) : pipe.connected();
  if (method === 'openUrl') {
    if (engine === 'chromium') return await pipe.openTab(args[0] ?? 'about:blank');
    const link = String(args[0] || '').trim();
    if (!link) throw new Error('openUrl requires a URL');
    const p = spawn(exe, [link], { detached: true, stdio: 'ignore', windowsHide: false });
    p.unref();
    return { ok: true, launched: link };
  }
  throw new Error(`Unknown RPC method "${method}"`);
}

function cleanupAndExit(code = 0) {
  removeInstanceRecord(instanceId, rootDir);
  process.exit(code);
}

server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      const sess = pipe.listSessions();
      return sendJson(res, 200, {
        ok: true,
        service: serviceName,
        engine,
        instanceId,
        daemonPid: process.pid,
        browserPid: pipe.pid(),
        connected: pipe.connected(),
        targetUrl: pipe.targetUrl(),
        targetKey: pipe.targetKey(),
        sessions: sess.sessions,
      });
    }
    if (req.method === 'POST' && req.url === '/rpc') {
      const { method, args = [] } = await readJsonBody(req);
      if (!method) return sendJson(res, 400, { ok: false, error: 'method is required' });
      const value = await enqueueRpc(() => handleMethod(method, args));
      return sendJson(res, 200, {
        ok: true,
        value,
        targetUrl: pipe.targetUrl(),
        targetKey: pipe.targetKey(),
      });
    }
    if (req.method === 'POST' && req.url === '/shutdown') {
      closing = true;
      await pipe.close().catch(() => {});
      removeInstanceRecord(instanceId, rootDir);
      sendJson(res, 200, { ok: true, shuttingDown: true, instanceId });
      server.close(() => process.exit(0));
      setTimeout(() => cleanupAndExit(0), 200).unref();
      return;
    }
    return sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
  }
});

const exitMonitor = setInterval(() => {
  if (closing) return;
  if (pipe.exited() || !pipe.pid()) {
    closing = true;
    clearInterval(exitMonitor);
    removeInstanceRecord(instanceId, rootDir);
    try { server.close(() => process.exit(0)); } catch {}
    setTimeout(() => cleanupAndExit(0), 500).unref();
  }
}, 2000);
exitMonitor.unref();

process.once('SIGINT', () => {
  closing = true;
  pipe.close().catch(() => {}).finally(() => cleanupAndExit(0));
});
process.once('SIGTERM', () => {
  closing = true;
  pipe.close().catch(() => {}).finally(() => cleanupAndExit(0));
});

server.listen(port, host, () => {
  const actualPort = server.address()?.port ?? port;
  writeInstanceRecord({
    instanceId,
    engine,
    host,
    port: actualPort,
    daemonPid: process.pid,
    browserPid: pipe.pid(),
    userDataDir,
    profileSource,
    exe,
  }, rootDir);
  process.stdout.write(JSON.stringify({
    ok: true,
    service: serviceName,
    engine,
    instanceId,
    host,
    port: actualPort,
    daemonPid: process.pid,
    browserPid: pipe.pid(),
    targetUrl: pipe.targetUrl(),
  }) + '\n');
});
