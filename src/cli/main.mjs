
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalJson, sha256Hex } from '../core/canonical.mjs';
import { createDispatcher, formatResponseLine } from '../core/dispatch.mjs';
import {
  diffWasm,
  disassembleWasmFunction,
  extractWasmCalls,
  extractWasmDataStrings,
  extractWasmSymbols,
  parseWasm,
} from 'figma-format/wasm';
import { diffAsar, hashTree, parseAsarHeader, readEntry } from 'figma-format/asar';
import { carveWasmStreams } from 'figma-format/bundle';
import {
  extractModuleById,
  extractModuleSlice,
  findCallSites,
  parseChunkPushes,
} from 'figma-format/jschunk';
import { decodeKiwiMessage, decodeKiwiSchema } from 'figma-format/kiwi';
import { decodeFigKiwi, parseFig } from 'figma-format/fig';
import {
  attachFetchInterceptor,
  attachResponseRecorder,
  attachWebSocketObserver,
  diffPng,
  manifestToFetchRules,
  spawnCdpPipe,
  writeBase64FieldToFile,
} from '../cdp-pool/transport/index.mjs';
import { CLI_USAGE, parseCliArgs } from './args.mjs';
import { runJsonlStream } from './stream.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = resolve(__dirname, '../../contracts/figma-cli.schema.json');
const MAX_BUFFERED_EVENTS = 4096;


function normalizeRawCdpEvent(ev) {
  const out = { method: ev.method, params: ev.params ?? {} };
  if (ev.sessionId !== null && ev.sessionId !== undefined) {
    out.sessionId = ev.sessionId;
  }
  return out;
}


function toTransportError(res, method) {
  if (res.kind === 'cdp_error') {
    const err = new Error(res.error?.message ?? 'CDP protocol error');
    err.kind = 'cdp_error';
    err.cdpCode = res.error?.code;
    if (res.error?.data !== undefined) err.cdpData = res.error.data;
    return err;
  }
  if (res.kind === 'timeout') {
    const err = new Error(`CDP command "${method}" timed out after ${res.timeoutMs}ms`);
    err.kind = 'timeout';
    err.method = method;
    err.timeoutMs = res.timeoutMs;
    return err;
  }
  const err = new Error(res.error ?? res.reason ?? `CDP transport ${res.kind}`);
  err.kind = 'transport_error';
  err.code = res.kind;
  if (res.exit) {
    err.exitCode = res.exit.code;
    err.signal = res.exit.signal;
  }
  if (typeof res.stderr === 'string' && res.stderr.length > 0) {
    err.stderr = res.stderr;
  }
  return err;
}


