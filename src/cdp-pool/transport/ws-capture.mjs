



import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const WS_CAPTURE_PROTOCOL = "cdp-pool.ws-capture";

export class WsCaptureError extends TypeError {
  constructor(code, path, detail) {
    super(`${code} at ${path}: ${detail}`);
    this.name = "WsCaptureError";
    this.code = code;
    this.path = path;
    this.detail = detail;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function normalizeHeaders(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== "object") return [];
  const entries = [];
  if (Array.isArray(rawHeaders)) {
    for (const h of rawHeaders) {
      if (h && typeof h.name === "string" && typeof h.value === "string") {
        entries.push({ name: h.name, value: h.value });
      }
    }
  } else {
    for (const [name, value] of Object.entries(rawHeaders)) {
      if (typeof value === "string") {
        entries.push({ name, value });
      } else if (value !== undefined && value !== null) {
        entries.push({ name, value: String(value) });
      }
    }
  }
  entries.sort((a, b) =>
    compareCodeUnits(a.name, b.name) ||
    compareCodeUnits(a.name, b.name) ||
    compareCodeUnits(a.value, b.value),
  );
  return entries;
}

async function writeWsBlobAtomic(blobsDir, sha, payloadBytes) {
  const blobPath = join(blobsDir, sha);
  try {
    await writeFile(blobPath, payloadBytes, { flag: "wx" });
    return { ok: true, blobPath, deduplicated: false };
  } catch (err) {
    if (!err || err.code !== "EEXIST") {
      return {
        ok: false,
        kind: "blob_write_error",
        sha,
        blobPath,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const existing = await readFile(blobPath);
    const existingSha = sha256Hex(existing);
    if (existingSha !== sha || Buffer.compare(existing, payloadBytes) !== 0) {
      return {
        ok: false,
        kind: "blob_collision",
        sha,
        existingSha,
        blobPath,
        error: `Existing ws blob at ${blobPath} does not match expected sha256 ${sha}`,
      };
    }
    return { ok: true, blobPath, deduplicated: true };
  }
}


export async function attachWebSocketObserver(pipe, options) {
  if (!pipe || typeof pipe.send !== "function" || typeof pipe.onEvent !== "function") {
    throw new WsCaptureError("INVALID_PIPE", "pipe", "attachWebSocketObserver requires a CDP pipe handle with send() and onEvent()");
  }
  if (!isPlainObject(options)) {
    throw new WsCaptureError("INVALID_OPTIONS", "options", "attachWebSocketObserver requires an options object");
  }

  const {
    sessionId,
    outDir = null,
    maxFrames = 5000,
    includePayloadBase64 = !outDir,
    timeoutMs = 15000,
  } = options;

  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new WsCaptureError("MISSING_SESSION_ID", "options.sessionId", "attachWebSocketObserver requires an explicit non-empty sessionId");
  }
  if (outDir !== null && (typeof outDir !== "string" || outDir.length === 0)) {
    throw new WsCaptureError("INVALID_OUT_DIR", "options.outDir", "outDir must be a non-empty string or null");
  }
  if (!Number.isInteger(maxFrames) || maxFrames < 0) {
    throw new WsCaptureError("INVALID_OPTIONS", "options.maxFrames", "maxFrames must be a non-negative integer");
  }
  if (typeof includePayloadBase64 !== "boolean") {
    throw new WsCaptureError("INVALID_OPTIONS", "options.includePayloadBase64", "includePayloadBase64 must be a boolean");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new WsCaptureError("INVALID_OPTIONS", "options.timeoutMs", "timeoutMs must be a positive finite number");
  }

  const absOutDir = outDir ? resolve(outDir) : null;
  const blobsDir = absOutDir ? join(absOutDir, "ws-blobs") : null;
  const manifestPath = absOutDir ? join(absOutDir, "ws-manifest.json") : null;
  if (blobsDir) {
    await mkdir(blobsDir, { recursive: true });
  }

  const sockets = new Map();
  const frames = [];
  const inFlight = new Set();
  const errors = [];
  let seq = 0;
  let stopped = false;
  let stopPromise = null;
  let completedStopResult = null;

  function ensureSocket(requestId) {
    let sock = sockets.get(requestId);
    if (!sock) {
      sock = {
        requestId,
        url: "",
        handshakeStatus: null,
        handshakeStatusText: null,
        handshakeHeaders: [],
        closed: false,
      };
      sockets.set(requestId, sock);
    }
    return sock;
  }

  function recordFrame(entry) {
    if (maxFrames === 0) return;
    if (frames.length >= maxFrames) {
      frames.shift();
    }
    frames.push(entry);
  }

  const unsub = pipe.onEvent((event) => {
    if (stopped) return;
    if ((event.sessionId ?? null) !== sessionId) return;
    const params = event.params && typeof event.params === "object" ? event.params : {};
    const requestId = params.requestId;
    if (typeof requestId !== "string" || requestId.length === 0) return;

    if (event.method === "Network.webSocketCreated") {
      const sock = ensureSocket(requestId);
      if (typeof params.url === "string") sock.url = params.url;
      return;
    }

    if (event.method === "Network.webSocketHandshakeResponseReceived") {
      const sock = ensureSocket(requestId);
      const resp = params.response && typeof params.response === "object" ? params.response : {};
      if (typeof resp.status === "number") sock.handshakeStatus = resp.status;
      if (typeof resp.statusText === "string") sock.handshakeStatusText = resp.statusText;
      sock.handshakeHeaders = normalizeHeaders(resp.headers);
      return;
    }

    if (event.method === "Network.webSocketClosed") {
      const sock = ensureSocket(requestId);
      sock.closed = true;
      return;
    }

    if (event.method === "Network.webSocketFrameSent" || event.method === "Network.webSocketFrameReceived") {
      const sock = ensureSocket(requestId);
      const direction = event.method === "Network.webSocketFrameSent" ? "sent" : "received";
      const frameObj = params.response && typeof params.response === "object" ? params.response : {};
      const opcode = typeof frameObj.opcode === "number" ? frameObj.opcode : null;
      const mask = typeof frameObj.mask === "boolean" ? frameObj.mask : null;
      const rawPayload = typeof frameObj.payloadData === "string" ? frameObj.payloadData : "";

      
      
      const payloadBytes = opcode === 1
        ? Buffer.from(rawPayload, "utf8")
        : Buffer.from(rawPayload, "base64");

      const payloadSha256 = sha256Hex(payloadBytes);
      const frameSeq = ++seq;

      const entry = {
        seq: frameSeq,
        requestId,
        url: sock.url,
        direction,
        opcode,
        mask,
        payloadLength: payloadBytes.length,
        payloadSha256,
      };
      if (includePayloadBase64) {
        entry.payloadBase64 = payloadBytes.toString("base64");
      }
      if (blobsDir) {
        const blobPath = join(blobsDir, payloadSha256);
        entry.blobPath = blobPath;
        const task = writeWsBlobAtomic(blobsDir, payloadSha256, payloadBytes)
          .then((res) => {
            if (!res.ok) {
              errors.push({
                kind: res.kind,
                seq: frameSeq,
                requestId,
                sha256: payloadSha256,
                error: res.error,
              });
            }
          })
          .catch((err) => {
            errors.push({
              kind: "blob_write_exception",
              seq: frameSeq,
              requestId,
              sha256: payloadSha256,
              error: err instanceof Error ? err.message : String(err),
            });
          })
          .finally(() => {
            inFlight.delete(task);
          });
        inFlight.add(task);
      }

      recordFrame(entry);
    }
  });

  const enableResult = await pipe.send("Network.enable", {}, { sessionId, timeoutMs });
  if (!enableResult.ok) {
    stopped = true;
    unsub();
    return Object.freeze({
      ok: false,
      sessionId,
      outDir: absOutDir,
      enableResult,
      log: () => [],
      sockets: () => [],
      async stop() {
        return {
          ok: false,
          alreadyStopped: true,
          frameCount: 0,
          socketCount: 0,
          manifestPath: null,
          errors: [{ kind: "network_enable_failed", error: enableResult }],
          disableResult: null,
        };
      },
    });
  }

  function snapshotSockets() {
    return [...sockets.values()]
      .sort((a, b) => compareCodeUnits(a.requestId, b.requestId))
      .map((s) => ({
        requestId: s.requestId,
        url: s.url,
        handshakeStatus: s.handshakeStatus,
        handshakeStatusText: s.handshakeStatusText,
        handshakeHeaders: s.handshakeHeaders.map((h) => ({ name: h.name, value: h.value })),
        closed: s.closed,
      }));
  }

  function log() {
    return frames.map((f) => ({ ...f }));
  }

  function stop({ timeoutMs: stopTimeoutMs = timeoutMs } = {}) {
    if (!Number.isFinite(stopTimeoutMs) || stopTimeoutMs <= 0) {
      throw new WsCaptureError("INVALID_OPTIONS", "stop.timeoutMs", "stop timeoutMs must be a positive finite number");
    }
    if (completedStopResult) {
      return Promise.resolve({ ...completedStopResult, alreadyStopped: true });
    }
    if (stopPromise) {
      return stopPromise.then((res) => ({ ...res, alreadyStopped: true }));
    }

    stopped = true;
    unsub();

    stopPromise = (async () => {
      if (inFlight.size > 0) {
        let timedOut = false;
        let flushTimer;
        try {
          await Promise.race([
            Promise.allSettled([...inFlight]),
            new Promise((resolveTimer) => {
              flushTimer = setTimeout(() => {
                timedOut = true;
                resolveTimer();
              }, stopTimeoutMs);
            }),
          ]);
        } finally {
          clearTimeout(flushTimer);
        }
        if (timedOut && inFlight.size > 0) {
          errors.push({
            kind: "flush_timeout",
            pendingCount: inFlight.size,
            timeoutMs: stopTimeoutMs,
          });
        }
      }

      const disableResult = await pipe.send("Network.disable", {}, { sessionId, timeoutMs: stopTimeoutMs });
      const socketList = snapshotSockets();
      const frameList = log();

      if (manifestPath) {
        const manifest = {
          protocol: WS_CAPTURE_PROTOCOL,
          sockets: socketList,
          frames: frameList,
        };
        await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      }

      const result = {
        ok: errors.length === 0,
        alreadyStopped: false,
        frameCount: frameList.length,
        socketCount: socketList.length,
        manifestPath,
        errors: [...errors],
        disableResult,
      };
      completedStopResult = result;
      return result;
    })();

    return stopPromise;
  }

  return Object.freeze({
    ok: true,
    sessionId,
    outDir: absOutDir,
    enableResult,
    log,
    sockets: snapshotSockets,
    stop,
  });
}
