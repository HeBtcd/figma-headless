function compareCodeUnits(a, b) {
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