export function createLivePort(carrier) {
  
  const eventQueue = [];
  
  const waiters = new Set();
  
  const fetchInterceptors = new Map();
  
  const responseRecorders = new Map();
  
  const wsObservers = new Map();

  const unsubEvents = carrier.onEvent((rawEv) => {
    const ev = normalizeRawCdpEvent(rawEv);
    for (const waiter of waiters) {
      if (waiter.method !== ev.method) continue;
      if (waiter.sessionId !== undefined && waiter.sessionId !== ev.sessionId) continue;
      waiters.delete(waiter);
      waiter.resolve({ ok: true, event: ev });
      return;
    }
    if (eventQueue.length >= MAX_BUFFERED_EVENTS) {
      eventQueue.shift();
    }
    eventQueue.push(ev);
  });

  const unsubExit = carrier.onExit((fact) => {
    for (const waiter of waiters) {
      waiters.delete(waiter);
      waiter.resolve({
        ok: false,
        kind: 'transport_error',
        error: {
          message: 'Browser process exited while waiting for CDP event',
          exitCode: fact.code,
          signal: fact.signal,
          stderr: fact.stderr,
        },
      });
    }
  });

  async function enableFetchWithRules({ sessionId, rules, patterns, maxLog, timeoutMs }) {
    const existing = fetchInterceptors.get(sessionId);
    if (existing) {
      fetchInterceptors.delete(sessionId);
      await existing.stop();
    }
    const opts = { sessionId, rules };
    if (patterns !== undefined) opts.patterns = patterns;
    if (maxLog !== undefined) opts.maxLog = maxLog;
    if (timeoutMs !== undefined) opts.timeoutMs = timeoutMs;

    let handle;
    try {
      handle = await attachFetchInterceptor(carrier, opts);
    } catch (err) {
      if (err && typeof err === 'object' &&  (err).name === 'FetchRuleError') {
        const wrapped = new Error(err.message);
        wrapped.kind = 'parse_error';
        wrapped.code =  (err).code;
        throw wrapped;
      }
      throw err;
    }

    if (!handle.ok) {
      throw toTransportError(handle.enableResult, 'Fetch.enable');
    }

    fetchInterceptors.set(sessionId, handle);
    return handle;
  }

  return Object.freeze({
    async send({ method, params, sessionId, timeoutMs }) {
      const opts = { sessionId: sessionId ?? null };
      if (timeoutMs !== undefined) opts.timeoutMs = timeoutMs;
      const res = await carrier.send(method, params, opts);
      if (res.ok) return res.result;
      throw toTransportError(res, method);
    },

    async writeBase64Field(resultObj, fieldName, outFile) {
      try {
        return await writeBase64FieldToFile(resultObj, fieldName, outFile);
      } catch (err) {
        if (err && typeof err === 'object' &&  (err).name === 'CaptureError') {
          const wrapped = new Error(err.message);
          wrapped.kind = 'format_error';
          wrapped.code =  (err).code;
          throw wrapped;
        }
        throw err;
      }
    },

    waitEvent({ method, sessionId, timeoutMs, includeBuffered }) {
      if (includeBuffered) {
        const idx = eventQueue.findIndex(
          (ev) => ev.method === method && (sessionId === undefined || ev.sessionId === sessionId),
        );
        if (idx !== -1) {
          const [matched] = eventQueue.splice(idx, 1);
          return Promise.resolve({ ok: true, event: matched });
        }
      }

      const state = carrier.info();
      if (state.closed) {
        return Promise.resolve({
          ok: false,
          kind: 'transport_error',
          error: {
            message: 'Browser transport is closed',
            exitCode: state.exit?.code ?? null,
            signal: state.exit?.signal ?? null,
            stderr: state.stderr,
          },
        });
      }

      return new Promise((resolveWait) => {
        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          waiters.delete(waiter);
          resolveWait(outcome);
        };

        const waiter = { method, sessionId, resolve: finish };
        waiters.add(waiter);

        const timer = setTimeout(() => {
          finish({
            ok: false,
            kind: 'timeout',
            error: {
              message: `Timed out waiting for CDP event "${method}" after ${timeoutMs}ms`,
              method,
              timeoutMs,
              ...(sessionId !== undefined ? { sessionId } : {}),
            },
          });
        }, timeoutMs);
      });
    },

    async fetchEnable({ sessionId, rules, patterns, maxLog }) {
      await enableFetchWithRules({ sessionId, rules, patterns, maxLog });
      return {
        sessionId,
        enabled: true,
        ruleCount: rules.length,
      };
    },

    async fetchDisable({ sessionId }) {
      const existing = fetchInterceptors.get(sessionId);
      if (!existing) {
        return {
          sessionId,
          stopped: false,
          alreadyStopped: true,
          logCount: 0,
        };
      }
      fetchInterceptors.delete(sessionId);
      const stopRes = await existing.stop();
      return {
        sessionId,
        stopped: true,
        alreadyStopped: stopRes.alreadyStopped,
        logCount: stopRes.log.length,
      };
    },

    fetchLog({ sessionId }) {
      const existing = fetchInterceptors.get(sessionId);
      if (!existing) {
        return {
          sessionId,
          active: false,
          count: 0,
          entries: [],
        };
      }
      const entries = existing.log();
      return {
        sessionId,
        active: true,
        count: entries.length,
        entries,
      };
    },

    async recordStart({ sessionId, outDir, maxEntries, maxBodyBytes, timeoutMs }) {
      if (responseRecorders.has(sessionId)) {
        const err = new Error(`Response recorder already active for sessionId "${sessionId}"`);
        err.kind = 'transport_error';
        err.code = 'RECORDER_ALREADY_ACTIVE';
        throw err;
      }
      const opts = { sessionId, outDir };
      if (maxEntries !== undefined) opts.maxEntries = maxEntries;
      if (maxBodyBytes !== undefined) opts.maxBodyBytes = maxBodyBytes;
      if (timeoutMs !== undefined) opts.timeoutMs = timeoutMs;

      let handle;
      try {
        handle = await attachResponseRecorder(carrier, opts);
      } catch (err) {
        if (err && typeof err === 'object' &&  (err).name === 'CaptureError') {
          const wrapped = new Error(err.message);
          wrapped.kind = 'parse_error';
          wrapped.code =  (err).code;
          throw wrapped;
        }
        throw err;
      }

      if (!handle.ok) {
        throw toTransportError(handle.enableResult, 'Network.enable');
      }

      responseRecorders.set(sessionId, handle);
      return {
        sessionId,
        outDir: handle.outDir,
        recording: true,
      };
    },

    async recordStop({ sessionId, timeoutMs }) {
      const existing = responseRecorders.get(sessionId);
      if (!existing) {
        const err = new Error(`No active response recorder for sessionId "${sessionId}"`);
        err.kind = 'transport_error';
        err.code = 'NO_ACTIVE_RECORDER';
        throw err;
      }
      responseRecorders.delete(sessionId);
      const stopRes = await existing.stop(timeoutMs !== undefined ? { timeoutMs } : {});
      return {
        sessionId,
        ok: stopRes.ok,
        manifestPath: stopRes.manifestPath,
        entryCount: stopRes.entryCount,
        blobCount: stopRes.blobCount,
        errors: stopRes.errors,
      };
    },

    async fetchReplay({ sessionId, manifestPath, blobsDir, patterns, maxLog, timeoutMs }) {
      let rawText;
      try {
        rawText = await readFile(manifestPath, 'utf8');
      } catch (err) {
        throw err;
      }

      let manifest;
      try {
        manifest = JSON.parse(rawText);
      } catch (err) {
        const wrapped = new Error(`Invalid capture manifest JSON: ${err instanceof Error ? err.message : String(err)}`);
        wrapped.kind = 'format_error';
        wrapped.code = 'INVALID_MANIFEST_JSON';
        throw wrapped;
      }

      const resolvedBlobsDir = blobsDir ?? join(dirname(resolve(manifestPath)), 'blobs');
      let rules;
      try {
        rules = manifestToFetchRules(manifest, { blobsDir: resolvedBlobsDir });
      } catch (err) {
        if (err && typeof err === 'object' &&  (err).name === 'CaptureError') {
          const wrapped = new Error(err.message);
          wrapped.kind = 'format_error';
          wrapped.code =  (err).code;
          throw wrapped;
        }
        throw err;
      }

      await enableFetchWithRules({ sessionId, rules, patterns, maxLog, timeoutMs });
      return {
        sessionId,
        enabled: true,
        manifestPath,
        blobsDir: resolvedBlobsDir,
        ruleCount: rules.length,
      };
    },

    async wsStart({ sessionId, outDir, maxFrames, includePayloadBase64, timeoutMs }) {
      if (wsObservers.has(sessionId)) {
        const err = new Error(`WebSocket observer already active for sessionId "${sessionId}"`);
        err.kind = 'transport_error';
        err.code = 'WS_OBSERVER_ALREADY_ACTIVE';
        throw err;
      }
      const opts = { sessionId };
      if (outDir !== undefined) opts.outDir = outDir;
      if (maxFrames !== undefined) opts.maxFrames = maxFrames;
      if (includePayloadBase64 !== undefined) opts.includePayloadBase64 = includePayloadBase64;
      if (timeoutMs !== undefined) opts.timeoutMs = timeoutMs;

      let handle;
      try {
        handle = await attachWebSocketObserver(carrier, opts);
      } catch (err) {
        if (err && typeof err === 'object' &&  (err).name === 'WsCaptureError') {
          const wrapped = new Error(err.message);
          wrapped.kind = 'parse_error';
          wrapped.code =  (err).code;
          throw wrapped;
        }
        throw err;
      }

      if (!handle.ok) {
        throw toTransportError(handle.enableResult, 'Network.enable');
      }

      wsObservers.set(sessionId, handle);
      return {
        sessionId,
        outDir: handle.outDir,
        observing: true,
      };
    },

    wsLog({ sessionId }) {
      const existing = wsObservers.get(sessionId);
      if (!existing) {
        return {
          sessionId,
          active: false,
          frameCount: 0,
          socketCount: 0,
          frames: [],
          sockets: [],
        };
      }
      const frames = existing.log();
      const sockets = existing.sockets();
      return {
        sessionId,
        active: true,
        frameCount: frames.length,
        socketCount: sockets.length,
        frames,
        sockets,
      };
    },

    async wsStop({ sessionId, timeoutMs }) {
      const existing = wsObservers.get(sessionId);
      if (!existing) {
        const err = new Error(`No active WebSocket observer for sessionId "${sessionId}"`);
        err.kind = 'transport_error';
        err.code = 'NO_ACTIVE_WS_OBSERVER';
        throw err;
      }
      wsObservers.delete(sessionId);
      const stopRes = await existing.stop(timeoutMs !== undefined ? { timeoutMs } : {});
      return {
        sessionId,
        ok: stopRes.ok,
        alreadyStopped: stopRes.alreadyStopped,
        frameCount: stopRes.frameCount,
        socketCount: stopRes.socketCount,
        manifestPath: stopRes.manifestPath,
        errors: stopRes.errors,
      };
    },

    async info() {
      const raw = carrier.info();
      let version = null;
      if (!raw.closed) {
        const ver = await carrier.send('Browser.getVersion', {}, { timeoutMs: 5000 });
        if (ver.ok) version = ver.result;
      }
      return {
        pid: raw.pid,
        executablePath: raw.executablePath,
        userDataDir: raw.userDataDir,
        closed: raw.closed,
        version,
      };
    },

    async dispose() {
      const activeWs = Array.from(wsObservers.values());
      wsObservers.clear();
      for (const w of activeWs) {
        await w.stop({ timeoutMs: 2000 }).catch(() => {});
      }
      const activeRecorders = Array.from(responseRecorders.values());
      responseRecorders.clear();
      for (const r of activeRecorders) {
        await r.stop({ timeoutMs: 2000 }).catch(() => {});
      }
      const activeFetch = Array.from(fetchInterceptors.values());
      fetchInterceptors.clear();
      for (const h of activeFetch) {
        await h.stop().catch(() => {});
      }
      unsubEvents();
      unsubExit();
      eventQueue.length = 0;
      waiters.clear();
    },
  });
}


