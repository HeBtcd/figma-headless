



import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseFetchRules } from "./fetch.mjs";

export const CAPTURE_PROTOCOL = "cdp-pool.capture";

const SHA256_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const STRIPPED_REPLAY_HEADERS = new Set([
  "transfer-encoding",
  "content-encoding",
  "content-length",
]);

export class CaptureError extends TypeError {
  constructor(code, path, detail) {
    super(`${code} at ${path}: ${detail}`);
    this.name = "CaptureError";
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

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeRecordedHeaders(rawHeaders) {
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
  entries.sort((a, b) => compareCodeUnits(a.name, b.name) ||
    compareCodeUnits(a.name, b.name) ||
    compareCodeUnits(a.value, b.value));
  return entries;
}

function sortManifestEntries(entries) {
  return [...entries].sort((a, b) =>
    compareCodeUnits(a.url, b.url) ||
    compareCodeUnits(a.method, b.method) ||
    (a.status - b.status) ||
    compareCodeUnits(a.bodySha256 ?? "", b.bodySha256 ?? "") ||
    compareCodeUnits(a.requestId, b.requestId),
  );
}

function serializeCanonicalManifest(manifest) {
  return JSON.stringify(manifest, null, 2) + "\n";
}

async function writeBlobContentAddressed(blobsDir, bodyBytes) {
  const sha = sha256Hex(bodyBytes);
  const blobPath = join(blobsDir, sha);
  try {
    await writeFile(blobPath, bodyBytes, { flag: "wx" });
    return { ok: true, sha, blobPath, deduplicated: false };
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
    if (existingSha !== sha || Buffer.compare(existing, bodyBytes) !== 0) {
      return {
        ok: false,
        kind: "blob_collision",
        sha,
        existingSha,
        blobPath,
        error: `Existing blob at ${blobPath} does not match expected sha256 ${sha}`,
      };
    }
    return { ok: true, sha, blobPath, deduplicated: true };
  }
}


export function extractBase64Field(resultObj, fieldName) {
  if (!isPlainObject(resultObj)) {
    throw new CaptureError("INVALID_RESULT", "resultObj", "resultObj must be a plain object");
  }
  if (typeof fieldName !== "string" || fieldName.length === 0) {
    throw new CaptureError("INVALID_FIELD", "fieldName", "fieldName must be a non-empty string");
  }
  if (!Object.prototype.hasOwnProperty.call(resultObj, fieldName)) {
    throw new CaptureError("MISSING_FIELD", `resultObj.${fieldName}`, `Missing field "${fieldName}"`);
  }
  const value = resultObj[fieldName];
  if (typeof value !== "string") {
    throw new CaptureError("INVALID_BASE64", `resultObj.${fieldName}`, `Field "${fieldName}" must be a base64 string`);
  }
  if (!BASE64_RE.test(value)) {
    throw new CaptureError("INVALID_BASE64", `resultObj.${fieldName}`, `Field "${fieldName}" is not valid base64`);
  }
  const buffer = Buffer.from(value, "base64");
  return {
    buffer,
    bytes: buffer.length,
    sha256: sha256Hex(buffer),
  };
}


export async function writeBase64FieldToFile(resultObj, fieldName, outFile) {
  if (typeof outFile !== "string" || outFile.length === 0) {
    throw new CaptureError("INVALID_OUT_FILE", "outFile", "outFile must be a non-empty string");
  }
  const { buffer, bytes, sha256 } = extractBase64Field(resultObj, fieldName);
  const absPath = resolve(outFile);
  await mkdir(dirname(absPath), { recursive: true });
  await writeFile(absPath, buffer);
  return {
    path: absPath,
    bytes,
    sha256,
  };
}

function readBlobForReplay(sha, { blobsDir, blobs }) {
  if (blobs !== null && blobs !== undefined) {
    const raw = blobs instanceof Map ? blobs.get(sha) : blobs[sha];
    if (raw === undefined) {
      throw new CaptureError("MISSING_BLOB", `blobs.${sha}`, `Missing blob for sha256 ${sha}`);
    }
    const buf = Buffer.isBuffer(raw)
      ? raw
      : (raw instanceof Uint8Array ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : null);
    if (!buf) {
      throw new CaptureError("INVALID_BLOB", `blobs.${sha}`, "Blob value must be a Buffer or Uint8Array");
    }
    const actualSha = sha256Hex(buf);
    if (actualSha !== sha) {
      throw new CaptureError("BLOB_HASH_MISMATCH", `blobs.${sha}`, `Expected sha256 ${sha}, got ${actualSha}`);
    }
    return buf;
  }

  const blobPath = join(blobsDir, sha);
  let buf;
  try {
    buf = readFileSync(blobPath);
  } catch (err) {
    throw new CaptureError(
      "MISSING_BLOB",
      blobPath,
      err instanceof Error ? err.message : String(err),
    );
  }
  const actualSha = sha256Hex(buf);
  if (actualSha !== sha) {
    throw new CaptureError("BLOB_HASH_MISMATCH", blobPath, `Expected sha256 ${sha}, got ${actualSha}`);
  }
  return buf;
}


export function manifestToFetchRules(manifest, options) {
  if (!isPlainObject(manifest)) {
    throw new CaptureError("INVALID_MANIFEST", "manifest", "manifest must be a plain object");
  }
  if (manifest.protocol !== CAPTURE_PROTOCOL) {
    throw new CaptureError(
      "INVALID_MANIFEST",
      "manifest.protocol",
      `manifest.protocol must be "${CAPTURE_PROTOCOL}"`,
    );
  }
  if (!Array.isArray(manifest.entries)) {
    throw new CaptureError("INVALID_MANIFEST", "manifest.entries", "manifest.entries must be an array");
  }
  if (!isPlainObject(options)) {
    throw new CaptureError("INVALID_OPTIONS", "options", "options must be an object with blobsDir or blobs");
  }
  const { blobsDir = null, blobs = null } = options;
  if (blobs === null && (typeof blobsDir !== "string" || blobsDir.length === 0)) {
    throw new CaptureError("INVALID_OPTIONS", "options.blobsDir", "blobsDir must be a non-empty string when blobs map is not provided");
  }

  const validatedEntries = [];
  for (let i = 0; i < manifest.entries.length; i++) {
    const entry = manifest.entries[i];
    const path = `manifest.entries[${i}]`;
    if (!isPlainObject(entry)) {
      throw new CaptureError("INVALID_ENTRY", path, "entry must be a plain object");
    }
    if (typeof entry.url !== "string" || entry.url.length === 0) {
      throw new CaptureError("INVALID_ENTRY", `${path}.url`, "entry.url must be a non-empty string");
    }
    if (entry.method !== undefined && (typeof entry.method !== "string" || entry.method.length === 0)) {
      throw new CaptureError("INVALID_ENTRY", `${path}.method`, "entry.method must be a non-empty string when provided");
    }

    if (entry.failed === true && (entry.bodySha256 === null || entry.bodySha256 === undefined)) {
      continue;
    }

    if (!Number.isInteger(entry.status) || entry.status < 100 || entry.status > 599) {
      throw new CaptureError("INVALID_ENTRY", `${path}.status`, "entry.status must be an HTTP integer in 100..599");
    }
    if (typeof entry.bodySha256 !== "string" || !SHA256_RE.test(entry.bodySha256)) {
      throw new CaptureError("INVALID_ENTRY", `${path}.bodySha256`, "entry.bodySha256 must be a 64-char lowercase hex sha256");
    }
    if (entry.headers !== undefined && !Array.isArray(entry.headers) && !isPlainObject(entry.headers)) {
      throw new CaptureError("INVALID_ENTRY", `${path}.headers`, "entry.headers must be an array or plain object");
    }

    validatedEntries.push({
      requestId: typeof entry.requestId === "string" ? entry.requestId : String(i),
      url: entry.url,
      method: typeof entry.method === "string" ? entry.method.toUpperCase() : "GET",
      status: entry.status,
      statusText: typeof entry.statusText === "string" ? entry.statusText : "",
      headers: normalizeRecordedHeaders(entry.headers),
      bodySha256: entry.bodySha256,
    });
  }

  const sorted = sortManifestEntries(validatedEntries);
  const rawRules = [];

  for (const entry of sorted) {
    const blobBytes = readBlobForReplay(entry.bodySha256, { blobsDir, blobs });
    const replayHeaders = [];
    for (const h of entry.headers) {
      if (STRIPPED_REPLAY_HEADERS.has(h.name.toLowerCase())) continue;
      replayHeaders.push({ name: h.name, value: h.value });
    }
    replayHeaders.push({ name: "content-length", value: String(blobBytes.length) });

    const action = {
      kind: "fulfill",
      status: entry.status,
      headers: replayHeaders,
      bodyBase64: blobBytes.toString("base64"),
    };
    if (entry.statusText.length > 0) {
      action.responsePhrase = entry.statusText;
    }

    rawRules.push({
      match: {
        urlRegex: `^${escapeRegex(entry.url)}$`,
        method: entry.method,
      },
      action,
    });
  }

  return parseFetchRules(rawRules);
}


export async function attachResponseRecorder(pipe, options) {
  if (!pipe || typeof pipe.send !== "function" || typeof pipe.onEvent !== "function") {
    throw new CaptureError("INVALID_PIPE", "pipe", "attachResponseRecorder requires a CDP pipe handle with send() and onEvent()");
  }
  if (!isPlainObject(options)) {
    throw new CaptureError("INVALID_OPTIONS", "options", "attachResponseRecorder requires an options object");
  }

  const {
    sessionId,
    outDir,
    maxEntries = 2000,
    maxBodyBytes = 64 * 1024 * 1024,
    timeoutMs = 15000,
  } = options;

  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new CaptureError("MISSING_SESSION_ID", "options.sessionId", "attachResponseRecorder requires an explicit non-empty sessionId");
  }
  if (typeof outDir !== "string" || outDir.length === 0) {
    throw new CaptureError("MISSING_OUT_DIR", "options.outDir", "attachResponseRecorder requires an explicit non-empty outDir");
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 0) {
    throw new CaptureError("INVALID_OPTIONS", "options.maxEntries", "maxEntries must be a non-negative integer");
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new CaptureError("INVALID_OPTIONS", "options.maxBodyBytes", "maxBodyBytes must be a non-negative integer");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CaptureError("INVALID_OPTIONS", "options.timeoutMs", "timeoutMs must be a positive finite number");
  }

  const absOutDir = resolve(outDir);
  const blobsDir = join(absOutDir, "blobs");
  const manifestPath = join(absOutDir, "manifest.json");
  await mkdir(blobsDir, { recursive: true });

  const requests = new Map();
  const inFlight = new Set();
  const blobHashes = new Set();
  const errors = [];
  let stopped = false;
  let stopPromise = null;

  const unsub = pipe.onEvent((event) => {
    if (stopped) return;
    if ((event.sessionId ?? null) !== sessionId) return;
    const params = event.params && typeof event.params === "object" ? event.params : {};
    const requestId = params.requestId;
    if (typeof requestId !== "string" || requestId.length === 0) return;

    if (event.method === "Network.requestWillBeSent") {
      if (!requests.has(requestId)) {
        if (requests.size >= maxEntries) return;
        requests.set(requestId, {
          requestId,
          url: typeof params.request?.url === "string" ? params.request.url : "",
          method: typeof params.request?.method === "string" ? params.request.method.toUpperCase() : "GET",
          status: null,
          statusText: "",
          mimeType: "",
          resourceType: typeof params.type === "string" ? params.type : null,
          headers: [],
          bodySha256: null,
          bodyBytes: null,
          failed: false,
          errorText: null,
        });
      } else {
        const entry = requests.get(requestId);
        if (typeof params.request?.url === "string") entry.url = params.request.url;
        if (typeof params.request?.method === "string") entry.method = params.request.method.toUpperCase();
        if (typeof params.type === "string") entry.resourceType = params.type;
      }
      return;
    }

    if (event.method === "Network.responseReceived") {
      let entry = requests.get(requestId);
      if (!entry) {
        if (requests.size >= maxEntries) return;
        entry = {
          requestId,
          url: "",
          method: "GET",
          status: null,
          statusText: "",
          mimeType: "",
          resourceType: null,
          headers: [],
          bodySha256: null,
          bodyBytes: null,
          failed: false,
          errorText: null,
        };
        requests.set(requestId, entry);
      }
      const resp = params.response && typeof params.response === "object" ? params.response : {};
      if (typeof resp.url === "string" && resp.url.length > 0) entry.url = resp.url;
      if (typeof resp.status === "number") entry.status = resp.status;
      if (typeof resp.statusText === "string") entry.statusText = resp.statusText;
      if (typeof resp.mimeType === "string") entry.mimeType = resp.mimeType;
      if (typeof params.type === "string") entry.resourceType = params.type;
      entry.headers = normalizeRecordedHeaders(resp.headers);
      return;
    }

    if (event.method === "Network.loadingFailed") {
      const entry = requests.get(requestId);
      if (!entry) return;
      entry.failed = true;
      entry.errorText = typeof params.errorText === "string" ? params.errorText : null;
      return;
    }

    if (event.method === "Network.loadingFinished") {
      const entry = requests.get(requestId);
      if (!entry || entry.status === null) return;

      const task = (async () => {
        const bodyRes = await pipe.send(
          "Network.getResponseBody",
          { requestId },
          { sessionId, timeoutMs },
        );
        if (!bodyRes.ok) {
          errors.push({
            kind: "get_response_body_failed",
            requestId,
            url: entry.url,
            error: bodyRes,
          });
          return;
        }
        const rawBody = typeof bodyRes.result?.body === "string" ? bodyRes.result.body : "";
        const bodyBytes = bodyRes.result?.base64Encoded === true
          ? Buffer.from(rawBody, "base64")
          : Buffer.from(rawBody, "utf8");

        if (bodyBytes.length > maxBodyBytes) {
          errors.push({
            kind: "body_too_large",
            requestId,
            url: entry.url,
            bytes: bodyBytes.length,
            maxBodyBytes,
          });
          return;
        }

        const writeRes = await writeBlobContentAddressed(blobsDir, bodyBytes);
        if (!writeRes.ok) {
          errors.push({
            kind: writeRes.kind,
            requestId,
            url: entry.url,
            error: writeRes.error,
          });
          return;
        }

        blobHashes.add(writeRes.sha);
        entry.bodySha256 = writeRes.sha;
        entry.bodyBytes = bodyBytes.length;
      })().finally(() => {
        inFlight.delete(task);
      });

      inFlight.add(task);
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
      async stop() {
        return {
          ok: false,
          alreadyStopped: true,
          manifestPath,
          entryCount: 0,
          blobCount: 0,
          errors: [{ kind: "network_enable_failed", error: enableResult }],
        };
      },
    });
  }

  function stop({ timeoutMs: stopTimeoutMs = timeoutMs } = {}) {
    if (!Number.isFinite(stopTimeoutMs) || stopTimeoutMs <= 0) {
      throw new CaptureError("INVALID_OPTIONS", "stop.timeoutMs", "stop timeoutMs must be a positive finite number");
    }
    if (stopPromise) return stopPromise;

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

      const finalizedEntries = [];
      for (const entry of requests.values()) {
        if (entry.status === null && !entry.failed) continue;
        finalizedEntries.push({
          requestId: entry.requestId,
          url: entry.url,
          method: entry.method,
          status: entry.status,
          statusText: entry.statusText,
          mimeType: entry.mimeType,
          resourceType: entry.resourceType,
          headers: entry.headers,
          bodySha256: entry.bodySha256,
          bodyBytes: entry.bodyBytes,
          failed: entry.failed,
          errorText: entry.errorText,
        });
      }

      const sortedEntries = sortManifestEntries(finalizedEntries);
      const manifest = {
        protocol: CAPTURE_PROTOCOL,
        entries: sortedEntries,
      };
      await writeFile(manifestPath, serializeCanonicalManifest(manifest), "utf8");

      return {
        ok: errors.length === 0,
        manifestPath,
        entryCount: sortedEntries.length,
        blobCount: blobHashes.size,
        errors: [...errors],
        disableResult,
      };
    })();

    return stopPromise;
  }

  return Object.freeze({
    ok: true,
    sessionId,
    outDir: absOutDir,
    enableResult,
    stop,
  });
}
