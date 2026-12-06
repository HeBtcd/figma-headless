


const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export const SWIFTSHADER_ARGS = Object.freeze([
  "--use-gl=angle",
  "--use-angle=swiftshader",
  "--enable-unsafe-swiftshader",
]);


export function encodeFrame(message) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    throw new TypeError("encodeFrame expects a non-null plain JSON object");
  }
  const json = JSON.stringify(message);
  if (typeof json !== "string") {
    throw new TypeError("encodeFrame message is not JSON-serializable");
  }
  const payload = Buffer.from(json, "utf8");
  const frame = Buffer.allocUnsafe(payload.length + 1);
  payload.copy(frame, 0);
  frame[payload.length] = 0;
  return frame;
}


export function createDecoderState() {
  return Object.freeze({ remainder: Buffer.alloc(0) });
}


export function decodeFrames(state, chunk) {
  if (!state || !Buffer.isBuffer(state.remainder)) {
    throw new TypeError("decodeFrames requires a valid decoder state from createDecoderState()");
  }
  let chunkBuf;
  if (typeof chunk === "string") {
    chunkBuf = Buffer.from(chunk, "utf8");
  } else if (Buffer.isBuffer(chunk)) {
    chunkBuf = chunk;
  } else if (chunk instanceof Uint8Array) {
    chunkBuf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  } else {
    throw new TypeError("decodeFrames chunk must be a Buffer, Uint8Array, or string");
  }

  const combined = state.remainder.length === 0
    ? chunkBuf
    : (chunkBuf.length === 0 ? state.remainder : Buffer.concat([state.remainder, chunkBuf]));

  const frames = [];
  let cursor = 0;
  let zeroIdx = combined.indexOf(0, cursor);

  while (zeroIdx !== -1) {
    const slice = combined.subarray(cursor, zeroIdx);
    cursor = zeroIdx + 1;

    if (slice.length === 0) {
      frames.push({
        ok: false,
        kind: "empty_frame",
        raw: "",
        error: "Empty CDP frame before NUL delimiter",
      });
    } else {
      let raw;
      try {
        raw = utf8Decoder.decode(slice);
      } catch (err) {
        frames.push({
          ok: false,
          kind: "invalid_utf8",
          rawBytes: Buffer.from(slice),
          error: err instanceof Error ? err.message : String(err),
        });
        zeroIdx = combined.indexOf(0, cursor);
        continue;
      }

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        frames.push({
          ok: false,
          kind: "invalid_json",
          raw,
          error: err instanceof Error ? err.message : String(err),
        });
        zeroIdx = combined.indexOf(0, cursor);
        continue;
      }

      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        frames.push({
          ok: false,
          kind: "invalid_message",
          raw,
          error: "CDP frame JSON must be a non-null object",
        });
      } else {
        frames.push({
          ok: true,
          message: parsed,
          raw,
        });
      }
    }

    zeroIdx = combined.indexOf(0, cursor);
  }

  const remainder = cursor < combined.length
    ? Buffer.from(combined.subarray(cursor))
    : Buffer.alloc(0);

  return {
    frames,
    state: Object.freeze({ remainder }),
  };
}


export function flushDecoder(state) {
  if (!state || !Buffer.isBuffer(state.remainder)) {
    throw new TypeError("flushDecoder requires a valid decoder state");
  }
  return {
    hasTrailingData: state.remainder.length > 0,
    pendingBytes: state.remainder.length,
    rawBytes: Buffer.from(state.remainder),
  };
}


export function buildCdpRequest(id, method, params, sessionId) {
  if (!Number.isInteger(id) || id <= 0) {
    throw new TypeError("CDP request id must be a positive integer");
  }
  if (typeof method !== "string" || method.length === 0) {
    throw new TypeError("CDP request method must be a non-empty string");
  }
  if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) {
    throw new TypeError("CDP request params must be a plain object when provided");
  }
  if (sessionId !== undefined && sessionId !== null && (typeof sessionId !== "string" || sessionId.length === 0)) {
    throw new TypeError("CDP request sessionId must be a non-empty string or null/undefined");
  }

  const request = { id, method };
  if (params !== undefined) request.params = params;
  if (sessionId) request.sessionId = sessionId;
  return request;
}


export function classifyCdpFrame(message) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    throw new TypeError("classifyCdpFrame expects a non-null plain object");
  }
  const sessionId = typeof message.sessionId === "string" ? message.sessionId : null;

  if (typeof message.id === "number") {
    if (Object.prototype.hasOwnProperty.call(message, "error") && message.error !== undefined) {
      return {
        kind: "response_error",
        id: message.id,
        error: message.error,
        sessionId,
        raw: message,
      };
    }
    return {
      kind: "response_ok",
      id: message.id,
      result: message.result ?? {},
      sessionId,
      raw: message,
    };
  }

  if (typeof message.method === "string") {
    return {
      kind: "event",
      method: message.method,
      params: message.params ?? {},
      sessionId,
      raw: message,
    };
  }

  return {
    kind: "unknown",
    raw: message,
  };
}


export function buildLaunchArgs({ userDataDir, headless = "new", extraArgs = [], url = null }) {
  if (typeof userDataDir !== "string" || userDataDir.length === 0) {
    throw new TypeError("buildLaunchArgs requires a non-empty userDataDir string");
  }
  if (headless !== "new" && headless !== "old" && headless !== false) {
    throw new TypeError('buildLaunchArgs headless must be "new", "old", or false');
  }
  if (!Array.isArray(extraArgs) || !extraArgs.every((a) => typeof a === "string")) {
    throw new TypeError("buildLaunchArgs extraArgs must be an array of strings");
  }
  if (url !== null && url !== undefined && (typeof url !== "string" || url.length === 0)) {
    throw new TypeError("buildLaunchArgs url must be a non-empty string or null");
  }

  for (const arg of extraArgs) {
    if (arg === "--remote-debugging-port" || arg.startsWith("--remote-debugging-port=")) {
      throw new TypeError("extraArgs must not specify --remote-debugging-port (pipe-only transport)");
    }
    if (arg === "--user-data-dir" || arg.startsWith("--user-data-dir=")) {
      throw new TypeError("extraArgs must not override --user-data-dir; pass userDataDir option explicitly");
    }
  }

  const args = [];
  if (headless === "new") args.push("--headless=new");
  else if (headless === "old") args.push("--headless");

  args.push(
    "--remote-debugging-pipe",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-default-apps",
    "--disable-sync",
    "--mute-audio",
    ...extraArgs,
  );

  if (url) args.push(url);
  return args;
}
