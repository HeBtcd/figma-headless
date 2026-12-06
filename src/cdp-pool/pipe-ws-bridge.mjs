import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createDecoderState, decodeFrames, encodeFrame } from './frame.mjs';

export function killProcessTree(pid) {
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
  port: requestedPort = 0,
  windowsHide = false,
  killGraceMs = 3000,
  healthInfo = null,
  onShutdown = null,
} = {}) {
  if (!exe || typeof exe !== 'string') {
    throw new TypeError('openPipeWsBridge requires a non-empty executable path in opts.exe');
  }
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new RangeError(`openPipeWsBridge port must be an integer 0..65535, got ${requestedPort}`);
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
  let closing = false;
  let exited = false;
  let closePromise = null;
  let pipeWriteError = null;
  let malformedFrames = 0;
  let lastFrameError = null;
  let internalSeq = 1_000_000_000;
  let bridgeSeq = 0;
  let decoder = createDecoderState();
  const pendingInternal = new Map();
  const pendingClients = new Map();
  const clients = new Set();
  const privatePageSessionIds = new Set();
  const privatePendingTargetAttaches = new Map();
  const wsOwnedSessions = new Map();
  const wsAttachReqIds = new Map();
  const wsPendingTargetAttaches = new Map();
  const stderrTail = [];

  function pushPendingTarget(map, targetId, owner) {
    if (!targetId) return;
    let queue = map.get(targetId);
    if (!queue) {
      queue = [];
      map.set(targetId, queue);
    }
    queue.push(owner);
  }

  function shiftPendingTarget(map, targetId) {
    if (!targetId) return null;
    const queue = map.get(targetId);
    if (!queue || queue.length === 0) return null;
    const owner = queue.shift();
    if (queue.length === 0) map.delete(targetId);
    return owner;
  }

  function removePendingTarget(map, targetId, owner) {
    if (!targetId) return;
    const queue = map.get(targetId);
    if (!queue) return;
    const idx = queue.indexOf(owner);
    if (idx !== -1) queue.splice(idx, 1);
    if (queue.length === 0) map.delete(targetId);
  }

  const cleanupHook = () => killProcessTree(proc.pid);
  process.once('exit', cleanupHook);

  function failAllPending(message) {
    for (const [id, entry] of pendingInternal) {
      clearTimeout(entry.timer);
      pendingInternal.delete(id);
      entry.resolve({ ok: false, error: { message } });
    }
    for (const [bId, waiter] of pendingClients) {
      pendingClients.delete(bId);
      if (waiter.ws.readyState === WebSocket.OPEN) {
        waiter.ws.send(JSON.stringify({ id: waiter.clientId, error: { code: -32000, message } }));
      }
    }
  }

  const exitPromise = new Promise((resolveExit) => {
    proc.once('exit', (code, signal) => {
      exited = true;
      failAllPending(`process exited (${code ?? signal})`);
      for (const client of clients) {
        try { client.ws.close(); } catch {}
      }
      resolveExit({ code, signal });
    });
  });

  proc.stderr?.on('data', (chunk) => {
    stderrTail.push(chunk.toString('utf8'));
    if (stderrTail.length > 32) stderrTail.shift();
  });

  pipeIn.on('error', (err) => {
    const msg = String(err?.message || err || 'pipeIn error');
    pipeWriteError = msg;
    failAllPending(msg);
  });
  pipeOut.on('error', (err) => {
    const msg = String(err?.message || err || 'pipeOut error');
    stderrTail.push(msg);
    if (stderrTail.length > 32) stderrTail.shift();
  });

  pipeOut.on('data', (chunk) => {
    const decoded = decodeFrames(decoder, chunk);
    decoder = decoded.state;
    for (const frame of decoded.frames) {
      if (!frame.ok) {
        malformedFrames += 1;
        lastFrameError = `${frame.kind}: ${frame.error}`;
        stderrTail.push(lastFrameError);
        if (stderrTail.length > 32) stderrTail.shift();
        continue;
      }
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
      if (msg.id !== undefined && pendingClients.has(msg.id)) {
        const waiter = pendingClients.get(msg.id);
        pendingClients.delete(msg.id);
        if (wsAttachReqIds.has(msg.id)) {
          const { owner, targetId: reqTargetId } = wsAttachReqIds.get(msg.id);
          wsAttachReqIds.delete(msg.id);
          if (msg.error) {
            removePendingTarget(wsPendingTargetAttaches, reqTargetId, owner);
          } else if (msg.result?.sessionId) {
            removePendingTarget(wsPendingTargetAttaches, reqTargetId, owner);
            wsOwnedSessions.set(msg.result.sessionId, owner);
          }
        }
        if (waiter.ws.readyState === WebSocket.OPEN) {
          const outMsg = { ...msg, id: waiter.clientId };
          if (waiter.pageSessionId && outMsg.sessionId === waiter.pageSessionId) {
            delete outMsg.sessionId;
          }
          waiter.ws.send(JSON.stringify(outMsg));
        }
        continue;
      }
      if (msg.method === 'Target.attachedToTarget') {
        const sid = msg.params?.sessionId;
        const tid = msg.params?.targetInfo?.targetId;
        if (sid && privatePageSessionIds.has(sid)) {
          continue;
        }
        if (shiftPendingTarget(privatePendingTargetAttaches, tid)) {
          if (sid) privatePageSessionIds.add(sid);
          continue;
        }
        if (sid && wsOwnedSessions.has(sid)) {
          const owner = wsOwnedSessions.get(sid);
          if (owner.ws.readyState === WebSocket.OPEN) owner.ws.send(frame.raw);
          continue;
        }
        const pendingOwner = shiftPendingTarget(wsPendingTargetAttaches, tid);
        if (pendingOwner) {
          if (sid) wsOwnedSessions.set(sid, pendingOwner);
          if (pendingOwner.ws.readyState === WebSocket.OPEN) pendingOwner.ws.send(frame.raw);
          continue;
        }
      }
      if (msg.method === 'Target.detachedFromTarget') {
        const sid = msg.params?.sessionId;
        if (sid && privatePageSessionIds.has(sid)) {
          privatePageSessionIds.delete(sid);
          continue;
        }
        if (sid && wsOwnedSessions.has(sid)) {
          const owner = wsOwnedSessions.get(sid);
          wsOwnedSessions.delete(sid);
          if (owner.ws.readyState === WebSocket.OPEN) {
            owner.ws.send(frame.raw);
          }
          continue;
        }
      }
      if (msg.sessionId && wsOwnedSessions.has(msg.sessionId)) {
        const owner = wsOwnedSessions.get(msg.sessionId);
        if (owner.ws.readyState === WebSocket.OPEN) {
          owner.ws.send(frame.raw);
        }
        continue;
      }
      for (const client of clients) {
        if (client.ws.readyState !== WebSocket.OPEN) continue;
        if (client.pageSessionId) {
          if (msg.sessionId !== client.pageSessionId) continue;
          const outEvt = { ...msg };
          delete outEvt.sessionId;
          client.ws.send(JSON.stringify(outEvt));
        } else {
          client.ws.send(frame.raw);
        }
      }
    }
  });

  function sendRaw(method, params = {}, timeoutMs = 5000, sessionId = null) {
    if (closed || exited || (closing && method !== 'Browser.close')) {
      return Promise.resolve({ ok: false, error: { message: 'bridge closed' } });
    }
    if (pipeWriteError || pipeIn.destroyed || !pipeIn.writable) {
      return Promise.resolve({ ok: false, error: { message: pipeWriteError || 'pipeIn not writable' } });
    }
    const id = ++internalSeq;
    const framePayload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolveRpc) => {
      let settled = false;
      const settle = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pendingInternal.delete(id);
        resolveRpc(val);
      };
      const timer = setTimeout(() => {
        settle({ ok: false, error: { message: `CDP timeout: ${method}` } });
      }, timeoutMs);
      pendingInternal.set(id, { resolve: settle, timer });
      try {
        pipeIn.write(encodeFrame(framePayload), (err) => {
          if (err) settle({ ok: false, error: { message: String(err?.message || err) } });
        });
      } catch (err) {
        settle({ ok: false, error: { message: String(err?.message || err) } });
      }
    });
  }

  let port = 0;
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws, _req, route = { kind: 'browser', targetId: null, pageSessionId: null }) => {
    const client = {
      ws,
      kind: route?.kind || 'browser',
      targetId: route?.targetId || null,
      pageSessionId: route?.pageSessionId || null,
    };
    clients.add(client);
    ws.on('message', (data) => {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ error: { code: -32700, message: 'Parse error' } }));
        }
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;
      if (closed || closing || exited || pipeWriteError || pipeIn.destroyed || !pipeIn.writable) {
        if (parsed.id !== undefined && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id: parsed.id, error: { code: -32000, message: pipeWriteError || 'bridge closed' } }));
        }
        return;
      }
      const outbound = client.pageSessionId
        ? { ...parsed, sessionId: parsed.sessionId ?? client.pageSessionId }
        : parsed;
      if (parsed.id !== undefined) {
        const bridgeId = ++bridgeSeq;
        pendingClients.set(bridgeId, { ws, clientId: parsed.id, pageSessionId: client.pageSessionId });
        if (!client.pageSessionId && outbound.method === 'Target.attachToTarget') {
          const reqTargetId = outbound.params?.targetId || null;
          wsAttachReqIds.set(bridgeId, { owner: client, targetId: reqTargetId });
          pushPendingTarget(wsPendingTargetAttaches, reqTargetId, client);
        }
        const replyWriteErr = (err) => {
          if (!pendingClients.has(bridgeId)) return;
          pendingClients.delete(bridgeId);
          const pendingAttach = wsAttachReqIds.get(bridgeId);
          if (pendingAttach) {
            wsAttachReqIds.delete(bridgeId);
            removePendingTarget(wsPendingTargetAttaches, pendingAttach.targetId, pendingAttach.owner);
          }
          const msg = String(err?.message || err || 'pipeIn write failed');
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ id: parsed.id, error: { code: -32000, message: msg } }));
          }
        };
        try {
          pipeIn.write(encodeFrame({ ...outbound, id: bridgeId }), (err) => {
            if (err) replyWriteErr(err);
          });
        } catch (err) {
          replyWriteErr(err);
        }
        return;
      }
      try {
        pipeIn.write(encodeFrame(outbound), () => {});
      } catch {}
    });
    ws.on('close', () => {
      clients.delete(client);
      for (const [bId, entry] of pendingClients) {
        if (entry.ws === ws) {
          pendingClients.delete(bId);
          wsAttachReqIds.delete(bId);
        }
      }
      for (const [sid, owner] of wsOwnedSessions) {
        if (owner === client) {
          wsOwnedSessions.delete(sid);
          if (!closed && !closing && !exited) {
            sendRaw('Target.detachFromTarget', { sessionId: sid }, 2000).catch(() => {});
          }
        }
      }
      if (client.pageSessionId) {
        privatePageSessionIds.delete(client.pageSessionId);
        if (!closed && !closing && !exited) {
          sendRaw('Target.detachFromTarget', { sessionId: client.pageSessionId }, 2000).catch(() => {});
        }
      }
    });
  });

  const server = http.createServer(async (req, res) => {
    const pathname = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
    if (pathname === '/health') {
      if (closed || closing || exited || pipeWriteError) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          connected: false,
          error: pipeWriteError || (exited ? 'browser exited' : 'bridge closed'),
          pid: proc.pid,
          browserPid: proc.pid,
          port,
        }));
        return;
      }
      let extraInfo = {};
      try {
        extraInfo = typeof healthInfo === 'function' ? ((await healthInfo()) || {}) : (healthInfo || {});
        if (extraInfo.ok === false) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            connected: false,
            pid: proc.pid,
            browserPid: proc.pid,
            port,
            ...extraInfo,
            ok: false,
          }));
          return;
        }
      } catch (err) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          connected: false,
          error: String(err?.message || err),
          pid: proc.pid,
          browserPid: proc.pid,
          port,
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        connected: true,
        pid: proc.pid,
        browserPid: proc.pid,
        port,
        httpEndpoint: `http://127.0.0.1:${port}`,
        wsEndpoint: `ws://127.0.0.1:${port}/devtools/browser`,
        ...(malformedFrames > 0 ? { malformedFrames, lastFrameError } : {}),
        ...extraInfo,
      }));
      return;
    }
    if (pathname === '/shutdown' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      queueMicrotask(() => {
        if (typeof onShutdown === 'function') onShutdown();
        else close();
      });
      return;
    }
    if (pathname === '/json/version') {
      const ver = await sendRaw('Browser.getVersion', {}, 5000);
      if (!ver.ok) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: ver.error }));
        return;
      }
      const info = ver.result || {};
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
      if (!resTargets.ok) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: resTargets.error }));
        return;
      }
      const infos = Array.isArray(resTargets.result?.targetInfos) ? resTargets.result.targetInfos : [];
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

  server.on('upgrade', async (req, socket, head) => {
    const pathname = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
    if (pathname === '/' || pathname === '/devtools/browser' || pathname.startsWith('/devtools/browser/')) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, { kind: 'browser', targetId: null, pageSessionId: null });
      });
      return;
    }
    const pageMatch = /^\/devtools\/page\/([^/]+)$/.exec(pathname);
    if (!pageMatch) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (closed || closing || exited) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let targetId;
    try {
      targetId = decodeURIComponent(pageMatch[1]);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let aborted = false;
    const onAbort = () => { aborted = true; };
    socket.once('close', onAbort);
    const privMarker = {};
    pushPendingTarget(privatePendingTargetAttaches, targetId, privMarker);
    const attached = await sendRaw('Target.attachToTarget', { targetId, flatten: true }, 5000);
    removePendingTarget(privatePendingTargetAttaches, targetId, privMarker);
    socket.removeListener('close', onAbort);
    if (!attached.ok || !attached.result?.sessionId) {
      if (!aborted && !socket.destroyed) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
      return;
    }
    const pageSessionId = attached.result.sessionId;
    privatePageSessionIds.add(pageSessionId);
    if (aborted || socket.destroyed) {
      privatePageSessionIds.delete(pageSessionId);
      sendRaw('Target.detachFromTarget', { sessionId: pageSessionId }, 2000).catch(() => {});
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, { kind: 'page', targetId, pageSessionId });
    });
  });

  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(requestedPort, '127.0.0.1', () => {
        server.removeListener('error', rejectListen);
        resolveListen();
      });
    });
  } catch (err) {
    process.removeListener('exit', cleanupHook);
    killProcessTree(proc.pid);
    throw err;
  }
  port = server.address().port;

  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closing = true;
      process.removeListener('exit', cleanupHook);
      if (!exited) {
        await Promise.race([
          sendRaw('Browser.close', {}, 1500),
          exitPromise,
          new Promise((r) => setTimeout(r, 1500)),
        ]).catch(() => {});
      }
      closed = true;
      failAllPending('bridge closed');
      for (const client of clients) {
        try { client.ws.close(); } catch {}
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
    })();
    return closePromise;
  }

  return Object.freeze({
    pid: proc.pid,
    proc,
    port,
    httpEndpoint: `http://127.0.0.1:${port}`,
    wsEndpoint: `ws://127.0.0.1:${port}/devtools/browser`,
    exitPromise,
    stderrTail: () => stderrTail.join(''),
    sendRaw,
    close,
  });
}
