import { canonicalJson, hashCanonical, sha256Hex } from './canonical.mjs';
import { diffValues } from './diff.mjs';
import {
  makeErrorResponse,
  makeEventResponse,
  makeResultResponse,
  parseRequestLine,
  parseRequestObject,
} from './protocol.mjs';


function classifyError(err, defaultKind) {
  if (err && typeof err === 'object') {
    const e =  (err);
    if (e.kind === 'timeout' || e.code === 'TIMEOUT' || e.name === 'TimeoutError') {
      const detail = { message: typeof e.message === 'string' ? e.message : 'Operation timed out' };
      if (e.timeoutMs !== undefined) detail.timeoutMs = e.timeoutMs;
      if (e.method !== undefined) detail.method = e.method;
      return { kind: 'timeout', error: detail };
    }
    if (e.kind === 'cdp_error' || typeof e.cdpCode === 'number') {
      const detail = { message: typeof e.message === 'string' ? e.message : 'CDP error' };
      if (e.cdpCode !== undefined) detail.code = e.cdpCode;
      if (e.cdpData !== undefined) detail.data = e.cdpData;
      return { kind: 'cdp_error', error: detail };
    }
    if (e.cdpError && typeof e.cdpError === 'object') {
      const ce =  (e.cdpError);
      const detail = { message: typeof ce.message === 'string' ? ce.message : 'CDP error' };
      if (ce.code !== undefined) detail.code = ce.code;
      if (ce.data !== undefined) detail.data = ce.data;
      return { kind: 'cdp_error', error: detail };
    }
    if (typeof e.code === 'string' && /^(E[A-Z0-9_]+)$/.test(e.code)) {
      const detail = {
        code: e.code,
        message: typeof e.message === 'string' ? e.message : String(err),
      };
      if (typeof e.path === 'string') detail.path = e.path;
      return { kind: 'io_error', error: detail };
    }
    if (e.kind === 'format_error' || e.kind === 'transport_error' || e.kind === 'io_error' || e.kind === 'parse_error') {
      const detail = { message: typeof e.message === 'string' ? e.message : String(err) };
      if (e.code !== undefined) detail.code = e.code;
      if (e.offset !== undefined) detail.offset = e.offset;
      if (e.exitCode !== undefined) detail.exitCode = e.exitCode;
      if (e.signal !== undefined) detail.signal = e.signal;
      if (e.stderr !== undefined) detail.stderr = e.stderr;
      return { kind:  (e.kind), error: detail };
    }
    const detail = { message: typeof e.message === 'string' ? e.message : String(err) };
    if (typeof e.name === 'string' && e.name !== 'Error') detail.name = e.name;
    if (e.code !== undefined) detail.code = e.code;
    if (e.offset !== undefined) detail.offset = e.offset;
    return { kind: defaultKind, error: detail };
  }
  return { kind: defaultKind, error: { message: String(err) } };
}


export function formatResponseLine(response) {
  return canonicalJson(response);
}


