import { createHash } from 'node:crypto';







export function compareCodeUnits(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}







export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}







export function canonicalizeValue(value) {
  return normalizeNode(value, new Set());
}






function normalizeNode(value, seen) {
  if (value === null) return null;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return value;
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Non-finite number cannot be canonically serialized: ${String(value)}`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (t !== 'object') {
    throw new TypeError(`Unsupported value type for canonical JSON: ${t}`);
  }
  if (seen.has(value)) {
    throw new TypeError('Circular reference cannot be canonically serialized');
  }
  if (Array.isArray(value)) {
    seen.add(value);
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      out[i] = item === undefined ? null : normalizeNode(item, seen);
    }
    seen.delete(value);
    return out;
  }
  if (!isPlainObject(value)) {
    const tag = Object.prototype.toString.call(value);
    throw new TypeError(`Non-plain object cannot be canonically serialized: ${tag}`);
  }
  seen.add(value);
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort(compareCodeUnits);
  const out = {};
  for (const k of keys) {
    out[k] = normalizeNode(value[k], seen);
  }
  seen.delete(value);
  return out;
}











export function canonicalJson(value) {
  return serializeNode(value, new Set());
}






function serializeNode(value, seen) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'string') return JSON.stringify(value);
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Non-finite number cannot be canonically serialized: ${String(value)}`);
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (t !== 'object') {
    throw new TypeError(`Unsupported value type for canonical JSON: ${t}`);
  }
  if (seen.has(value)) {
    throw new TypeError('Circular reference cannot be canonically serialized');
  }
  if (Array.isArray(value)) {
    seen.add(value);
    const parts = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      parts[i] = item === undefined ? 'null' : serializeNode(item, seen);
    }
    seen.delete(value);
    return `[${parts.join(',')}]`;
  }
  if (!isPlainObject(value)) {
    const tag = Object.prototype.toString.call(value);
    throw new TypeError(`Non-plain object cannot be canonically serialized: ${tag}`);
  }
  seen.add(value);
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort(compareCodeUnits);
  const parts = new Array(keys.length);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    parts[i] = `${JSON.stringify(k)}:${serializeNode(value[k], seen)}`;
  }
  seen.delete(value);
  return `{${parts.join(',')}}`;
}






export function sha256Hex(input) {
  if (typeof input === 'string') {
    return createHash('sha256').update(input, 'utf8').digest('hex');
  }
  if (input instanceof Uint8Array) {
    return createHash('sha256').update(input).digest('hex');
  }
  throw new TypeError('sha256Hex requires a string or Uint8Array');
}






export function hashCanonical(value) {
  return sha256Hex(canonicalJson(value));
}
