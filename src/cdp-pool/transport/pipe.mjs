


import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  buildCdpRequest,
  buildLaunchArgs,
  classifyCdpFrame,
  createDecoderState,
  decodeFrames,
  encodeFrame,
  flushDecoder,
} from "./frame.mjs";
import {
  matchFetchRule,
  parseFetchPatterns,
  parseFetchRules,
  toCdpContinueParams,
  toCdpFailParams,
  toCdpFulfillParams,
} from "./fetch.mjs";

function appendCappedUtf8(chunks, state, buf, maxBytes) {
  if (maxBytes <= 0 || buf.length === 0) return;
  chunks.push(buf);
  state.total += buf.length;
  while (state.total > maxBytes && chunks.length > 0) {
    const excess = state.total - maxBytes;
    const head = chunks[0];
    if (head.length <= excess) {
      chunks.shift();
      state.total -= head.length;
    } else {
      chunks[0] = head.subarray(excess);
      state.total -= excess;
    }
  }
}

function readCappedUtf8(chunks) {
  if (chunks.length === 0) return "";
  return Buffer.concat(chunks).toString("utf8");
}

async function rmWithRetries(path, { attempts = 8, delayMs = 150 } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    try {
      await rm(path, { recursive: true, force: true });
      return null;
    } catch (err) {
      lastError = err;
      if (i + 1 < attempts) await new Promise((resolveTimer) => setTimeout(resolveTimer, delayMs));
    }
  }
  return lastError;
}

function isSameOrNested(pathA, pathB) {
  const a = resolve(pathA);
  const b = resolve(pathB);
  if (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b) {
    return true;
  }
  const relAB = relative(a, b);
  const relBA = relative(b, a);
  return (relAB !== "" && !relAB.startsWith("..") && !isAbsolute(relAB)) ||
    (relBA !== "" && !relBA.startsWith("..") && !isAbsolute(relBA));
}

export async function copySeedProfileReadOnly(seedProfileDir, targetUserDataDir, seedProfilePaths) {
  if (isSameOrNested(seedProfileDir, targetUserDataDir)) {
    throw new Error("seedProfileDir must not equal or overlap with userDataDir");
  }
  const srcStat = await stat(seedProfileDir);
  if (!srcStat.isDirectory()) {
    throw new Error(`seedProfileDir is not a directory: ${seedProfileDir}`);
  }

  if (seedProfilePaths === null || seedProfilePaths === undefined) {
    await cp(seedProfileDir, targetUserDataDir, {
      recursive: true,
      force: true,
      errorOnExist: false,
      preserveTimestamps: true,
    });
    return;
  }

  if (!Array.isArray(seedProfilePaths) || !seedProfilePaths.every((p) => typeof p === "string" && p.length > 0)) {
    throw new TypeError("seedProfilePaths must be an array of non-empty relative path strings");
  }

  const rootSrc = resolve(seedProfileDir);
  const rootDst = resolve(targetUserDataDir);

  for (const relPath of seedProfilePaths) {
    if (isAbsolute(relPath)) {
      throw new TypeError(`seedProfilePaths entry must be relative: ${relPath}`);
    }
    const srcPath = resolve(rootSrc, relPath);
    const dstPath = resolve(rootDst, relPath);
    const relCheck = relative(rootSrc, srcPath);
    if (relCheck.startsWith("..") || isAbsolute(relCheck)) {
      throw new TypeError(`seedProfilePaths entry escapes seedProfileDir: ${relPath}`);
    }
    await mkdir(dirname(dstPath), { recursive: true });
    await cp(srcPath, dstPath, {
      recursive: true,
      force: true,
      errorOnExist: false,
      preserveTimestamps: true,
    });
  }
}

function forceKillProcessTree(pid, proc) {
  return new Promise((resolveKill) => {
    if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => {
        try { proc.kill("SIGKILL"); } catch {}
        resolveKill();
      });
      killer.once("close", () => resolveKill());
      return;
    }
    try { proc.kill("SIGKILL"); } catch {}
    resolveKill();
  });
}