function unwrapStaticParserResult(result) {
  if (result && typeof result === 'object' && result.ok === true && Object.prototype.hasOwnProperty.call(result, 'value')) {
    return result.value;
  }
  if (result && typeof result === 'object' && result.ok === false && result.error) {
    const err = new Error(result.error.message ?? 'Static parser failed');
    err.kind = 'format_error';
    if (result.error.code !== undefined) err.code = result.error.code;
    if (result.error.offset !== undefined) err.offset = result.error.offset;
    throw err;
  }
  return result;
}

export function createRealPorts(live = null) {
  return {
    fs: {
      readFile: (p) => readFile(p),
      writeFile: (p, bytes) => writeFile(p, bytes),
      mkdir: (p) => mkdir(p, { recursive: true }),
    },
    wasm: {
      parse(bytes, { includeDetails }) {
        return unwrapStaticParserResult(parseWasm(bytes, { includeDetails, includeNameLocals: includeDetails }));
      },
      symbols(bytes, { contains, offset, limit }) {
        if (contains === undefined) {
          return extractWasmSymbols(bytes, {
            includeLocals: false,
            offset: offset ?? 0,
            limit: limit ?? null,
          });
        }
        const full = extractWasmSymbols(bytes, { includeLocals: false });
        const matched = full.functions.filter((f) => {
          if (f.debugName && f.debugName.includes(contains)) return true;
          if (
            f.import &&
            (f.import.module.includes(contains) ||
              f.import.name.includes(contains) ||
              `${f.import.module}.${f.import.name}`.includes(contains))
          ) {
            return true;
          }
          return f.exports.some((e) => e.includes(contains));
        });
        const start = offset ?? 0;
        const sliced = limit !== undefined ? matched.slice(start, start + limit) : matched.slice(start);
        return {
          moduleName: full.moduleName,
          counts: {
            ...full.counts,
            matchedFunctions: matched.length,
            returnedFunctions: sliced.length,
          },
          imports: full.imports,
          exports: full.exports,
          functions: sliced,
        };
      },
      async carve(bytes, { outDir }) {
        const carved = unwrapStaticParserResult(carveWasmStreams(bytes, {
          includeBytes: outDir !== undefined,
          validateFull: true,
        }));
        if (outDir === undefined) {
          return carved;
        }
        await mkdir(outDir, { recursive: true });
        const modules = [];
        for (const mod of carved.modules) {
          const filename = `module-${String(mod.index).padStart(4, '0')}-${mod.sha256.slice(0, 12)}.wasm`;
          const outPath = join(outDir, filename);
          await writeFile(outPath, mod.bytes);
          const { bytes: _discard, ...meta } = mod;
          modules.push({ ...meta, outPath });
        }
        return {
          inputByteLength: carved.inputByteLength,
          inputSha256: carved.inputSha256,
          count: modules.length,
          outDir,
          modules,
        };
      },
      strings(bytes, opts) {
        return extractWasmDataStrings(bytes, opts);
      },
      calls(bytes, { funcIndices, includeNames }) {
        return extractWasmCalls(bytes, { funcIndices, includeNames });
      },
      diff(bytesA, bytesB, opts) {
        return diffWasm(bytesA, bytesB, opts);
      },
      disasm(bytes, opts) {
        return disassembleWasmFunction(bytes, opts);
      },
    },
    asar: {
      tree(bytes, { hash }) {
        if (hash) return hashTree(bytes);
        const parsed = unwrapStaticParserResult(parseAsarHeader(bytes));
        return {
          byteLength: parsed.byteLength,
          headerSize: parsed.headerSize,
          jsonByteLength: parsed.jsonByteLength,
          dataOffset: parsed.dataOffset,
          counts: parsed.counts,
          entries: parsed.entries,
        };
      },
      read(bytes, entry, { encoding, offset, length }) {
        const raw = readEntry(bytes, null, entry);
        const start = Math.min(offset ?? 0, raw.byteLength);
        const end = length !== undefined ? Math.min(raw.byteLength, start + length) : raw.byteLength;
        const slice = raw.subarray(start, end);
        const data = Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString(encoding);
        return {
          entry,
          encoding,
          totalByteLength: raw.byteLength,
          offset: start,
          byteLength: slice.byteLength,
          sha256: sha256Hex(slice),
          data,
        };
      },
      diff(bytesA, bytesB) {
        return diffAsar(bytesA, bytesB);
      },
    },
    js: {
      chunks(text) {
        return unwrapStaticParserResult(parseChunkPushes(text));
      },
      moduleById(text, moduleId) {
        return extractModuleById(text, moduleId);
      },
      moduleBySpan(text, span) {
        const source = extractModuleSlice(text, span);
        return {
          start: span.start,
          end: span.end,
          byteLength: Buffer.byteLength(source, 'utf8'),
          source,
        };
      },
      calls(text, callee, { offset, limit }) {
        return findCallSites(text, callee, {
          offset: offset ?? 0,
          limit: limit ?? null,
        });
      },
    },
    kiwi: {
      schema(bytes) {
        return unwrapStaticParserResult(decodeKiwiSchema(bytes));
      },
      decode(schemaBytes, dataBytes, opts) {
        return unwrapStaticParserResult(decodeKiwiMessage(schemaBytes, dataBytes, opts));
      },
    },
    fig: {
      parse(bytes) {
        return unwrapStaticParserResult(parseFig(bytes, {
          decompressChunks: true,
          includeEntryBytes: false,
          includeChunkBytes: false,
        }));
      },
      decode(bytes, opts) {
        return unwrapStaticParserResult(decodeFigKiwi(bytes, opts));
      },
    },
    png: {
      diff(bytesA, bytesB, opts) {
        return diffPng(bytesA, bytesB, opts);
      },
    },
    live,
  };
}


