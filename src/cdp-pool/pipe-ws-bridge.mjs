import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createDecoderState, decodeFrames, encodeFrame } from './transport/frame.mjs';

function killProcessTree(pid) {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

export async function openPipeWsBridge({
  exe,
  args = [],
  env,
  windowsHide = false,
  killGraceMs = 3000,
} = {}) {
  if (!exe || typeof exe !== 'string') {
    throw new TypeError('openPipeWsBridge requires a non-empty executable path in opts.exe');
  }
  const extra = Array.isArray(args) ? args.map(String) : [];
  if (extra.some((a) => a === '--remote-debugging-port' || a.startsWith('--remote-debugging-port='))) {
    throw new Error('openPipeWsBridge rejects --remote-debugging-port; pass --remote-debugging-pipe instead');
  }
  const launchArgs = extra.includes('--remote-debugging-pipe')
    ? extra
    : ['--remote-debugging-pipe', ...extra];

  const proc = spawn(exe, launchArgs, {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    env: env || process.env,
    windowsHide,
  });

  const pipeIn = proc.stdio[3] || null;
  const pipeOut = proc.stdio[4] || null;
  if (!pipeIn || !pipeOut) {
    killProcessTree(proc.pid);
    throw new Error('fd3/fd4 CDP pipes did not open');
  }

  let closed = false;
  let exited = false;
  let internalSeq = 1_000_000_000;
  let decoder = createDecoderState();
  const pendingInternal = new Map();
  const clients = new Set();
  const stderrTail = [];

  const cleanupHook = () => killProcessTree(proc.pid);
  process.once('exit', cleanupHook);

  const exitPromise = new Promise((resolveExit) => {
    proc.once('exit', (code, signal) => {
      exited = true;
      for (const [id, entry] of pendingInternal) {
        clearTimeout(entry.timer);
        pendingInternal.delete(id);
        entry.resolve({ ok: false, error: { message: `process exited (${code ?? signal})` } });
      }
      for (const ws of clients) {
        try { ws.close(); } catch {}
      }
      resolveExit({ code, signal });
    });
  });

  proc.stderr?.on('data', (chunk) => {
    stderrTail.push(chunk.toString('utf8'));
    if (stderrTail.length > 32) stderrTail.shift();
  });

  pipeIn.on('error', () => {});
  pipeOut.on('error', () => {});

  pipeOut.on('data', (chunk) => {
    const decoded = decodeFrames(decoder, chunk);
    decoder = decoded.state;
    for (const frame of decoded.frames) {
      if (!frame.ok) continue;
      const msg = frame.message;
      if (msg.id !== undefined && pendingInternal.has(msg.id)) {
        const entry = pendingInternal.get(msg.id);
        pendingInternal.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.resolve({ ok: false, error: msg.error });
        } else {
          entry.resolve({ ok: true, result: msg.result ?? {} });
        }
        continue;
      }
      for (const ws of clients) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(frame.raw);
        }
      }
    }
  });

  function sendRaw(method, params = {}, timeoutMs = 5000) {
    if (closed || exited) {
      return Promise.resolve({ ok: false, error: { message: 'bridge closed' } });
    }
    const id = ++internalSeq;
    return new Promise((resolveRpc) => {
      const timer = setTimeout(() => {
        pendingInternal.delete(id);
        resolveRpc({ ok: false, error: { message: `CDP timeout: ${method}` } });
      }, timeoutMs);
      pendingInternal.set(id, { resolve: resolveRpc, timer });
      try {
        pipeIn.write(encodeFrame({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pendingInternal.delete(id);
        resolveRpc({ ok: false, error: { message: String(err?.message || err) } });
      }
    });
  }

  let port = 0;
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.on('message', (data) => {
      if (closed || exited) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
      const framed = Buffer.allocUnsafe(buf.length + 1);
      buf.copy(framed, 0);
      framed[buf.length] = 0;
      try {
        pipeIn.write(framed);
      } catch {}
    });
    ws.on('close', () => {
      clients.delete(ws);
    });
  });

  const server = http.createServer(async (req, res) => {
    const pathname = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
    if (pathname === '/json/version') {
      const ver = await sendRaw('Browser.getVersion', {}, 5000);
      const info = ver.ok ? ver.result : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        Browser: info.product || 'Chrome/0.0.0.0',
        'Protocol-Version': info.protocolVersion || '1.3',
        'User-Agent': info.userAgent || '',
        'V8-Version': info.jsVersion || '',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser`,
      }));
      return;
    }
    if (pathname === '/json/list' || pathname === '/json') {
      const resTargets = await sendRaw('Target.getTargets', {}, 5000);
      const infos = resTargets.ok && Array.isArray(resTargets.result?.targetInfos) ? resTargets.result.targetInfos : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(infos.map((t) => ({
        id: t.targetId,
        type: t.type,
        title: t.title || '',
        url: t.url || '',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.targetId}`,
      }))));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  port = server.address().port;

  async function close() {
    if (closed) return;
    closed = true;
    process.removeListener('exit', cleanupHook);
    if (!exited) {
      await Promise.race([
        sendRaw('Browser.close', {}, 1500),
        new Promise((r) => setTimeout(r, 1500)),
      ]).catch(() => {});
    }
    for (const ws of clients) {
      try { ws.close(); } catch {}
    }
    await new Promise((r) => wss.close(() => r()));
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
    try { pipeIn.end(); } catch {}
    if (!exited) {
      await Promise.race([
        exitPromise,
        new Promise((r) => setTimeout(r, killGraceMs)),
      ]);
      if (!exited) {
        killProcessTree(proc.pid);
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1000))]);
      }
    }
  }

  return Object.freeze({
    pid: proc.pid,
    proc,
    port,
    httpEndpoint: `http://127.0.0.1:${port}`,
    wsEndpoint: `ws://127.0.0.1:${port}/devtools/browser`,
    stderrTail: () => stderrTail.join(''),
    sendRaw,
    close,
  });
}