export async function spawnCdpPipe(options) {
  if (!options || typeof options !== "object") {
    throw new TypeError("spawnCdpPipe requires an options object");
  }
  const {
    executablePath,
    headless = "new",
    extraArgs = [],
    url = null,
    userDataDir: explicitUserDataDir = null,
    tempRoot = null,
    cleanupUserDataDir = !explicitUserDataDir,
    seedProfileDir = null,
    seedProfilePaths = null,
    env = undefined,
    cwd = undefined,
    windowsHide = true,
    maxOutputBytes = 65536,
  } = options;

  if (typeof executablePath !== "string" || executablePath.length === 0) {
    throw new TypeError("spawnCdpPipe requires an explicit non-empty executablePath");
  }
  if (explicitUserDataDir !== null && (typeof explicitUserDataDir !== "string" || explicitUserDataDir.length === 0)) {
    throw new TypeError("userDataDir must be a non-empty string when provided");
  }
  if (seedProfileDir !== null && (typeof seedProfileDir !== "string" || seedProfileDir.length === 0)) {
    throw new TypeError("seedProfileDir must be a non-empty string when provided");
  }
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new TypeError("maxOutputBytes must be a non-negative integer");
  }

  let userDataDir = explicitUserDataDir;
  let createdEphemeralDir = false;

  if (!userDataDir) {
    const baseTmp = tempRoot || tmpdir();
    await mkdir(baseTmp, { recursive: true });
    userDataDir = await mkdtemp(join(baseTmp, "cdp-pool-"));
    createdEphemeralDir = true;
  } else {
    await mkdir(userDataDir, { recursive: true });
  }

  let args;
  try {
    args = buildLaunchArgs({ userDataDir, headless, extraArgs, url });
    if (seedProfileDir) {
      await copySeedProfileReadOnly(seedProfileDir, userDataDir, seedProfilePaths);
    }
  } catch (err) {
    if (createdEphemeralDir) {
      await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }

  const proc = spawn(executablePath, args, {
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    windowsHide: Boolean(windowsHide),
    env,
    cwd,
  });

  
  try {
    await new Promise((resolveSpawn, rejectSpawn) => {
      const onSpawn = () => {
        proc.off("error", onError);
        resolveSpawn();
      };
      const onError = (err) => {
        proc.off("spawn", onSpawn);
        rejectSpawn(err);
      };
      proc.once("spawn", onSpawn);
      proc.once("error", onError);
    });
  } catch (err) {
    if (createdEphemeralDir) {
      await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }

  const pipeIn = proc.stdio[3];
  const pipeOut = proc.stdio[4];
  if (!pipeIn || !pipeOut) {
    await forceKillProcessTree(proc.pid, proc);
    if (createdEphemeralDir) {
      await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
    throw new Error("fd3/fd4 CDP pipe streams failed to open");
  }

  const pid = proc.pid;
  let nextId = 0;
  let decoderState = createDecoderState();
  let closed = false;
  let exitInfo = null;
  let closePromise = null;

  const stdoutChunks = [];
  const stdoutState = { total: 0 };
  const stderrChunks = [];
  const stderrState = { total: 0 };

  const pending = new Map();
  const eventListeners = new Set();
  const protocolErrorListeners = new Set();
  const exitListeners = new Set();

  let resolveProcessClosed;
  const processClosedPromise = new Promise((r) => {
    resolveProcessClosed = r;
  });

  if (proc.stdout) {
    proc.stdout.on("data", (chunk) => appendCappedUtf8(stdoutChunks, stdoutState, chunk, maxOutputBytes));
  }
  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => appendCappedUtf8(stderrChunks, stderrState, chunk, maxOutputBytes));
  }

  function emitProtocolError(errObj) {
    for (const listener of protocolErrorListeners) {
      listener(errObj);
    }
  }

  function emitEvent(eventObj) {
    for (const listener of eventListeners) {
      listener(eventObj);
    }
  }

  function failAllPending(reason) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve({
        ok: false,
        kind: "closed",
        id,
        method: entry.method,
        sessionId: entry.sessionId,
        exit: exitInfo,
        stderr: readCappedUtf8(stderrChunks),
        reason,
      });
    }
  }

  pipeIn.on("error", (err) => {
    emitProtocolError({
      kind: "pipe_in_error",
      error: err instanceof Error ? err.message : String(err),
    });
  });

  pipeOut.on("error", (err) => {
    emitProtocolError({
      kind: "pipe_out_error",
      error: err instanceof Error ? err.message : String(err),
    });
  });

  pipeOut.on("data", (chunk) => {
    const decoded = decodeFrames(decoderState, chunk);
    decoderState = decoded.state;

    for (const frame of decoded.frames) {
      if (!frame.ok) {
        emitProtocolError(frame);
        continue;
      }

      const classified = classifyCdpFrame(frame.message);
      if (classified.kind === "response_ok" || classified.kind === "response_error") {
        const entry = pending.get(classified.id);
        if (!entry) {
          emitProtocolError({
            kind: "unmatched_response",
            id: classified.id,
            raw: classified.raw,
            error: `Received CDP response for unknown id ${classified.id}`,
          });
          continue;
        }
        clearTimeout(entry.timer);
        pending.delete(classified.id);
        if (classified.kind === "response_error") {
          entry.resolve({
            ok: false,
            kind: "cdp_error",
            id: classified.id,
            method: entry.method,
            sessionId: classified.sessionId ?? entry.sessionId,
            error: classified.error,
            raw: classified.raw,
          });
        } else {
          entry.resolve({
            ok: true,
            id: classified.id,
            method: entry.method,
            sessionId: classified.sessionId ?? entry.sessionId,
            result: classified.result,
            raw: classified.raw,
          });
        }
      } else if (classified.kind === "event") {
        emitEvent({
          method: classified.method,
          params: classified.params,
          sessionId: classified.sessionId,
          raw: classified.raw,
        });
      } else {
        emitProtocolError({
          kind: "unknown_frame",
          raw: classified.raw,
          error: "CDP frame had neither numeric id nor string method",
        });
      }
    }
  });

  pipeOut.on("end", () => {
    const trailing = flushDecoder(decoderState);
    if (trailing.hasTrailingData) {
      emitProtocolError({
        kind: "truncated_frame",
        pendingBytes: trailing.pendingBytes,
        rawBytes: trailing.rawBytes,
        error: `Pipe ended with ${trailing.pendingBytes} unterminated bytes`,
      });
    }
  });

  proc.once("exit", (code, signal) => {
    closed = true;
    exitInfo = { code, signal };
    failAllPending("process_exit");
  });

  proc.once("close", (code, signal) => {
    closed = true;
    if (!exitInfo) exitInfo = { code, signal };
    failAllPending("process_close");
    const fact = {
      code: exitInfo.code,
      signal: exitInfo.signal,
      stderr: readCappedUtf8(stderrChunks),
      stdout: readCappedUtf8(stdoutChunks),
    };
    for (const listener of exitListeners) {
      listener(fact);
    }
    resolveProcessClosed(fact);
  });

  proc.on("error", (err) => {
    emitProtocolError({
      kind: "process_error",
      error: err instanceof Error ? err.message : String(err),
    });
  });

  
  function send(method, params = undefined, { sessionId = null, timeoutMs = 15000 } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError("send timeoutMs must be a positive finite number");
    }
    const id = ++nextId;
    const request = buildCdpRequest(id, method, params, sessionId);
    const frame = encodeFrame(request);

    if (closed || pipeIn.destroyed || !pipeIn.writable) {
      return Promise.resolve({
        ok: false,
        kind: "closed",
        id,
        method,
        sessionId: sessionId ?? null,
        exit: exitInfo,
        stderr: readCappedUtf8(stderrChunks),
      });
    }

    return new Promise((resolveSend) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        resolveSend({
          ok: false,
          kind: "timeout",
          id,
          method,
          sessionId: sessionId ?? null,
          timeoutMs,
        });
      }, timeoutMs);

      pending.set(id, {
        resolve: resolveSend,
        timer,
        method,
        sessionId: sessionId ?? null,
      });

      try {
        pipeIn.write(frame, (writeErr) => {
          if (!writeErr) return;
          const entry = pending.get(id);
          if (!entry) return;
          clearTimeout(entry.timer);
          pending.delete(id);
          resolveSend({
            ok: false,
            kind: "write_error",
            id,
            method,
            sessionId: sessionId ?? null,
            error: writeErr instanceof Error ? writeErr.message : String(writeErr),
          });
        });
      } catch (writeErr) {
        const entry = pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          pending.delete(id);
        }
        resolveSend({
          ok: false,
          kind: "write_error",
          id,
          method,
          sessionId: sessionId ?? null,
          error: writeErr instanceof Error ? writeErr.message : String(writeErr),
        });
      }
    });
  }

  function onEvent(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("onEvent listener must be a function");
    }
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
    };
  }

  function onProtocolError(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("onProtocolError listener must be a function");
    }
    protocolErrorListeners.add(listener);
    return () => {
      protocolErrorListeners.delete(listener);
    };
  }

  function onExit(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("onExit listener must be a function");
    }
    exitListeners.add(listener);
    return () => {
      exitListeners.delete(listener);
    };
  }

  
  function waitEvent({ method = null, sessionId = null, predicate = null, timeoutMs } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError("waitEvent requires an explicit positive finite timeoutMs");
    }
    if (method !== null && (typeof method !== "string" || method.length === 0)) {
      throw new TypeError("waitEvent method must be a non-empty string or null");
    }
    if (sessionId !== null && (typeof sessionId !== "string" || sessionId.length === 0)) {
      throw new TypeError("waitEvent sessionId must be a non-empty string or null");
    }
    if (predicate !== null && typeof predicate !== "function") {
      throw new TypeError("waitEvent predicate must be a function or null");
    }
    if (closed) {
      return Promise.resolve({
        ok: false,
        kind: "closed",
        exit: exitInfo,
        stderr: readCappedUtf8(stderrChunks),
      });
    }

    return new Promise((resolveWait) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        unsubEvent();
        unsubExit();
      };
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveWait(outcome);
      };

      const timer = setTimeout(() => {
        finish({
          ok: false,
          kind: "timeout",
          timeoutMs,
        });
      }, timeoutMs);

      const unsubEvent = onEvent((event) => {
        if (method !== null && event.method !== method) return;
        if (sessionId !== null && event.sessionId !== sessionId) return;
        if (predicate !== null && !predicate(event)) return;
        finish({ ok: true, event });
      });

      const unsubExit = onExit((fact) => {
        finish({
          ok: false,
          kind: "closed",
          exit: { code: fact.code, signal: fact.signal },
          stderr: fact.stderr,
        });
      });
    });
  }

  
  function setCookies(cookies, { sessionId = null, timeoutMs = 15000 } = {}) {
    if (!Array.isArray(cookies)) {
      throw new TypeError("setCookies requires an array of raw CDP CookieParam objects");
    }
    const method = sessionId ? "Network.setCookies" : "Storage.setCookies";
    return send(method, { cookies }, { sessionId, timeoutMs });
  }

  
  function close({ timeoutMs = 5000, force = false } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError("close timeoutMs must be a positive finite number");
    }
    if (closePromise) return closePromise;

    closePromise = (async () => {
      let forcedKill = false;

      if (!closed) {
        if (force) {
          forcedKill = true;
          try { pipeIn.destroy(); } catch {}
          await forceKillProcessTree(pid, proc);
        } else {
          if (!pipeIn.destroyed && pipeIn.writable) {
            const gracefulWait = Math.min(timeoutMs, 2000);
            await send("Browser.close", {}, { timeoutMs: gracefulWait });
            try { pipeIn.end(); } catch {}
          }

          let exitedBeforeTimeout = false;
          let waitTimer;
          try {
            await Promise.race([
              processClosedPromise.then(() => { exitedBeforeTimeout = true; }),
              new Promise((resolveTimer) => {
                waitTimer = setTimeout(resolveTimer, timeoutMs);
              }),
            ]);
          } finally {
            clearTimeout(waitTimer);
          }

          if (!exitedBeforeTimeout && !closed) {
            forcedKill = true;
            try { pipeIn.destroy(); } catch {}
            await forceKillProcessTree(pid, proc);
          }
        }
      }

      let factTimer;
      let fact;
      try {
        fact = await Promise.race([
          processClosedPromise,
          new Promise((r) => {
            factTimer = setTimeout(() => r({
              code: exitInfo?.code ?? null,
              signal: exitInfo?.signal ?? null,
              stderr: readCappedUtf8(stderrChunks),
              stdout: readCappedUtf8(stdoutChunks),
            }), 2000);
          }),
        ]);
      } finally {
        clearTimeout(factTimer);
      }

      closed = true;
      failAllPending("close");

      let cleanedUp = false;
      let cleanupError = null;
      if (cleanupUserDataDir) {
        const err = await rmWithRetries(userDataDir);
        if (err === null) {
          cleanedUp = true;
        } else {
          cleanupError = err instanceof Error ? err.message : String(err);
        }
      }

      return {
        ok: cleanupError === null,
        pid,
        forcedKill,
        exit: { code: fact.code, signal: fact.signal },
        userDataDir,
        cleanupUserDataDir,
        cleanedUp,
        cleanupError,
        stderr: fact.stderr,
        stdout: fact.stdout,
      };
    })();

    return closePromise;
  }

  function info() {
    return {
      pid,
      executablePath,
      args: [...args],
      userDataDir,
      cleanupUserDataDir,
      seedProfileDir,
      closed,
      exit: exitInfo ? { ...exitInfo } : null,
      stderr: readCappedUtf8(stderrChunks),
      stdout: readCappedUtf8(stdoutChunks),
    };
  }

  return Object.freeze({
    pid,
    userDataDir,
    info,
    send,
    onEvent,
    onProtocolError,
    onExit,
    waitEvent,
    setCookies,
    close,
  });
}