async function loadExplicitCookiesFile(cookiesPath) {
  let rawText;
  try {
    rawText = await readFile(cookiesPath, 'utf8');
  } catch (err) {
    return {
      ok: false,
      kind: 'io_error',
      error: {
        message: err instanceof Error ? err.message : String(err),
        path: cookiesPath,
        ...(err && typeof err === 'object' && typeof  (err).code === 'string'
          ? { code:  (err).code }
          : {}),
      },
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      kind: 'parse_error',
      error: {
        code: 'INVALID_COOKIES_JSON',
        path: cookiesPath,
        message: `Invalid cookies JSON: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
  if (!Array.isArray(parsed) || !parsed.every((c) => c !== null && typeof c === 'object' && !Array.isArray(c))) {
    return {
      ok: false,
      kind: 'parse_error',
      error: {
        code: 'INVALID_COOKIES_FORMAT',
        path: cookiesPath,
        message: 'Cookies file must contain a JSON array of raw CDP cookie objects',
      },
    };
  }
  return { ok: true, cookies: parsed };
}


export async function runCli(argv, io = {}) {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;

  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    stdout.write(formatResponseLine(parsed) + '\n');
    return 2;
  }

  const { command } = parsed;

  if (command.kind === 'help') {
    stdout.write(CLI_USAGE + '\n');
    return 0;
  }

  if (command.kind === 'schema') {
    const raw = await readFile(SCHEMA_PATH, 'utf8');
    stdout.write(canonicalJson(JSON.parse(raw)) + '\n');
    return 0;
  }

  if (command.kind === 'single') {
    const dispatcher = createDispatcher(createRealPorts(null));
    const response = await dispatcher.dispatch(command.request);
    stdout.write(formatResponseLine(response) + '\n');
    return response.ok ? 0 : 1;
  }

  
  let explicitCookies = null;
  if (command.cookiesPath !== undefined) {
    const loaded = await loadExplicitCookiesFile(command.cookiesPath);
    if (!loaded.ok) {
      stdout.write(formatResponseLine({ ok: false, kind: loaded.kind, error: loaded.error }) + '\n');
      return 1;
    }
    explicitCookies = loaded.cookies;
  }

  let carrier = null;
  let livePort = null;

  if (command.executable !== undefined) {
    try {
      carrier = await spawnCdpPipe({
        executablePath: command.executable,
        extraArgs: command.args,
        userDataDir: command.userDataDir ?? null,
        seedProfileDir: command.profileSource ?? null,
      });
      if (explicitCookies !== null && explicitCookies.length > 0) {
        const cookieRes = await carrier.setCookies(explicitCookies, { sessionId: null });
        if (!cookieRes.ok) {
          await carrier.close();
          const errResp = {
            ok: false,
            kind: cookieRes.kind === 'cdp_error' ? 'cdp_error' : 'transport_error',
            error: {
              message: cookieRes.error?.message ?? cookieRes.error ?? 'Failed to apply explicit --cookies',
              ...(cookieRes.error?.code !== undefined ? { code: cookieRes.error.code } : {}),
            },
          };
          stdout.write(formatResponseLine(errResp) + '\n');
          return 1;
        }
      }
      livePort = createLivePort(carrier);
    } catch (err) {
      if (carrier) await carrier.close().catch(() => {});
      const errResp = {
        ok: false,
        kind: 'transport_error',
        error: {
          message: err instanceof Error ? err.message : String(err),
          executable: command.executable,
          ...(err && typeof err === 'object' && typeof  (err).code === 'string'
            ? { code:  (err).code }
            : {}),
        },
      };
      stdout.write(formatResponseLine(errResp) + '\n');
      return 1;
    }
  }

  const onSignal = () => {
    if (carrier) {
      carrier.close({ force: true }).finally(() => process.exit(130));
    } else {
      process.exit(130);
    }
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const dispatcher = createDispatcher(createRealPorts(livePort));
    const stats = await runJsonlStream({ input: stdin, output: stdout, dispatcher });
    return stats.failed > 0 ? 1 : 0;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (livePort) await livePort.dispose();
    if (carrier) await carrier.close();
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
