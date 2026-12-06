


const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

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