export async function attachFetchInterceptor(pipe, options) {
  if (!pipe || typeof pipe.send !== "function" || typeof pipe.onEvent !== "function") {
    throw new TypeError("attachFetchInterceptor requires a CDP pipe handle with send() and onEvent()");
  }
  if (!options || typeof options !== "object") {
    throw new TypeError("attachFetchInterceptor requires an options object");
  }

  const {
    sessionId = null,
    rules,
    patterns = [{ urlPattern: "*" }],
    maxLog = 1000,
    timeoutMs = 15000,
  } = options;

  if (sessionId !== null && (typeof sessionId !== "string" || sessionId.length === 0)) {
    throw new TypeError("attachFetchInterceptor sessionId must be a non-empty string or null");
  }
  if (!Number.isInteger(maxLog) || maxLog < 0) {
    throw new TypeError("attachFetchInterceptor maxLog must be a non-negative integer");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("attachFetchInterceptor timeoutMs must be a positive finite number");
  }

  const parsedRules = parseFetchRules(rules);
  const parsedPatterns = parseFetchPatterns(patterns);

  const entries = [];
  let stopped = false;
  let stopPromise = null;

  function recordEntry(entry) {
    if (maxLog === 0) return;
    if (entries.length >= maxLog) {
      entries.shift();
    }
    entries.push(entry);
  }

  const unsub = pipe.onEvent((event) => {
    if (stopped) return;
    if (event.method !== "Fetch.requestPaused") return;
    if ((event.sessionId ?? null) !== (sessionId ?? null)) return;

    const params = event.params && typeof event.params === "object" ? event.params : {};
    const requestId = params.requestId;
    if (typeof requestId !== "string" || requestId.length === 0) return;

    const decision = matchFetchRule(parsedRules, params);
    let cdpMethod;
    let cdpParams;
    if (decision.matched && decision.action.kind === "fulfill") {
      cdpMethod = "Fetch.fulfillRequest";
      cdpParams = toCdpFulfillParams(requestId, decision.action);
    } else if (decision.matched && decision.action.kind === "fail") {
      cdpMethod = "Fetch.failRequest";
      cdpParams = toCdpFailParams(requestId, decision.action);
    } else {
      cdpMethod = "Fetch.continueRequest";
      cdpParams = toCdpContinueParams(requestId, decision.action);
    }

    const entry = {
      requestId,
      url: typeof params.request?.url === "string" ? params.request.url : null,
      method: typeof params.request?.method === "string" ? params.request.method : null,
      resourceType: typeof params.resourceType === "string" ? params.resourceType : null,
      frameId: typeof params.frameId === "string" ? params.frameId : null,
      matched: decision.matched,
      ruleIndex: decision.ruleIndex,
      actionKind: decision.matched ? decision.action.kind : "continue",
      cdpMethod,
      responseOk: null,
      responseError: null,
    };
    recordEntry(entry);

    pipe.send(cdpMethod, cdpParams, { sessionId, timeoutMs }).then((res) => {
      entry.responseOk = res.ok;
      entry.responseError = res.ok ? null : res;
    });
  });

  const enableResult = await pipe.send(
    "Fetch.enable",
    { patterns: parsedPatterns.map((p) => ({ ...p })) },
    { sessionId, timeoutMs },
  );

  if (!enableResult.ok) {
    stopped = true;
    unsub();
    const emptyLog = () => [];
    return Object.freeze({
      ok: false,
      sessionId,
      enableResult,
      log: emptyLog,
      async stop() {
        return { ok: true, alreadyStopped: true, disableResult: null, log: [] };
      },
    });
  }

  function log() {
    return entries.map((e) => ({ ...e }));
  }

  function stop({ timeoutMs: stopTimeoutMs = timeoutMs } = {}) {
    if (!Number.isFinite(stopTimeoutMs) || stopTimeoutMs <= 0) {
      throw new TypeError("stop timeoutMs must be a positive finite number");
    }
    if (stopPromise) return stopPromise;
    stopped = true;
    unsub();
    stopPromise = pipe.send("Fetch.disable", {}, { sessionId, timeoutMs: stopTimeoutMs }).then((disableResult) => ({
      ok: disableResult.ok,
      alreadyStopped: false,
      disableResult,
      log: log(),
    }));
    return stopPromise;
  }

  return Object.freeze({
    ok: true,
    sessionId,
    enableResult,
    stop,
    log,
  });
}