export function createDispatcher(ports) {
  const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

  
  async function loadTextInput(req) {
    if (req.mode === 'text') {
      return { ok: true, text: req.text };
    }
    try {
      const bytes = await ports.fs.readFile( (req.path));
      return { ok: true, text: utf8Decoder.decode(bytes) };
    } catch (err) {
      return { ok: false, ...classifyError(err, 'io_error') };
    }
  }

  
  async function loadBinaryInput(mode, path, b64) {
    if (mode === 'base64') {
      return { ok: true, bytes: Buffer.from( (b64), 'base64') };
    }
    try {
      const bytes = await ports.fs.readFile( (path));
      return { ok: true, bytes };
    } catch (err) {
      return { ok: false, ...classifyError(err, 'io_error') };
    }
  }

  
  async function dispatch(req) {
    const meta = { id: req.id, op: req.op };

    switch (req.op) {
      case 'wasm.parse': {
        let bytes;
        try {
          bytes = await ports.fs.readFile(req.path);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'io_error') });
        }
        try {
          const result = await ports.wasm.parse(bytes, { includeDetails: req.includeDetails });
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'wasm.symbols': {
        let bytes;
        try {
          bytes = await ports.fs.readFile(req.path);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'io_error') });
        }
        try {
          const opts = {};
          if (req.contains !== undefined) opts.contains = req.contains;
          if (req.offset !== undefined) opts.offset = req.offset;
          if (req.limit !== undefined) opts.limit = req.limit;
          const result = await ports.wasm.symbols(bytes, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'wasm.carve': {
        let bytes;
        try {
          bytes = await ports.fs.readFile(req.path);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'io_error') });
        }
        try {
          const opts = req.outDir !== undefined ? { outDir: req.outDir } : {};
          const result = await ports.wasm.carve(bytes, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'wasm.strings': {
        const loaded = await loadBinaryInput(req.mode, req.path, req.base64);
        if (!loaded.ok) return makeErrorResponse({ ...meta, kind: loaded.kind, error: loaded.error });
        try {
          const opts = {};
          if (req.minLength !== undefined) opts.minLength = req.minLength;
          if (req.contains !== undefined) opts.contains = req.contains;
          if (req.prefix !== undefined) opts.prefix = req.prefix;
          if (req.offset !== undefined) opts.offset = req.offset;
          if (req.limit !== undefined) opts.limit = req.limit;
          const result = await ports.wasm.strings(loaded.bytes, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'wasm.calls': {
        const loaded = await loadBinaryInput(req.mode, req.path, req.base64);
        if (!loaded.ok) return makeErrorResponse({ ...meta, kind: loaded.kind, error: loaded.error });
        try {
          const result = await ports.wasm.calls(loaded.bytes, {
            funcIndices: req.funcIndices,
            includeNames: req.includeNames,
          });
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'wasm.diff': {
        const [loadedA, loadedB] = await Promise.all([
          loadBinaryInput(req.modeA, req.pathA, req.base64A),
          loadBinaryInput(req.modeB, req.pathB, req.base64B),
        ]);
        if (!loadedA.ok) return makeErrorResponse({ ...meta, kind: loadedA.kind, error: loadedA.error });
        if (!loadedB.ok) return makeErrorResponse({ ...meta, kind: loadedB.kind, error: loadedB.error });
        try {
          const opts = req.limit !== undefined ? { limit: req.limit } : {};
          const result = await ports.wasm.diff(loadedA.bytes, loadedB.bytes, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'wasm.disasm': {
        const loaded = await loadBinaryInput(req.mode, req.path, req.base64);
        if (!loaded.ok) return makeErrorResponse({ ...meta, kind: loaded.kind, error: loaded.error });
        try {
          const opts = { funcIndex: req.funcIndex, includeNames: req.includeNames };
          if (req.maxInstructions !== undefined) opts.maxInstructions = req.maxInstructions;
          const result = await ports.wasm.disasm(loaded.bytes, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'asar.tree': {
        let bytes;
        try {
          bytes = await ports.fs.readFile(req.path);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'io_error') });
        }
        try {
          const result = await ports.asar.tree(bytes, { hash: req.hash });
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'asar.read': {
        let bytes;
        try {
          bytes = await ports.fs.readFile(req.path);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'io_error') });
        }
        try {
          const opts = { encoding: req.encoding };
          if (req.offset !== undefined) opts.offset = req.offset;
          if (req.length !== undefined) opts.length = req.length;
          const result = await ports.asar.read(bytes, req.entry, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'asar.diff': {
        let bytesA;
        let bytesB;
        try {
          [bytesA, bytesB] = await Promise.all([
            ports.fs.readFile(req.pathA),
            ports.fs.readFile(req.pathB),
          ]);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'io_error') });
        }
        try {
          const result = await ports.asar.diff(bytesA, bytesB);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'js.chunks': {
        const loaded = await loadTextInput(req);
        if (!loaded.ok) return makeErrorResponse({ ...meta, kind: loaded.kind, error: loaded.error });
        try {
          const result = await ports.js.chunks(loaded.text);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'js.module': {
        const loaded = await loadTextInput(req);
        if (!loaded.ok) return makeErrorResponse({ ...meta, kind: loaded.kind, error: loaded.error });
        try {
          const result =
            req.selector === 'id'
              ? await ports.js.moduleById(loaded.text, req.moduleId)
              : await ports.js.moduleBySpan(loaded.text, { start: req.start, end: req.end });
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'js.calls': {
        const loaded = await loadTextInput(req);
        if (!loaded.ok) return makeErrorResponse({ ...meta, kind: loaded.kind, error: loaded.error });
        try {
          const opts = {};
          if (req.offset !== undefined) opts.offset = req.offset;
          if (req.limit !== undefined) opts.limit = req.limit;
          const result = await ports.js.calls(loaded.text, req.callee, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'kiwi.schema': {
        const loaded = await loadBinaryInput(req.mode, req.path, req.base64);
        if (!loaded.ok) return makeErrorResponse({ ...meta, kind: loaded.kind, error: loaded.error });
        try {
          const result = await ports.kiwi.schema(loaded.bytes);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'kiwi.decode': {
        const [loadedSchema, loadedData] = await Promise.all([
          loadBinaryInput(req.schemaMode, req.schemaPath, req.schemaBase64),
          loadBinaryInput(req.dataMode, req.dataPath, req.dataBase64),
        ]);
        if (!loadedSchema.ok) return makeErrorResponse({ ...meta, kind: loadedSchema.kind, error: loadedSchema.error });
        if (!loadedData.ok) return makeErrorResponse({ ...meta, kind: loadedData.kind, error: loadedData.error });
        try {
          const opts = req.rootType !== undefined ? { rootType: req.rootType } : {};
          const result = await ports.kiwi.decode(loadedSchema.bytes, loadedData.bytes, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'fig.parse': {
        const loaded = await loadBinaryInput(req.mode, req.path, req.base64);
        if (!loaded.ok) return makeErrorResponse({ ...meta, kind: loaded.kind, error: loaded.error });
        try {
          const result = await ports.fig.parse(loaded.bytes);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'fig.decode': {
        const loaded = await loadBinaryInput(req.mode, req.path, req.base64);
        if (!loaded.ok) return makeErrorResponse({ ...meta, kind: loaded.kind, error: loaded.error });
        try {
          const opts = { includeData: req.includeData };
          if (req.rootType !== undefined) opts.rootType = req.rootType;
          const result = await ports.fig.decode(loaded.bytes, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'png.diff': {
        const [loadedA, loadedB] = await Promise.all([
          loadBinaryInput(req.modeA, req.pathA, req.base64A),
          loadBinaryInput(req.modeB, req.pathB, req.base64B),
        ]);
        if (!loadedA.ok) return makeErrorResponse({ ...meta, kind: loadedA.kind, error: loadedA.error });
        if (!loadedB.ok) return makeErrorResponse({ ...meta, kind: loadedB.kind, error: loadedB.error });
        try {
          const opts = req.maxChannelDelta !== undefined ? { maxChannelDelta: req.maxChannelDelta } : {};
          const result = await ports.png.diff(loadedA.bytes, loadedB.bytes, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'hash': {
        if (req.mode === 'value') {
          try {
            const canonical = canonicalJson(req.value);
            return makeResultResponse(req, {
              algorithm: 'sha256',
              mode: 'canonical_json',
              byteLength: Buffer.byteLength(canonical, 'utf8'),
              sha256: sha256Hex(canonical),
            });
          } catch (err) {
            return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
          }
        }
        let bytes;
        try {
          bytes = await ports.fs.readFile(req.path);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'io_error') });
        }
        if (req.canonicalJson) {
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            const parsed = JSON.parse(text);
            const canonical = canonicalJson(parsed);
            return makeResultResponse(req, {
              algorithm: 'sha256',
              mode: 'canonical_json',
              path: req.path,
              byteLength: Buffer.byteLength(canonical, 'utf8'),
              sha256: sha256Hex(canonical),
            });
          } catch (err) {
            return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
          }
        }
        return makeResultResponse(req, {
          algorithm: 'sha256',
          mode: 'raw_bytes',
          path: req.path,
          byteLength: bytes.byteLength,
          sha256: sha256Hex(bytes),
        });
      }

      case 'diff': {
        let a;
        let b;
        if (req.mode === 'files') {
          let bytesA;
          let bytesB;
          try {
            [bytesA, bytesB] = await Promise.all([
              ports.fs.readFile(req.pathA),
              ports.fs.readFile(req.pathB),
            ]);
          } catch (err) {
            return makeErrorResponse({ ...meta, ...classifyError(err, 'io_error') });
          }
          try {
            const dec = new TextDecoder('utf-8', { fatal: true });
            a = JSON.parse(dec.decode(bytesA));
            b = JSON.parse(dec.decode(bytesB));
          } catch (err) {
            return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
          }
        } else {
          a = req.a;
          b = req.b;
        }
        try {
          const opts = {};
          if (req.maxPaths !== undefined) opts.maxPaths = req.maxPaths;
          if (req.opaquePaths !== undefined) opts.opaquePaths = req.opaquePaths;
          const result = diffValues(a, b, opts);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
        }
      }

      case 'cdp.send': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.send" requires an explicit live carrier (--executable)' },
          });
        }
        let result;
        try {
          const call = { method: req.method, params: req.params };
          if (req.sessionId !== undefined) call.sessionId = req.sessionId;
          if (req.timeoutMs !== undefined) call.timeoutMs = req.timeoutMs;
          result = await ports.live.send(call);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
        if (req.outFile !== undefined && req.base64Field !== undefined) {
          try {
            const written = await ports.live.writeBase64Field(result, req.base64Field, req.outFile);
            return makeResultResponse(req, written);
          } catch (err) {
            return makeErrorResponse({ ...meta, ...classifyError(err, 'format_error') });
          }
        }
        return makeResultResponse(req, result);
      }

      case 'cdp.waitEvent': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.waitEvent" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const call = {
            method: req.method,
            timeoutMs: req.timeoutMs,
            includeBuffered: req.includeBuffered,
          };
          if (req.sessionId !== undefined) call.sessionId = req.sessionId;
          const outcome = await ports.live.waitEvent(call);
          if (outcome.ok) {
            return makeEventResponse(req, outcome.event);
          }
          const detail = outcome.error ?? {
            message: `Timed out waiting for CDP event "${req.method}" after ${req.timeoutMs}ms`,
            method: req.method,
            timeoutMs: req.timeoutMs,
            ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
          };
          return makeErrorResponse({
            ...meta,
            kind: outcome.kind ?? 'timeout',
            error: detail,
          });
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      case 'cdp.fetchEnable': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.fetchEnable" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const call = { sessionId: req.sessionId, rules: req.rules };
          if (req.patterns !== undefined) call.patterns = req.patterns;
          if (req.maxLog !== undefined) call.maxLog = req.maxLog;
          const result = await ports.live.fetchEnable(call);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      case 'cdp.fetchDisable': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.fetchDisable" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const result = await ports.live.fetchDisable({ sessionId: req.sessionId });
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      case 'cdp.fetchLog': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.fetchLog" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const result = await ports.live.fetchLog({ sessionId: req.sessionId });
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      case 'cdp.recordStart': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.recordStart" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const call = { sessionId: req.sessionId, outDir: req.outDir };
          if (req.maxEntries !== undefined) call.maxEntries = req.maxEntries;
          if (req.maxBodyBytes !== undefined) call.maxBodyBytes = req.maxBodyBytes;
          if (req.timeoutMs !== undefined) call.timeoutMs = req.timeoutMs;
          const result = await ports.live.recordStart(call);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      case 'cdp.recordStop': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.recordStop" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const call = { sessionId: req.sessionId };
          if (req.timeoutMs !== undefined) call.timeoutMs = req.timeoutMs;
          const result = await ports.live.recordStop(call);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      case 'cdp.fetchReplay': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.fetchReplay" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const call = { sessionId: req.sessionId, manifestPath: req.manifestPath };
          if (req.blobsDir !== undefined) call.blobsDir = req.blobsDir;
          if (req.patterns !== undefined) call.patterns = req.patterns;
          if (req.maxLog !== undefined) call.maxLog = req.maxLog;
          if (req.timeoutMs !== undefined) call.timeoutMs = req.timeoutMs;
          const result = await ports.live.fetchReplay(call);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      case 'cdp.wsStart': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.wsStart" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const call = { sessionId: req.sessionId };
          if (req.outDir !== undefined) call.outDir = req.outDir;
          if (req.maxFrames !== undefined) call.maxFrames = req.maxFrames;
          if (req.includePayloadBase64 !== undefined) call.includePayloadBase64 = req.includePayloadBase64;
          if (req.timeoutMs !== undefined) call.timeoutMs = req.timeoutMs;
          const result = await ports.live.wsStart(call);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      case 'cdp.wsLog': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.wsLog" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const result = await ports.live.wsLog({ sessionId: req.sessionId });
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      case 'cdp.wsStop': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "cdp.wsStop" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const call = { sessionId: req.sessionId };
          if (req.timeoutMs !== undefined) call.timeoutMs = req.timeoutMs;
          const result = await ports.live.wsStop(call);
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      case 'instance.info': {
        if (!ports.live) {
          return makeErrorResponse({
            ...meta,
            kind: 'no_live_carrier',
            error: { message: 'Live op "instance.info" requires an explicit live carrier (--executable)' },
          });
        }
        try {
          const result = await ports.live.info();
          return makeResultResponse(req, result);
        } catch (err) {
          return makeErrorResponse({ ...meta, ...classifyError(err, 'transport_error') });
        }
      }

      default:
        return makeErrorResponse({
          ...meta,
          kind: 'parse_error',
          error: { code: 'UNKNOWN_OP', message: `Unsupported op: ${String(req.op)}` },
        });
    }
  }

  
  async function dispatchRaw(raw) {
    const parsed = parseRequestObject(raw);
    if (!parsed.ok) return parsed;
    return dispatch(parsed.value);
  }

  
  async function dispatchLine(line) {
    const parsed = parseRequestLine(line);
    if (!parsed.ok) return parsed;
    return dispatch(parsed.value);
  }

  return Object.freeze({ dispatch, dispatchRaw, dispatchLine });
}

export { hashCanonical };
