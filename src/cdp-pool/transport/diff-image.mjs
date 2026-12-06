import { createHash } from "node:crypto";
import { PNG } from "pngjs";

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 268435456;

export class PngError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = "PngError";
    this.code = code;
    this.detail = detail;
  }
}

function toUint8Array(bytes, label) {
  if (bytes instanceof Uint8Array) return bytes;
  throw new PngError("INVALID_INPUT", `${label} must be a Uint8Array or Buffer`);
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function decodePng(bytes) {
  const buf = toUint8Array(bytes, "bytes");
  if (buf.length < 8) {
    throw new PngError("INVALID_SIGNATURE", `PNG input too short (${buf.length} bytes)`);
  }
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) {
      throw new PngError("INVALID_SIGNATURE", `Invalid PNG magic byte at offset ${i}`);
    }
  }
  let parsed;
  try {
    const nodeBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    parsed = PNG.sync.read(nodeBuf);
  } catch (err) {
    throw new PngError("DECODE_FAILED", err instanceof Error ? err.message : String(err));
  }
  if (parsed.width <= 0 || parsed.height <= 0) {
    throw new PngError("INVALID_DIMENSIONS", `PNG dimensions must be positive, got ${parsed.width}x${parsed.height}`);
  }
  if (parsed.width * parsed.height > MAX_PIXELS) {
    throw new PngError("DIMENSIONS_TOO_LARGE", `PNG pixel count ${parsed.width * parsed.height} exceeds limit ${MAX_PIXELS}`);
  }
  const colorType = parsed.colorType ?? (parsed.alpha ? 6 : 2);
  return {
    width: parsed.width,
    height: parsed.height,
    bitDepth: parsed.depth ?? 8,
    colorType,
    alpha: Boolean(parsed.alpha) || colorType === 4 || colorType === 6,
    trns: null,
    rgba: new Uint8Array(parsed.data.buffer, parsed.data.byteOffset, parsed.data.byteLength),
  };
}

export function diffPng(bytesA, bytesB, { maxChannelDelta = 0 } = {}) {
  const bufA = toUint8Array(bytesA, "bytesA");
  const bufB = toUint8Array(bytesB, "bytesB");
  if (!Number.isInteger(maxChannelDelta) || maxChannelDelta < 0 || maxChannelDelta > 255) {
    throw new PngError("INVALID_OPTION", "maxChannelDelta must be an integer in 0..255");
  }

  const sha256A = sha256Hex(bufA);
  const sha256B = sha256Hex(bufB);
  const imgA = decodePng(bufA);
  const imgB = decodePng(bufB);

  if (imgA.width !== imgB.width || imgA.height !== imgB.height) {
    return {
      identical: false,
      dimensionMismatch: true,
      widthA: imgA.width,
      heightA: imgA.height,
      widthB: imgB.width,
      heightB: imgB.height,
      totalPixels: Math.max(imgA.width * imgA.height, imgB.width * imgB.height),
      diffPixels: null,
      diffRatio: null,
      maxChannelDiff: null,
      bbox: null,
      sha256A,
      sha256B,
      alphaA: imgA.alpha,
      alphaB: imgB.alpha,
      trnsA: imgA.trns,
      trnsB: imgB.trns,
    };
  }

  const { width, height } = imgA;
  const totalPixels = width * height;
  const rgbaA = imgA.rgba;
  const rgbaB = imgB.rgba;

  let diffPixels = 0;
  let maxChannelDiff = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = rowOff + x * 4;
      const dr = Math.abs(rgbaA[i] - rgbaB[i]);
      const dg = Math.abs(rgbaA[i + 1] - rgbaB[i + 1]);
      const db = Math.abs(rgbaA[i + 2] - rgbaB[i + 2]);
      const da = Math.abs(rgbaA[i + 3] - rgbaB[i + 3]);
      const d = Math.max(dr, dg, db, da);
      if (d > maxChannelDiff) maxChannelDiff = d;
      if (d > maxChannelDelta) {
        diffPixels++;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  return {
    identical: diffPixels === 0,
    dimensionMismatch: false,
    widthA: width,
    heightA: height,
    widthB: width,
    heightB: height,
    totalPixels,
    diffPixels,
    diffRatio: totalPixels === 0 ? 0 : diffPixels / totalPixels,
    maxChannelDiff,
    bbox: diffPixels > 0 ? { minX, minY, maxX, maxY } : null,
    sha256A,
    sha256B,
    alphaA: imgA.alpha,
    alphaB: imgB.alpha,
    trnsA: imgA.trns,
    trnsB: imgB.trns,
  };
}
