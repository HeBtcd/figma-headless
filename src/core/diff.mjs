import { compareCodeUnits, isPlainObject } from './canonical.mjs';


export function escapeJsonPointerSegment(segment) {
  return String(segment).replaceAll('~', '~0').replaceAll('/', '~1');
}


export function unescapeJsonPointerSegment(token) {
  if (typeof token !== 'string') {
    throw new TypeError('JSON Pointer token must be a string');
  }
  
  for (let i = 0; i < token.length; i += 1) {
    if (token[i] === '~') {
      const next = token[i + 1];
      if (next !== '0' && next !== '1') {
        throw new SyntaxError(`Invalid RFC 6901 escape sequence in token: ${token}`);
      }
      i += 1;
    }
  }
  return token.replaceAll('~1', '/').replaceAll('~0', '~');
}


export function formatJsonPointer(segments) {
  if (segments.length === 0) return '';
  let out = '';
  for (let i = 0; i < segments.length; i += 1) {
    out += '/' + escapeJsonPointerSegment(segments[i]);
  }
  return out;
}


export function parseJsonPointer(pointer) {
  if (typeof pointer !== 'string') {
    throw new TypeError('JSON Pointer must be a string');
  }
  if (pointer === '') return [];
  if (pointer[0] !== '/') {
    throw new SyntaxError(`Non-empty RFC 6901 JSON Pointer must start with '/': ${pointer}`);
  }
  const rawTokens = pointer.slice(1).split('/');
  return rawTokens.map(unescapeJsonPointerSegment);
}


export function isValidJsonPointer(pointer) {
  if (typeof pointer !== 'string') return false;
  if (pointer === '') return true;
  if (pointer[0] !== '/') return false;
  for (let i = 1; i < pointer.length; i += 1) {
    if (pointer[i] === '~') {
      const next = pointer[i + 1];
      if (next !== '0' && next !== '1') return false;
      i += 1;
    }
  }
  return true;
}


function deepEqualJson(a, b) {
  if (a === b) return true;
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  const arrA = Array.isArray(a);
  const arrB = Array.isArray(b);
  if (arrA !== arrB) return false;
  if (arrA) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) {
    return false;
  }
  const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
  const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, k) || b[k] === undefined) return false;
    if (!deepEqualJson(a[k], b[k])) return false;
  }
  return true;
}


export function diffValues(a, b, options = {}) {
  const { maxPaths = Infinity, opaquePaths = [] } = options;

  if (maxPaths !== Infinity && (!Number.isInteger(maxPaths) || maxPaths <= 0)) {
    throw new RangeError(`maxPaths must be a positive integer or Infinity, got: ${String(maxPaths)}`);
  }

  const opaqueSet = new Set();
  for (const p of opaquePaths) {
    if (!isValidJsonPointer(p)) {
      throw new SyntaxError(`Invalid RFC 6901 JSON Pointer in opaquePaths: ${String(p)}`);
    }
    opaqueSet.add(p);
  }

  
  const allDiffs = [];

  
  function walk(left, right, path) {
    if (opaqueSet.has(path)) {
      if (!deepEqualJson(left, right)) {
        allDiffs.push({ path, a: left, b: right });
      }
      return;
    }

    if (left === right || (Number.isNaN(left) && Number.isNaN(right))) {
      return;
    }

    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
      allDiffs.push({ path, a: left, b: right });
      return;
    }

    const leftIsArr = Array.isArray(left);
    const rightIsArr = Array.isArray(right);
    if (leftIsArr !== rightIsArr) {
      allDiffs.push({ path, a: left, b: right });
      return;
    }

    if (leftIsArr) {
      const maxLen = Math.max(left.length, right.length);
      for (let i = 0; i < maxLen; i += 1) {
        const childPath = `${path}/${i}`;
        const hasL = i < left.length;
        const hasR = i < right.length;
        if (!hasL) {
          allDiffs.push({ path: childPath, a: undefined, b: right[i] });
        } else if (!hasR) {
          allDiffs.push({ path: childPath, a: left[i], b: undefined });
        } else {
          walk(left[i], right[i], childPath);
        }
      }
      return;
    }

    if (!isPlainObject(left) || !isPlainObject(right)) {
      allDiffs.push({ path, a: left, b: right });
      return;
    }

    const keySet = new Set();
    for (const k of Object.keys(left)) {
      if (left[k] !== undefined) keySet.add(k);
    }
    for (const k of Object.keys(right)) {
      if (right[k] !== undefined) keySet.add(k);
    }

    const sortedKeys = Array.from(keySet).sort(compareCodeUnits);
    for (let i = 0; i < sortedKeys.length; i += 1) {
      const k = sortedKeys[i];
      const childPath = `${path}/${escapeJsonPointerSegment(k)}`;
      const hasL = Object.prototype.hasOwnProperty.call(left, k) && left[k] !== undefined;
      const hasR = Object.prototype.hasOwnProperty.call(right, k) && right[k] !== undefined;
      if (!hasL) {
        allDiffs.push({ path: childPath, a: undefined, b: right[k] });
      } else if (!hasR) {
        allDiffs.push({ path: childPath, a: left[k], b: undefined });
      } else {
        walk(left[k], right[k], childPath);
      }
    }
  }

  walk(a, b, '');

  allDiffs.sort((d1, d2) => compareCodeUnits(d1.path, d2.path));

  const total = allDiffs.length;
  const truncated = total > maxPaths;
  const diffs = truncated ? allDiffs.slice(0, maxPaths) : allDiffs;

  return {
    equal: total === 0,
    total,
    truncated,
    diffs,
  };
}
