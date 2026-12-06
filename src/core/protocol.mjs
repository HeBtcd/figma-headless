import { isPlainObject } from './canonical.mjs';
import { isValidJsonPointer } from './diff.mjs';

export const STATIC_OPS = Object.freeze([
  'wasm.parse',
  'wasm.symbols',
  'wasm.carve',
  'wasm.strings',
  'wasm.calls',
  'wasm.diff',
  'wasm.disasm',
  'asar.tree',
  'asar.read',
  'asar.diff',
  'js.chunks',
  'js.module',
  'js.calls',
  'kiwi.schema',
  'kiwi.decode',
  'fig.parse',
  'fig.decode',
  'png.diff',
  'hash',
  'diff',
]);

export const LIVE_OPS = Object.freeze([
  'cdp.send',
  'cdp.waitEvent',
  'cdp.fetchEnable',
  'cdp.fetchDisable',
  'cdp.fetchLog',
  'cdp.recordStart',
  'cdp.recordStop',
  'cdp.fetchReplay',
  'cdp.wsStart',
  'cdp.wsLog',
  'cdp.wsStop',
  'instance.info',
]);

export const ALL_OPS = Object.freeze([...STATIC_OPS, ...LIVE_OPS]);

const STATIC_OP_SET = new Set(STATIC_OPS);
const LIVE_OP_SET = new Set(LIVE_OPS);
const ALL_OP_SET = new Set(ALL_OPS);

const VALID_ENCODINGS = new Set(['utf8', 'base64', 'hex']);
const VALID_REQUEST_STAGES = new Set(['Request', 'Response']);


export function isLiveOp(op) {
  return LIVE_OP_SET.has(op);
}


export function isStaticOp(op) {
  return STATIC_OP_SET.has(op);
}


function parseFail(code, message, meta = {}) {
  const err = { code, message };
  if (meta.field !== undefined) err.field = meta.field;
  if (meta.unexpectedKeys !== undefined) err.unexpectedKeys = meta.unexpectedKeys;
  const out = { ok: false, kind: 'parse_error', error: err };
  if (meta.id !== undefined) out.id = meta.id;
  if (meta.op !== undefined) out.op = meta.op;
  return out;
}


function rejectExtraKeys(obj, allowed, meta) {
  const extra = Object.keys(obj).filter((k) => !allowed.has(k));
  if (extra.length > 0) {
    extra.sort();
    return parseFail(
      'UNEXPECTED_PROPERTY',
      `Unexpected properties for op "${meta.op}": ${extra.join(', ')}`,
      { ...meta, unexpectedKeys: extra },
    );
  }
  return null;
}


function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}


function isNonNegSafeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}


function isPosSafeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}


function isValidBase64(v) {
  if (typeof v !== 'string') return false;
  if (v.length === 0) return true;
  if (v.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]*={0,2}$/.test(v);
}


function isValidJsonValue(value, seen = new Set()) {
  if (value === null) return true;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return true;
  if (t === 'number') return Number.isFinite(value);
  if (t !== 'object') return false;
  if (seen.has(value)) return false;
  if (Array.isArray(value)) {
    seen.add(value);
    for (let i = 0; i < value.length; i += 1) {
      if (!isValidJsonValue(value[i], seen)) {
        seen.delete(value);
        return false;
      }
    }
    seen.delete(value);
    return true;
  }
  if (!isPlainObject(value)) return false;
  seen.add(value);
  for (const k of Object.keys(value)) {
    if (!isValidJsonValue(value[k], seen)) {
      seen.delete(value);
      return false;
    }
  }
  seen.delete(value);
  return true;
}


function parseFetchPatternsField(rawPatterns, meta) {
  if (!Array.isArray(rawPatterns)) {
    return parseFail('INVALID_FIELD', 'Field "patterns" must be an array of CDP RequestPattern objects', {
      ...meta,
      field: 'patterns',
    });
  }
  const patterns = [];
  for (let i = 0; i < rawPatterns.length; i += 1) {
    const pat = rawPatterns[i];
    if (!isPlainObject(pat)) {
      return parseFail('INVALID_FIELD', `patterns[${i}] must be a plain object`, {
        ...meta,
        field: 'patterns',
      });
    }
    const extraPat = rejectExtraKeys(pat, new Set(['urlPattern', 'resourceType', 'requestStage']), meta);
    if (extraPat) return extraPat;
    const outPat = {};
    if (Object.prototype.hasOwnProperty.call(pat, 'urlPattern')) {
      if (typeof pat.urlPattern !== 'string') {
        return parseFail('INVALID_FIELD', `patterns[${i}].urlPattern must be a string`, { ...meta, field: 'patterns' });
      }
      outPat.urlPattern = pat.urlPattern;
    }
    if (Object.prototype.hasOwnProperty.call(pat, 'resourceType')) {
      if (!isNonEmptyString(pat.resourceType)) {
        return parseFail('INVALID_FIELD', `patterns[${i}].resourceType must be a non-empty string`, { ...meta, field: 'patterns' });
      }
      outPat.resourceType = pat.resourceType;
    }
    if (Object.prototype.hasOwnProperty.call(pat, 'requestStage')) {
      if (typeof pat.requestStage !== 'string' || !VALID_REQUEST_STAGES.has(pat.requestStage)) {
        return parseFail('INVALID_FIELD', `patterns[${i}].requestStage must be "Request" or "Response"`, { ...meta, field: 'patterns' });
      }
      outPat.requestStage = pat.requestStage;
    }
    patterns.push(Object.freeze(outPat));
  }
  return { ok: true, value: Object.freeze(patterns) };
}


function parseFetchRuleEntry(rawRule, index, meta) {
  const fieldPrefix = `rules[${index}]`;
  if (!isPlainObject(rawRule)) {
    return parseFail('INVALID_FIELD', `${fieldPrefix} must be a plain object`, { ...meta, field: fieldPrefix });
  }
  const extraRule = rejectExtraKeys(rawRule, new Set(['match', 'action']), meta);
  if (extraRule) return extraRule;

  if (!isPlainObject(rawRule.match)) {
    return parseFail('INVALID_FIELD', `${fieldPrefix}.match must be a plain object`, { ...meta, field: `${fieldPrefix}.match` });
  }
  const extraMatch = rejectExtraKeys(
    rawRule.match,
    new Set(['urlIncludes', 'urlRegex', 'resourceType', 'method']),
    meta,
  );
  if (extraMatch) return extraMatch;

  
  const match = {};
  for (const key of ['urlIncludes', 'urlRegex', 'resourceType', 'method']) {
    if (Object.prototype.hasOwnProperty.call(rawRule.match, key)) {
      const val = rawRule.match[key];
      if (!isNonEmptyString(val)) {
        return parseFail('INVALID_FIELD', `${fieldPrefix}.match.${key} must be a non-empty string`, {
          ...meta,
          field: `${fieldPrefix}.match.${key}`,
        });
      }
      if (key === 'urlRegex') {
        try {
          new RegExp(val);
        } catch (err) {
          return parseFail(
            'INVALID_FIELD',
            `${fieldPrefix}.match.urlRegex is not a valid RegExp: ${err instanceof Error ? err.message : String(err)}`,
            { ...meta, field: `${fieldPrefix}.match.urlRegex` },
          );
        }
      }
      match[key] = val;
    }
  }

  if (!isPlainObject(rawRule.action)) {
    return parseFail('INVALID_FIELD', `${fieldPrefix}.action must be a plain object`, { ...meta, field: `${fieldPrefix}.action` });
  }

  const rawAction = rawRule.action;
  const kind = rawAction.kind;
  if (kind === 'continue') {
    const extraAct = rejectExtraKeys(rawAction, new Set(['kind']), meta);
    if (extraAct) return extraAct;
    return { ok: true, value: Object.freeze({ match: Object.freeze(match), action: Object.freeze({ kind: 'continue' }) }) };
  }

  if (kind === 'fail') {
    const extraAct = rejectExtraKeys(rawAction, new Set(['kind', 'errorReason']), meta);
    if (extraAct) return extraAct;
    if (!isNonEmptyString(rawAction.errorReason)) {
      return parseFail('INVALID_FIELD', `${fieldPrefix}.action.errorReason must be a non-empty string`, {
        ...meta,
        field: `${fieldPrefix}.action.errorReason`,
      });
    }
    return {
      ok: true,
      value: Object.freeze({
        match: Object.freeze(match),
        action: Object.freeze({ kind: 'fail', errorReason: rawAction.errorReason }),
      }),
    };
  }

  if (kind === 'fulfill') {
    const extraAct = rejectExtraKeys(rawAction, new Set(['kind', 'status', 'headers', 'bodyBase64']), meta);
    if (extraAct) return extraAct;
    if (
      typeof rawAction.status !== 'number' ||
      !Number.isSafeInteger(rawAction.status) ||
      rawAction.status < 100 ||
      rawAction.status > 599
    ) {
      return parseFail('INVALID_FIELD', `${fieldPrefix}.action.status must be an HTTP status integer 100..599`, {
        ...meta,
        field: `${fieldPrefix}.action.status`,
      });
    }
    if (!isValidBase64(rawAction.bodyBase64)) {
      return parseFail('INVALID_FIELD', `${fieldPrefix}.action.bodyBase64 must be a valid base64 string`, {
        ...meta,
        field: `${fieldPrefix}.action.bodyBase64`,
      });
    }

    
    const action = { kind: 'fulfill', status: rawAction.status, bodyBase64: rawAction.bodyBase64 };
    if (Object.prototype.hasOwnProperty.call(rawAction, 'headers')) {
      const rawHeaders = rawAction.headers;
      if (Array.isArray(rawHeaders)) {
        const parsedHeaders = [];
        for (let h = 0; h < rawHeaders.length; h += 1) {
          const entry = rawHeaders[h];
          if (!isPlainObject(entry)) {
            return parseFail('INVALID_FIELD', `${fieldPrefix}.action.headers[${h}] must be an object`, {
              ...meta,
              field: `${fieldPrefix}.action.headers`,
            });
          }
          const extraH = rejectExtraKeys(entry, new Set(['name', 'value']), meta);
          if (extraH) return extraH;
          if (!isNonEmptyString(entry.name) || typeof entry.value !== 'string') {
            return parseFail(
              'INVALID_FIELD',
              `${fieldPrefix}.action.headers[${h}] requires non-empty string "name" and string "value"`,
              { ...meta, field: `${fieldPrefix}.action.headers` },
            );
          }
          parsedHeaders.push(Object.freeze({ name: entry.name, value: entry.value }));
        }
        action.headers = Object.freeze(parsedHeaders);
      } else if (isPlainObject(rawHeaders)) {
        const parsedHeaders = [];
        for (const k of Object.keys(rawHeaders)) {
          if (k.length === 0 || typeof rawHeaders[k] !== 'string') {
            return parseFail(
              'INVALID_FIELD',
              `${fieldPrefix}.action.headers map entries must have non-empty keys and string values`,
              { ...meta, field: `${fieldPrefix}.action.headers` },
            );
          }
          parsedHeaders.push(Object.freeze({ name: k, value: rawHeaders[k] }));
        }
        action.headers = Object.freeze(parsedHeaders);
      } else {
        return parseFail('INVALID_FIELD', `${fieldPrefix}.action.headers must be an array or string map`, {
          ...meta,
          field: `${fieldPrefix}.action.headers`,
        });
      }
    }
    return {
      ok: true,
      value: Object.freeze({ match: Object.freeze(match), action: Object.freeze(action) }),
    };
  }

  return parseFail('INVALID_FIELD', `${fieldPrefix}.action.kind must be "continue", "fail", or "fulfill"`, {
    ...meta,
    field: `${fieldPrefix}.action.kind`,
  });
}


export function parseRequestObject(raw) {
  if (!isPlainObject(raw)) {
    return parseFail('INVALID_REQUEST', 'Request must be a JSON object');
  }

  let id;
  if (Object.prototype.hasOwnProperty.call(raw, 'id')) {
    const rawId = raw.id;
    const validId =
      typeof rawId === 'string' ||
      (typeof rawId === 'number' && Number.isFinite(rawId));
    if (!validId) {
      return parseFail('INVALID_FIELD', 'Field "id" must be a string or finite number', {
        field: 'id',
      });
    }
    id = rawId;
  }

  const op = raw.op;
  if (typeof op !== 'string' || !ALL_OP_SET.has(op)) {
    return parseFail(
      'UNKNOWN_OP',
      `Field "op" must be one of: ${ALL_OPS.join(', ')}`,
      { id, field: 'op' },
    );
  }

  const meta = { id, op };
  const base = id !== undefined ? { op, id } : { op };

  switch (op) {
    case 'wasm.parse': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'path', 'includeDetails']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.path)) {
        return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
      }
      let includeDetails = false;
      if (Object.prototype.hasOwnProperty.call(raw, 'includeDetails')) {
        if (typeof raw.includeDetails !== 'boolean') {
          return parseFail('INVALID_FIELD', 'Field "includeDetails" must be a boolean', { ...meta, field: 'includeDetails' });
        }
        includeDetails = raw.includeDetails;
      }
      return { ok: true, value: Object.freeze({ ...base, path: raw.path, includeDetails }) };
    }

    case 'wasm.symbols': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'path', 'contains', 'offset', 'limit']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.path)) {
        return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
      }
      const parsed = { ...base, path: raw.path };
      if (Object.prototype.hasOwnProperty.call(raw, 'contains')) {
        if (!isNonEmptyString(raw.contains)) {
          return parseFail('INVALID_FIELD', 'Field "contains" must be a non-empty string', { ...meta, field: 'contains' });
        }
        parsed.contains = raw.contains;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'offset')) {
        if (!isNonNegSafeInt(raw.offset)) {
          return parseFail('INVALID_FIELD', 'Field "offset" must be a non-negative integer', { ...meta, field: 'offset' });
        }
        parsed.offset = raw.offset;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'limit')) {
        if (!isPosSafeInt(raw.limit)) {
          return parseFail('INVALID_FIELD', 'Field "limit" must be a positive integer', { ...meta, field: 'limit' });
        }
        parsed.limit = raw.limit;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'wasm.carve': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'path', 'outDir']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.path)) {
        return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
      }
      const parsed = { ...base, path: raw.path };
      if (Object.prototype.hasOwnProperty.call(raw, 'outDir')) {
        if (!isNonEmptyString(raw.outDir)) {
          return parseFail('INVALID_FIELD', 'Field "outDir" must be a non-empty string', { ...meta, field: 'outDir' });
        }
        parsed.outDir = raw.outDir;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'wasm.strings': {
      const hasPath = Object.prototype.hasOwnProperty.call(raw, 'path');
      const hasBase64 = Object.prototype.hasOwnProperty.call(raw, 'base64');
      if (hasPath && hasBase64) {
        return parseFail('CONFLICTING_FIELDS', 'Op "wasm.strings" accepts either "path" or "base64", not both', meta);
      }
      if (!hasPath && !hasBase64) {
        return parseFail('MISSING_FIELD', 'Op "wasm.strings" requires either "path" or "base64"', meta);
      }
      const allowed = new Set([
        'id',
        'op',
        hasPath ? 'path' : 'base64',
        'minLength',
        'contains',
        'prefix',
        'offset',
        'limit',
      ]);
      const extraErr = rejectExtraKeys(raw, allowed, meta);
      if (extraErr) return extraErr;

      const parsed = { ...base };
      if (hasPath) {
        if (!isNonEmptyString(raw.path)) {
          return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
        }
        parsed.mode = 'path';
        parsed.path = raw.path;
      } else {
        if (!isNonEmptyString(raw.base64) || !isValidBase64(raw.base64)) {
          return parseFail('INVALID_FIELD', 'Field "base64" must be a non-empty valid base64 string', { ...meta, field: 'base64' });
        }
        parsed.mode = 'base64';
        parsed.base64 = raw.base64;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'minLength')) {
        if (!isPosSafeInt(raw.minLength)) {
          return parseFail('INVALID_FIELD', 'Field "minLength" must be a positive integer', { ...meta, field: 'minLength' });
        }
        parsed.minLength = raw.minLength;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'contains')) {
        if (!isNonEmptyString(raw.contains)) {
          return parseFail('INVALID_FIELD', 'Field "contains" must be a non-empty string', { ...meta, field: 'contains' });
        }
        parsed.contains = raw.contains;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'prefix')) {
        if (!isNonEmptyString(raw.prefix)) {
          return parseFail('INVALID_FIELD', 'Field "prefix" must be a non-empty string', { ...meta, field: 'prefix' });
        }
        parsed.prefix = raw.prefix;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'offset')) {
        if (!isNonNegSafeInt(raw.offset)) {
          return parseFail('INVALID_FIELD', 'Field "offset" must be a non-negative integer', { ...meta, field: 'offset' });
        }
        parsed.offset = raw.offset;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'limit')) {
        if (!isPosSafeInt(raw.limit)) {
          return parseFail('INVALID_FIELD', 'Field "limit" must be a positive integer', { ...meta, field: 'limit' });
        }
        parsed.limit = raw.limit;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'wasm.calls': {
      const hasPath = Object.prototype.hasOwnProperty.call(raw, 'path');
      const hasBase64 = Object.prototype.hasOwnProperty.call(raw, 'base64');
      if (hasPath && hasBase64) {
        return parseFail('CONFLICTING_FIELDS', 'Op "wasm.calls" accepts either "path" or "base64", not both', meta);
      }
      if (!hasPath && !hasBase64) {
        return parseFail('MISSING_FIELD', 'Op "wasm.calls" requires either "path" or "base64"', meta);
      }
      const allowed = new Set(['id', 'op', hasPath ? 'path' : 'base64', 'funcIndices', 'includeNames']);
      const extraErr = rejectExtraKeys(raw, allowed, meta);
      if (extraErr) return extraErr;

      const parsed = { ...base };
      if (hasPath) {
        if (!isNonEmptyString(raw.path)) {
          return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
        }
        parsed.mode = 'path';
        parsed.path = raw.path;
      } else {
        if (!isNonEmptyString(raw.base64) || !isValidBase64(raw.base64)) {
          return parseFail('INVALID_FIELD', 'Field "base64" must be a non-empty valid base64 string', { ...meta, field: 'base64' });
        }
        parsed.mode = 'base64';
        parsed.base64 = raw.base64;
      }
      if (!Array.isArray(raw.funcIndices) || raw.funcIndices.length === 0) {
        return parseFail('INVALID_FIELD', 'Field "funcIndices" must be a non-empty array of non-negative integers', {
          ...meta,
          field: 'funcIndices',
        });
      }
      for (let i = 0; i < raw.funcIndices.length; i += 1) {
        if (!isNonNegSafeInt(raw.funcIndices[i])) {
          return parseFail('INVALID_FIELD', `funcIndices[${i}] must be a non-negative integer`, {
            ...meta,
            field: 'funcIndices',
          });
        }
      }
      parsed.funcIndices = Object.freeze([...raw.funcIndices]);

      let includeNames = true;
      if (Object.prototype.hasOwnProperty.call(raw, 'includeNames')) {
        if (typeof raw.includeNames !== 'boolean') {
          return parseFail('INVALID_FIELD', 'Field "includeNames" must be a boolean', { ...meta, field: 'includeNames' });
        }
        includeNames = raw.includeNames;
      }
      parsed.includeNames = includeNames;
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'wasm.diff': {
      const hasPathA = Object.prototype.hasOwnProperty.call(raw, 'pathA');
      const hasBase64A = Object.prototype.hasOwnProperty.call(raw, 'base64A');
      const hasPathB = Object.prototype.hasOwnProperty.call(raw, 'pathB');
      const hasBase64B = Object.prototype.hasOwnProperty.call(raw, 'base64B');

      if (hasPathA && hasBase64A) {
        return parseFail('CONFLICTING_FIELDS', 'Op "wasm.diff" accepts either "pathA" or "base64A", not both', meta);
      }
      if (!hasPathA && !hasBase64A) {
        return parseFail('MISSING_FIELD', 'Op "wasm.diff" requires either "pathA" or "base64A"', meta);
      }
      if (hasPathB && hasBase64B) {
        return parseFail('CONFLICTING_FIELDS', 'Op "wasm.diff" accepts either "pathB" or "base64B", not both', meta);
      }
      if (!hasPathB && !hasBase64B) {
        return parseFail('MISSING_FIELD', 'Op "wasm.diff" requires either "pathB" or "base64B"', meta);
      }

      const allowed = new Set([
        'id',
        'op',
        hasPathA ? 'pathA' : 'base64A',
        hasPathB ? 'pathB' : 'base64B',
        'limit',
      ]);
      const extraErr = rejectExtraKeys(raw, allowed, meta);
      if (extraErr) return extraErr;

      const parsed = { ...base };
      if (hasPathA) {
        if (!isNonEmptyString(raw.pathA)) {
          return parseFail('INVALID_FIELD', 'Field "pathA" must be a non-empty string', { ...meta, field: 'pathA' });
        }
        parsed.modeA = 'path';
        parsed.pathA = raw.pathA;
      } else {
        if (!isNonEmptyString(raw.base64A) || !isValidBase64(raw.base64A)) {
          return parseFail('INVALID_FIELD', 'Field "base64A" must be a non-empty valid base64 string', { ...meta, field: 'base64A' });
        }
        parsed.modeA = 'base64';
        parsed.base64A = raw.base64A;
      }
      if (hasPathB) {
        if (!isNonEmptyString(raw.pathB)) {
          return parseFail('INVALID_FIELD', 'Field "pathB" must be a non-empty string', { ...meta, field: 'pathB' });
        }
        parsed.modeB = 'path';
        parsed.pathB = raw.pathB;
      } else {
        if (!isNonEmptyString(raw.base64B) || !isValidBase64(raw.base64B)) {
          return parseFail('INVALID_FIELD', 'Field "base64B" must be a non-empty valid base64 string', { ...meta, field: 'base64B' });
        }
        parsed.modeB = 'base64';
        parsed.base64B = raw.base64B;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'limit')) {
        if (!isPosSafeInt(raw.limit)) {
          return parseFail('INVALID_FIELD', 'Field "limit" must be a positive integer', { ...meta, field: 'limit' });
        }
        parsed.limit = raw.limit;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'wasm.disasm': {
      const hasPath = Object.prototype.hasOwnProperty.call(raw, 'path');
      const hasBase64 = Object.prototype.hasOwnProperty.call(raw, 'base64');
      if (hasPath && hasBase64) {
        return parseFail('CONFLICTING_FIELDS', 'Op "wasm.disasm" accepts either "path" or "base64", not both', meta);
      }
      if (!hasPath && !hasBase64) {
        return parseFail('MISSING_FIELD', 'Op "wasm.disasm" requires either "path" or "base64"', meta);
      }
      const allowed = new Set(['id', 'op', hasPath ? 'path' : 'base64', 'funcIndex', 'includeNames', 'maxInstructions']);
      const extraErr = rejectExtraKeys(raw, allowed, meta);
      if (extraErr) return extraErr;

      const parsed = { ...base };
      if (hasPath) {
        if (!isNonEmptyString(raw.path)) {
          return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
        }
        parsed.mode = 'path';
        parsed.path = raw.path;
      } else {
        if (!isNonEmptyString(raw.base64) || !isValidBase64(raw.base64)) {
          return parseFail('INVALID_FIELD', 'Field "base64" must be a non-empty valid base64 string', { ...meta, field: 'base64' });
        }
        parsed.mode = 'base64';
        parsed.base64 = raw.base64;
      }
      if (!isNonNegSafeInt(raw.funcIndex)) {
        return parseFail('INVALID_FIELD', 'Field "funcIndex" is required and must be a non-negative integer', {
          ...meta,
          field: 'funcIndex',
        });
      }
      parsed.funcIndex = raw.funcIndex;
      let includeNames = true;
      if (Object.prototype.hasOwnProperty.call(raw, 'includeNames')) {
        if (typeof raw.includeNames !== 'boolean') {
          return parseFail('INVALID_FIELD', 'Field "includeNames" must be a boolean', { ...meta, field: 'includeNames' });
        }
        includeNames = raw.includeNames;
      }
      parsed.includeNames = includeNames;
      if (Object.prototype.hasOwnProperty.call(raw, 'maxInstructions')) {
        if (!isPosSafeInt(raw.maxInstructions)) {
          return parseFail('INVALID_FIELD', 'Field "maxInstructions" must be a positive integer', {
            ...meta,
            field: 'maxInstructions',
          });
        }
        parsed.maxInstructions = raw.maxInstructions;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'asar.tree': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'path', 'hash']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.path)) {
        return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
      }
      let hash = false;
      if (Object.prototype.hasOwnProperty.call(raw, 'hash')) {
        if (typeof raw.hash !== 'boolean') {
          return parseFail('INVALID_FIELD', 'Field "hash" must be a boolean', { ...meta, field: 'hash' });
        }
        hash = raw.hash;
      }
      return { ok: true, value: Object.freeze({ ...base, path: raw.path, hash }) };
    }

    case 'asar.read': {
      const extraErr = rejectExtraKeys(
        raw,
        new Set(['id', 'op', 'path', 'entry', 'encoding', 'offset', 'length']),
        meta,
      );
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.path)) {
        return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
      }
      if (!isNonEmptyString(raw.entry)) {
        return parseFail('INVALID_FIELD', 'Field "entry" must be a non-empty string', { ...meta, field: 'entry' });
      }
      let encoding = 'utf8';
      if (Object.prototype.hasOwnProperty.call(raw, 'encoding')) {
        if (typeof raw.encoding !== 'string' || !VALID_ENCODINGS.has(raw.encoding)) {
          return parseFail('INVALID_FIELD', 'Field "encoding" must be one of: utf8, base64, hex', { ...meta, field: 'encoding' });
        }
        encoding = raw.encoding;
      }
      const parsed = { ...base, path: raw.path, entry: raw.entry, encoding };
      if (Object.prototype.hasOwnProperty.call(raw, 'offset')) {
        if (!isNonNegSafeInt(raw.offset)) {
          return parseFail('INVALID_FIELD', 'Field "offset" must be a non-negative integer', { ...meta, field: 'offset' });
        }
        parsed.offset = raw.offset;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'length')) {
        if (!isNonNegSafeInt(raw.length)) {
          return parseFail('INVALID_FIELD', 'Field "length" must be a non-negative integer', { ...meta, field: 'length' });
        }
        parsed.length = raw.length;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'asar.diff': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'pathA', 'pathB']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.pathA)) {
        return parseFail('INVALID_FIELD', 'Field "pathA" must be a non-empty string', { ...meta, field: 'pathA' });
      }
      if (!isNonEmptyString(raw.pathB)) {
        return parseFail('INVALID_FIELD', 'Field "pathB" must be a non-empty string', { ...meta, field: 'pathB' });
      }
      return { ok: true, value: Object.freeze({ ...base, pathA: raw.pathA, pathB: raw.pathB }) };
    }

    case 'js.chunks': {
      const hasPath = Object.prototype.hasOwnProperty.call(raw, 'path');
      const hasText = Object.prototype.hasOwnProperty.call(raw, 'text');
      if (hasPath && hasText) {
        return parseFail('CONFLICTING_FIELDS', 'Op "js.chunks" accepts either "path" or "text", not both', meta);
      }
      if (!hasPath && !hasText) {
        return parseFail('MISSING_FIELD', 'Op "js.chunks" requires either "path" or "text"', meta);
      }
      if (hasPath) {
        const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'path']), meta);
        if (extraErr) return extraErr;
        if (!isNonEmptyString(raw.path)) {
          return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
        }
        return { ok: true, value: Object.freeze({ ...base, mode: 'path', path: raw.path }) };
      }
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'text']), meta);
      if (extraErr) return extraErr;
      if (typeof raw.text !== 'string') {
        return parseFail('INVALID_FIELD', 'Field "text" must be a string', { ...meta, field: 'text' });
      }
      return { ok: true, value: Object.freeze({ ...base, mode: 'text', text: raw.text }) };
    }

    case 'js.module': {
      const hasPath = Object.prototype.hasOwnProperty.call(raw, 'path');
      const hasText = Object.prototype.hasOwnProperty.call(raw, 'text');
      if (hasPath && hasText) {
        return parseFail('CONFLICTING_FIELDS', 'Op "js.module" accepts either "path" or "text", not both', meta);
      }
      if (!hasPath && !hasText) {
        return parseFail('MISSING_FIELD', 'Op "js.module" requires either "path" or "text"', meta);
      }
      const hasModuleId = Object.prototype.hasOwnProperty.call(raw, 'moduleId');
      const hasStart = Object.prototype.hasOwnProperty.call(raw, 'start');
      const hasEnd = Object.prototype.hasOwnProperty.call(raw, 'end');
      const anySpan = hasStart || hasEnd;
      if (hasModuleId && anySpan) {
        return parseFail('CONFLICTING_FIELDS', 'Op "js.module" accepts either "moduleId" or ("start","end"), not both', meta);
      }
      if (!hasModuleId && !anySpan) {
        return parseFail('MISSING_FIELD', 'Op "js.module" requires either "moduleId" or ("start","end")', meta);
      }

      const allowed = new Set(['id', 'op', hasPath ? 'path' : 'text', ...(hasModuleId ? ['moduleId'] : ['start', 'end'])]);
      const extraErr = rejectExtraKeys(raw, allowed, meta);
      if (extraErr) return extraErr;

      const parsed = { ...base };
      if (hasPath) {
        if (!isNonEmptyString(raw.path)) {
          return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
        }
        parsed.mode = 'path';
        parsed.path = raw.path;
      } else {
        if (typeof raw.text !== 'string') {
          return parseFail('INVALID_FIELD', 'Field "text" must be a string', { ...meta, field: 'text' });
        }
        parsed.mode = 'text';
        parsed.text = raw.text;
      }

      if (hasModuleId) {
        const validModId =
          isNonEmptyString(raw.moduleId) ||
          (typeof raw.moduleId === 'number' && Number.isSafeInteger(raw.moduleId));
        if (!validModId) {
          return parseFail('INVALID_FIELD', 'Field "moduleId" must be a non-empty string or safe integer', {
            ...meta,
            field: 'moduleId',
          });
        }
        parsed.selector = 'id';
        parsed.moduleId = raw.moduleId;
      } else {
        if (!isNonNegSafeInt(raw.start)) {
          return parseFail('INVALID_FIELD', 'Field "start" must be a non-negative integer', { ...meta, field: 'start' });
        }
        if (!isNonNegSafeInt(raw.end) || raw.end < raw.start) {
          return parseFail('INVALID_FIELD', 'Field "end" must be a non-negative integer >= start', { ...meta, field: 'end' });
        }
        parsed.selector = 'span';
        parsed.start = raw.start;
        parsed.end = raw.end;
      }

      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'js.calls': {
      const hasPath = Object.prototype.hasOwnProperty.call(raw, 'path');
      const hasText = Object.prototype.hasOwnProperty.call(raw, 'text');
      if (hasPath && hasText) {
        return parseFail('CONFLICTING_FIELDS', 'Op "js.calls" accepts either "path" or "text", not both', meta);
      }
      if (!hasPath && !hasText) {
        return parseFail('MISSING_FIELD', 'Op "js.calls" requires either "path" or "text"', meta);
      }
      const allowed = new Set(['id', 'op', hasPath ? 'path' : 'text', 'callee', 'offset', 'limit']);
      const extraErr = rejectExtraKeys(raw, allowed, meta);
      if (extraErr) return extraErr;

      if (!isNonEmptyString(raw.callee)) {
        return parseFail('INVALID_FIELD', 'Field "callee" must be a non-empty string', { ...meta, field: 'callee' });
      }
      const parsed = { ...base, callee: raw.callee };
      if (hasPath) {
        if (!isNonEmptyString(raw.path)) {
          return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
        }
        parsed.mode = 'path';
        parsed.path = raw.path;
      } else {
        if (typeof raw.text !== 'string') {
          return parseFail('INVALID_FIELD', 'Field "text" must be a string', { ...meta, field: 'text' });
        }
        parsed.mode = 'text';
        parsed.text = raw.text;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'offset')) {
        if (!isNonNegSafeInt(raw.offset)) {
          return parseFail('INVALID_FIELD', 'Field "offset" must be a non-negative integer', { ...meta, field: 'offset' });
        }
        parsed.offset = raw.offset;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'limit')) {
        if (!isPosSafeInt(raw.limit)) {
          return parseFail('INVALID_FIELD', 'Field "limit" must be a positive integer', { ...meta, field: 'limit' });
        }
        parsed.limit = raw.limit;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'kiwi.schema': {
      const hasPath = Object.prototype.hasOwnProperty.call(raw, 'path');
      const hasBase64 = Object.prototype.hasOwnProperty.call(raw, 'base64');
      if (hasPath && hasBase64) {
        return parseFail('CONFLICTING_FIELDS', 'Op "kiwi.schema" accepts either "path" or "base64", not both', meta);
      }
      if (!hasPath && !hasBase64) {
        return parseFail('MISSING_FIELD', 'Op "kiwi.schema" requires either "path" or "base64"', meta);
      }
      if (hasPath) {
        const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'path']), meta);
        if (extraErr) return extraErr;
        if (!isNonEmptyString(raw.path)) {
          return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
        }
        return { ok: true, value: Object.freeze({ ...base, mode: 'path', path: raw.path }) };
      }
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'base64']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.base64) || !isValidBase64(raw.base64)) {
        return parseFail('INVALID_FIELD', 'Field "base64" must be a non-empty valid base64 string', { ...meta, field: 'base64' });
      }
      return { ok: true, value: Object.freeze({ ...base, mode: 'base64', base64: raw.base64 }) };
    }

    case 'kiwi.decode': {
      const hasSchemaPath = Object.prototype.hasOwnProperty.call(raw, 'schemaPath');
      const hasSchemaBase64 = Object.prototype.hasOwnProperty.call(raw, 'schemaBase64');
      const hasDataPath = Object.prototype.hasOwnProperty.call(raw, 'dataPath');
      const hasDataBase64 = Object.prototype.hasOwnProperty.call(raw, 'dataBase64');

      if (hasSchemaPath && hasSchemaBase64) {
        return parseFail('CONFLICTING_FIELDS', 'Op "kiwi.decode" accepts either "schemaPath" or "schemaBase64", not both', meta);
      }
      if (!hasSchemaPath && !hasSchemaBase64) {
        return parseFail('MISSING_FIELD', 'Op "kiwi.decode" requires either "schemaPath" or "schemaBase64"', meta);
      }
      if (hasDataPath && hasDataBase64) {
        return parseFail('CONFLICTING_FIELDS', 'Op "kiwi.decode" accepts either "dataPath" or "dataBase64", not both', meta);
      }
      if (!hasDataPath && !hasDataBase64) {
        return parseFail('MISSING_FIELD', 'Op "kiwi.decode" requires either "dataPath" or "dataBase64"', meta);
      }

      const allowed = new Set([
        'id',
        'op',
        hasSchemaPath ? 'schemaPath' : 'schemaBase64',
        hasDataPath ? 'dataPath' : 'dataBase64',
        'rootType',
      ]);
      const extraErr = rejectExtraKeys(raw, allowed, meta);
      if (extraErr) return extraErr;

      const parsed = { ...base };
      if (hasSchemaPath) {
        if (!isNonEmptyString(raw.schemaPath)) {
          return parseFail('INVALID_FIELD', 'Field "schemaPath" must be a non-empty string', { ...meta, field: 'schemaPath' });
        }
        parsed.schemaMode = 'path';
        parsed.schemaPath = raw.schemaPath;
      } else {
        if (!isNonEmptyString(raw.schemaBase64) || !isValidBase64(raw.schemaBase64)) {
          return parseFail('INVALID_FIELD', 'Field "schemaBase64" must be a non-empty valid base64 string', { ...meta, field: 'schemaBase64' });
        }
        parsed.schemaMode = 'base64';
        parsed.schemaBase64 = raw.schemaBase64;
      }
      if (hasDataPath) {
        if (!isNonEmptyString(raw.dataPath)) {
          return parseFail('INVALID_FIELD', 'Field "dataPath" must be a non-empty string', { ...meta, field: 'dataPath' });
        }
        parsed.dataMode = 'path';
        parsed.dataPath = raw.dataPath;
      } else {
        if (!isNonEmptyString(raw.dataBase64) || !isValidBase64(raw.dataBase64)) {
          return parseFail('INVALID_FIELD', 'Field "dataBase64" must be a non-empty valid base64 string', { ...meta, field: 'dataBase64' });
        }
        parsed.dataMode = 'base64';
        parsed.dataBase64 = raw.dataBase64;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'rootType')) {
        if (!isNonEmptyString(raw.rootType)) {
          return parseFail('INVALID_FIELD', 'Field "rootType" must be a non-empty string', { ...meta, field: 'rootType' });
        }
        parsed.rootType = raw.rootType;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'fig.parse': {
      const hasPath = Object.prototype.hasOwnProperty.call(raw, 'path');
      const hasBase64 = Object.prototype.hasOwnProperty.call(raw, 'base64');
      if (hasPath && hasBase64) {
        return parseFail('CONFLICTING_FIELDS', 'Op "fig.parse" accepts either "path" or "base64", not both', meta);
      }
      if (!hasPath && !hasBase64) {
        return parseFail('MISSING_FIELD', 'Op "fig.parse" requires either "path" or "base64"', meta);
      }
      if (hasPath) {
        const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'path']), meta);
        if (extraErr) return extraErr;
        if (!isNonEmptyString(raw.path)) {
          return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
        }
        return { ok: true, value: Object.freeze({ ...base, mode: 'path', path: raw.path }) };
      }
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'base64']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.base64) || !isValidBase64(raw.base64)) {
        return parseFail('INVALID_FIELD', 'Field "base64" must be a non-empty valid base64 string', { ...meta, field: 'base64' });
      }
      return { ok: true, value: Object.freeze({ ...base, mode: 'base64', base64: raw.base64 }) };
    }

    case 'fig.decode': {
      const hasPath = Object.prototype.hasOwnProperty.call(raw, 'path');
      const hasBase64 = Object.prototype.hasOwnProperty.call(raw, 'base64');
      if (hasPath && hasBase64) {
        return parseFail('CONFLICTING_FIELDS', 'Op "fig.decode" accepts either "path" or "base64", not both', meta);
      }
      if (!hasPath && !hasBase64) {
        return parseFail('MISSING_FIELD', 'Op "fig.decode" requires either "path" or "base64"', meta);
      }
      const allowed = new Set(['id', 'op', hasPath ? 'path' : 'base64', 'rootType', 'includeData']);
      const extraErr = rejectExtraKeys(raw, allowed, meta);
      if (extraErr) return extraErr;

      const parsed = { ...base };
      if (hasPath) {
        if (!isNonEmptyString(raw.path)) {
          return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
        }
        parsed.mode = 'path';
        parsed.path = raw.path;
      } else {
        if (!isNonEmptyString(raw.base64) || !isValidBase64(raw.base64)) {
          return parseFail('INVALID_FIELD', 'Field "base64" must be a non-empty valid base64 string', { ...meta, field: 'base64' });
        }
        parsed.mode = 'base64';
        parsed.base64 = raw.base64;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'rootType')) {
        if (!isNonEmptyString(raw.rootType)) {
          return parseFail('INVALID_FIELD', 'Field "rootType" must be a non-empty string', { ...meta, field: 'rootType' });
        }
        parsed.rootType = raw.rootType;
      }
      let includeData = true;
      if (Object.prototype.hasOwnProperty.call(raw, 'includeData')) {
        if (typeof raw.includeData !== 'boolean') {
          return parseFail('INVALID_FIELD', 'Field "includeData" must be a boolean', { ...meta, field: 'includeData' });
        }
        includeData = raw.includeData;
      }
      parsed.includeData = includeData;
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'png.diff': {
      const hasPathA = Object.prototype.hasOwnProperty.call(raw, 'pathA');
      const hasBase64A = Object.prototype.hasOwnProperty.call(raw, 'base64A');
      const hasPathB = Object.prototype.hasOwnProperty.call(raw, 'pathB');
      const hasBase64B = Object.prototype.hasOwnProperty.call(raw, 'base64B');

      if (hasPathA && hasBase64A) {
        return parseFail('CONFLICTING_FIELDS', 'Op "png.diff" accepts either "pathA" or "base64A", not both', meta);
      }
      if (!hasPathA && !hasBase64A) {
        return parseFail('MISSING_FIELD', 'Op "png.diff" requires either "pathA" or "base64A"', meta);
      }
      if (hasPathB && hasBase64B) {
        return parseFail('CONFLICTING_FIELDS', 'Op "png.diff" accepts either "pathB" or "base64B", not both', meta);
      }
      if (!hasPathB && !hasBase64B) {
        return parseFail('MISSING_FIELD', 'Op "png.diff" requires either "pathB" or "base64B"', meta);
      }

      const allowed = new Set([
        'id',
        'op',
        hasPathA ? 'pathA' : 'base64A',
        hasPathB ? 'pathB' : 'base64B',
        'maxChannelDelta',
      ]);
      const extraErr = rejectExtraKeys(raw, allowed, meta);
      if (extraErr) return extraErr;

      const parsed = { ...base };
      if (hasPathA) {
        if (!isNonEmptyString(raw.pathA)) {
          return parseFail('INVALID_FIELD', 'Field "pathA" must be a non-empty string', { ...meta, field: 'pathA' });
        }
        parsed.modeA = 'path';
        parsed.pathA = raw.pathA;
      } else {
        if (!isNonEmptyString(raw.base64A) || !isValidBase64(raw.base64A)) {
          return parseFail('INVALID_FIELD', 'Field "base64A" must be a non-empty valid base64 string', { ...meta, field: 'base64A' });
        }
        parsed.modeA = 'base64';
        parsed.base64A = raw.base64A;
      }
      if (hasPathB) {
        if (!isNonEmptyString(raw.pathB)) {
          return parseFail('INVALID_FIELD', 'Field "pathB" must be a non-empty string', { ...meta, field: 'pathB' });
        }
        parsed.modeB = 'path';
        parsed.pathB = raw.pathB;
      } else {
        if (!isNonEmptyString(raw.base64B) || !isValidBase64(raw.base64B)) {
          return parseFail('INVALID_FIELD', 'Field "base64B" must be a non-empty valid base64 string', { ...meta, field: 'base64B' });
        }
        parsed.modeB = 'base64';
        parsed.base64B = raw.base64B;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'maxChannelDelta')) {
        if (!isNonNegSafeInt(raw.maxChannelDelta) || raw.maxChannelDelta > 255) {
          return parseFail('INVALID_FIELD', 'Field "maxChannelDelta" must be an integer 0..255', {
            ...meta,
            field: 'maxChannelDelta',
          });
        }
        parsed.maxChannelDelta = raw.maxChannelDelta;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'hash': {
      const hasPath = Object.prototype.hasOwnProperty.call(raw, 'path');
      const hasValue = Object.prototype.hasOwnProperty.call(raw, 'value');
      const hasCanonicalFlag = Object.prototype.hasOwnProperty.call(raw, 'canonicalJson');
      if (hasPath && hasValue) {
        return parseFail('CONFLICTING_FIELDS', 'Op "hash" accepts either "path" or "value", not both', meta);
      }
      if (!hasPath && !hasValue) {
        return parseFail('MISSING_FIELD', 'Op "hash" requires either "path" or "value"', meta);
      }
      if (hasPath) {
        const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'path', 'canonicalJson']), meta);
        if (extraErr) return extraErr;
        if (!isNonEmptyString(raw.path)) {
          return parseFail('INVALID_FIELD', 'Field "path" must be a non-empty string', { ...meta, field: 'path' });
        }
        let canonicalJson = false;
        if (hasCanonicalFlag) {
          if (typeof raw.canonicalJson !== 'boolean') {
            return parseFail('INVALID_FIELD', 'Field "canonicalJson" must be a boolean', { ...meta, field: 'canonicalJson' });
          }
          canonicalJson = raw.canonicalJson;
        }
        return {
          ok: true,
          value: Object.freeze({ ...base, mode: 'path', path: raw.path, canonicalJson }),
        };
      }
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'value']), meta);
      if (extraErr) return extraErr;
      if (!isValidJsonValue(raw.value)) {
        return parseFail('INVALID_FIELD', 'Field "value" must be a valid JSON value', { ...meta, field: 'value' });
      }
      return { ok: true, value: Object.freeze({ ...base, mode: 'value', value: raw.value }) };
    }

    case 'diff': {
      const hasA = Object.prototype.hasOwnProperty.call(raw, 'a');
      const hasB = Object.prototype.hasOwnProperty.call(raw, 'b');
      const hasPathA = Object.prototype.hasOwnProperty.call(raw, 'pathA');
      const hasPathB = Object.prototype.hasOwnProperty.call(raw, 'pathB');

      const anyValueSide = hasA || hasB;
      const anyPathSide = hasPathA || hasPathB;
      if (anyValueSide && anyPathSide) {
        return parseFail('CONFLICTING_FIELDS', 'Op "diff" accepts either ("a","b") or ("pathA","pathB"), not both', meta);
      }
      if (!anyValueSide && !anyPathSide) {
        return parseFail('MISSING_FIELD', 'Op "diff" requires either ("a","b") or ("pathA","pathB")', meta);
      }

      const commonExtras = {};
      if (Object.prototype.hasOwnProperty.call(raw, 'maxPaths')) {
        if (!isPosSafeInt(raw.maxPaths)) {
          return parseFail('INVALID_FIELD', 'Field "maxPaths" must be a positive integer', { ...meta, field: 'maxPaths' });
        }
        commonExtras.maxPaths = raw.maxPaths;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'opaquePaths')) {
        if (!Array.isArray(raw.opaquePaths)) {
          return parseFail('INVALID_FIELD', 'Field "opaquePaths" must be an array of RFC 6901 JSON Pointers', { ...meta, field: 'opaquePaths' });
        }
        for (let i = 0; i < raw.opaquePaths.length; i += 1) {
          if (!isValidJsonPointer(raw.opaquePaths[i])) {
            return parseFail(
              'INVALID_FIELD',
              `Invalid RFC 6901 JSON Pointer at opaquePaths[${i}]`,
              { ...meta, field: 'opaquePaths' },
            );
          }
        }
        commonExtras.opaquePaths = Object.freeze([...raw.opaquePaths]);
      }

      if (anyPathSide) {
        const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'pathA', 'pathB', 'maxPaths', 'opaquePaths']), meta);
        if (extraErr) return extraErr;
        if (!isNonEmptyString(raw.pathA)) {
          return parseFail('INVALID_FIELD', 'Field "pathA" must be a non-empty string', { ...meta, field: 'pathA' });
        }
        if (!isNonEmptyString(raw.pathB)) {
          return parseFail('INVALID_FIELD', 'Field "pathB" must be a non-empty string', { ...meta, field: 'pathB' });
        }
        return {
          ok: true,
          value: Object.freeze({ ...base, mode: 'files', pathA: raw.pathA, pathB: raw.pathB, ...commonExtras }),
        };
      }

      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'a', 'b', 'maxPaths', 'opaquePaths']), meta);
      if (extraErr) return extraErr;
      if (!hasA || !isValidJsonValue(raw.a)) {
        return parseFail('INVALID_FIELD', 'Field "a" must be a valid JSON value', { ...meta, field: 'a' });
      }
      if (!hasB || !isValidJsonValue(raw.b)) {
        return parseFail('INVALID_FIELD', 'Field "b" must be a valid JSON value', { ...meta, field: 'b' });
      }
      return {
        ok: true,
        value: Object.freeze({ ...base, mode: 'values', a: raw.a, b: raw.b, ...commonExtras }),
      };
    }

    case 'cdp.send': {
      const extraErr = rejectExtraKeys(
        raw,
        new Set(['id', 'op', 'method', 'params', 'sessionId', 'timeoutMs', 'outFile', 'base64Field']),
        meta,
      );
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.method)) {
        return parseFail('INVALID_FIELD', 'Field "method" must be a non-empty string', { ...meta, field: 'method' });
      }
      let params = {};
      if (Object.prototype.hasOwnProperty.call(raw, 'params')) {
        if (!isPlainObject(raw.params) || !isValidJsonValue(raw.params)) {
          return parseFail('INVALID_FIELD', 'Field "params" must be a plain JSON object', { ...meta, field: 'params' });
        }
        params = raw.params;
      }
      const parsed = { ...base, method: raw.method, params };
      if (Object.prototype.hasOwnProperty.call(raw, 'sessionId')) {
        if (!isNonEmptyString(raw.sessionId)) {
          return parseFail('INVALID_FIELD', 'Field "sessionId" must be a non-empty string', { ...meta, field: 'sessionId' });
        }
        parsed.sessionId = raw.sessionId;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'timeoutMs')) {
        if (!isPosSafeInt(raw.timeoutMs)) {
          return parseFail('INVALID_FIELD', 'Field "timeoutMs" must be a positive integer', { ...meta, field: 'timeoutMs' });
        }
        parsed.timeoutMs = raw.timeoutMs;
      }
      const hasOutFile = Object.prototype.hasOwnProperty.call(raw, 'outFile');
      const hasBase64Field = Object.prototype.hasOwnProperty.call(raw, 'base64Field');
      if (hasOutFile !== hasBase64Field) {
        return parseFail(
          'MISSING_PAIRED_FIELD',
          'Fields "outFile" and "base64Field" must be supplied together on "cdp.send"',
          { ...meta, field: hasOutFile ? 'base64Field' : 'outFile' },
        );
      }
      if (hasOutFile && hasBase64Field) {
        if (!isNonEmptyString(raw.outFile)) {
          return parseFail('INVALID_FIELD', 'Field "outFile" must be a non-empty string', { ...meta, field: 'outFile' });
        }
        if (!isNonEmptyString(raw.base64Field)) {
          return parseFail('INVALID_FIELD', 'Field "base64Field" must be a non-empty string', { ...meta, field: 'base64Field' });
        }
        parsed.outFile = raw.outFile;
        parsed.base64Field = raw.base64Field;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'cdp.waitEvent': {
      const extraErr = rejectExtraKeys(
        raw,
        new Set(['id', 'op', 'method', 'sessionId', 'timeoutMs', 'includeBuffered']),
        meta,
      );
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.method)) {
        return parseFail('INVALID_FIELD', 'Field "method" must be a non-empty string', { ...meta, field: 'method' });
      }
      if (!isPosSafeInt(raw.timeoutMs)) {
        return parseFail('INVALID_FIELD', 'Field "timeoutMs" is required and must be a positive integer', { ...meta, field: 'timeoutMs' });
      }
      let includeBuffered = true;
      if (Object.prototype.hasOwnProperty.call(raw, 'includeBuffered')) {
        if (typeof raw.includeBuffered !== 'boolean') {
          return parseFail('INVALID_FIELD', 'Field "includeBuffered" must be a boolean', { ...meta, field: 'includeBuffered' });
        }
        includeBuffered = raw.includeBuffered;
      }
      const parsed = { ...base, method: raw.method, timeoutMs: raw.timeoutMs, includeBuffered };
      if (Object.prototype.hasOwnProperty.call(raw, 'sessionId')) {
        if (!isNonEmptyString(raw.sessionId)) {
          return parseFail('INVALID_FIELD', 'Field "sessionId" must be a non-empty string', { ...meta, field: 'sessionId' });
        }
        parsed.sessionId = raw.sessionId;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'cdp.fetchEnable': {
      const extraErr = rejectExtraKeys(
        raw,
        new Set(['id', 'op', 'sessionId', 'rules', 'patterns', 'maxLog']),
        meta,
      );
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.sessionId)) {
        return parseFail('INVALID_FIELD', 'Field "sessionId" is required and must be a non-empty string', {
          ...meta,
          field: 'sessionId',
        });
      }
      if (!Array.isArray(raw.rules)) {
        return parseFail('INVALID_FIELD', 'Field "rules" must be an array of fetch rules', {
          ...meta,
          field: 'rules',
        });
      }
      const rules = [];
      for (let i = 0; i < raw.rules.length; i += 1) {
        const res = parseFetchRuleEntry(raw.rules[i], i, meta);
        if (!res.ok) return res;
        rules.push(res.value);
      }

      const parsed = { ...base, sessionId: raw.sessionId, rules: Object.freeze(rules) };

      if (Object.prototype.hasOwnProperty.call(raw, 'patterns')) {
        const patRes = parseFetchPatternsField(raw.patterns, meta);
        if (!patRes.ok) return patRes;
        parsed.patterns = patRes.value;
      }

      if (Object.prototype.hasOwnProperty.call(raw, 'maxLog')) {
        if (!isPosSafeInt(raw.maxLog)) {
          return parseFail('INVALID_FIELD', 'Field "maxLog" must be a positive integer', {
            ...meta,
            field: 'maxLog',
          });
        }
        parsed.maxLog = raw.maxLog;
      }

      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'cdp.fetchDisable': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'sessionId']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.sessionId)) {
        return parseFail('INVALID_FIELD', 'Field "sessionId" is required and must be a non-empty string', {
          ...meta,
          field: 'sessionId',
        });
      }
      return { ok: true, value: Object.freeze({ ...base, sessionId: raw.sessionId }) };
    }

    case 'cdp.fetchLog': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'sessionId']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.sessionId)) {
        return parseFail('INVALID_FIELD', 'Field "sessionId" is required and must be a non-empty string', {
          ...meta,
          field: 'sessionId',
        });
      }
      return { ok: true, value: Object.freeze({ ...base, sessionId: raw.sessionId }) };
    }

    case 'cdp.recordStart': {
      const extraErr = rejectExtraKeys(
        raw,
        new Set(['id', 'op', 'sessionId', 'outDir', 'maxEntries', 'maxBodyBytes', 'timeoutMs']),
        meta,
      );
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.sessionId)) {
        return parseFail('INVALID_FIELD', 'Field "sessionId" is required and must be a non-empty string', {
          ...meta,
          field: 'sessionId',
        });
      }
      if (!isNonEmptyString(raw.outDir)) {
        return parseFail('INVALID_FIELD', 'Field "outDir" is required and must be a non-empty string', {
          ...meta,
          field: 'outDir',
        });
      }
      const parsed = { ...base, sessionId: raw.sessionId, outDir: raw.outDir };
      if (Object.prototype.hasOwnProperty.call(raw, 'maxEntries')) {
        if (!isPosSafeInt(raw.maxEntries)) {
          return parseFail('INVALID_FIELD', 'Field "maxEntries" must be a positive integer', { ...meta, field: 'maxEntries' });
        }
        parsed.maxEntries = raw.maxEntries;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'maxBodyBytes')) {
        if (!isPosSafeInt(raw.maxBodyBytes)) {
          return parseFail('INVALID_FIELD', 'Field "maxBodyBytes" must be a positive integer', { ...meta, field: 'maxBodyBytes' });
        }
        parsed.maxBodyBytes = raw.maxBodyBytes;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'timeoutMs')) {
        if (!isPosSafeInt(raw.timeoutMs)) {
          return parseFail('INVALID_FIELD', 'Field "timeoutMs" must be a positive integer', { ...meta, field: 'timeoutMs' });
        }
        parsed.timeoutMs = raw.timeoutMs;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'cdp.recordStop': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'sessionId', 'timeoutMs']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.sessionId)) {
        return parseFail('INVALID_FIELD', 'Field "sessionId" is required and must be a non-empty string', {
          ...meta,
          field: 'sessionId',
        });
      }
      const parsed = { ...base, sessionId: raw.sessionId };
      if (Object.prototype.hasOwnProperty.call(raw, 'timeoutMs')) {
        if (!isPosSafeInt(raw.timeoutMs)) {
          return parseFail('INVALID_FIELD', 'Field "timeoutMs" must be a positive integer', { ...meta, field: 'timeoutMs' });
        }
        parsed.timeoutMs = raw.timeoutMs;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'cdp.fetchReplay': {
      const extraErr = rejectExtraKeys(
        raw,
        new Set(['id', 'op', 'sessionId', 'manifestPath', 'blobsDir', 'patterns', 'maxLog', 'timeoutMs']),
        meta,
      );
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.sessionId)) {
        return parseFail('INVALID_FIELD', 'Field "sessionId" is required and must be a non-empty string', {
          ...meta,
          field: 'sessionId',
        });
      }
      if (!isNonEmptyString(raw.manifestPath)) {
        return parseFail('INVALID_FIELD', 'Field "manifestPath" is required and must be a non-empty string', {
          ...meta,
          field: 'manifestPath',
        });
      }
      const parsed = { ...base, sessionId: raw.sessionId, manifestPath: raw.manifestPath };
      if (Object.prototype.hasOwnProperty.call(raw, 'blobsDir')) {
        if (!isNonEmptyString(raw.blobsDir)) {
          return parseFail('INVALID_FIELD', 'Field "blobsDir" must be a non-empty string', { ...meta, field: 'blobsDir' });
        }
        parsed.blobsDir = raw.blobsDir;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'patterns')) {
        const patRes = parseFetchPatternsField(raw.patterns, meta);
        if (!patRes.ok) return patRes;
        parsed.patterns = patRes.value;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'maxLog')) {
        if (!isPosSafeInt(raw.maxLog)) {
          return parseFail('INVALID_FIELD', 'Field "maxLog" must be a positive integer', { ...meta, field: 'maxLog' });
        }
        parsed.maxLog = raw.maxLog;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'timeoutMs')) {
        if (!isPosSafeInt(raw.timeoutMs)) {
          return parseFail('INVALID_FIELD', 'Field "timeoutMs" must be a positive integer', { ...meta, field: 'timeoutMs' });
        }
        parsed.timeoutMs = raw.timeoutMs;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'cdp.wsStart': {
      const extraErr = rejectExtraKeys(
        raw,
        new Set(['id', 'op', 'sessionId', 'outDir', 'maxFrames', 'includePayloadBase64', 'timeoutMs']),
        meta,
      );
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.sessionId)) {
        return parseFail('INVALID_FIELD', 'Field "sessionId" is required and must be a non-empty string', {
          ...meta,
          field: 'sessionId',
        });
      }
      const parsed = { ...base, sessionId: raw.sessionId };
      if (Object.prototype.hasOwnProperty.call(raw, 'outDir')) {
        if (!isNonEmptyString(raw.outDir)) {
          return parseFail('INVALID_FIELD', 'Field "outDir" must be a non-empty string', { ...meta, field: 'outDir' });
        }
        parsed.outDir = raw.outDir;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'maxFrames')) {
        if (!isPosSafeInt(raw.maxFrames)) {
          return parseFail('INVALID_FIELD', 'Field "maxFrames" must be a positive integer', { ...meta, field: 'maxFrames' });
        }
        parsed.maxFrames = raw.maxFrames;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'includePayloadBase64')) {
        if (typeof raw.includePayloadBase64 !== 'boolean') {
          return parseFail('INVALID_FIELD', 'Field "includePayloadBase64" must be a boolean', {
            ...meta,
            field: 'includePayloadBase64',
          });
        }
        parsed.includePayloadBase64 = raw.includePayloadBase64;
      }
      if (Object.prototype.hasOwnProperty.call(raw, 'timeoutMs')) {
        if (!isPosSafeInt(raw.timeoutMs)) {
          return parseFail('INVALID_FIELD', 'Field "timeoutMs" must be a positive integer', { ...meta, field: 'timeoutMs' });
        }
        parsed.timeoutMs = raw.timeoutMs;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'cdp.wsLog': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'sessionId']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.sessionId)) {
        return parseFail('INVALID_FIELD', 'Field "sessionId" is required and must be a non-empty string', {
          ...meta,
          field: 'sessionId',
        });
      }
      return { ok: true, value: Object.freeze({ ...base, sessionId: raw.sessionId }) };
    }

    case 'cdp.wsStop': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op', 'sessionId', 'timeoutMs']), meta);
      if (extraErr) return extraErr;
      if (!isNonEmptyString(raw.sessionId)) {
        return parseFail('INVALID_FIELD', 'Field "sessionId" is required and must be a non-empty string', {
          ...meta,
          field: 'sessionId',
        });
      }
      const parsed = { ...base, sessionId: raw.sessionId };
      if (Object.prototype.hasOwnProperty.call(raw, 'timeoutMs')) {
        if (!isPosSafeInt(raw.timeoutMs)) {
          return parseFail('INVALID_FIELD', 'Field "timeoutMs" must be a positive integer', { ...meta, field: 'timeoutMs' });
        }
        parsed.timeoutMs = raw.timeoutMs;
      }
      return { ok: true, value: Object.freeze(parsed) };
    }

    case 'instance.info': {
      const extraErr = rejectExtraKeys(raw, new Set(['id', 'op']), meta);
      if (extraErr) return extraErr;
      return { ok: true, value: Object.freeze({ ...base }) };
    }

    default:
      return parseFail('UNKNOWN_OP', `Unsupported op: ${String(op)}`, meta);
  }
}


export function parseRequestLine(line) {
  if (typeof line !== 'string') {
    return parseFail('INVALID_LINE', 'Input line must be a string');
  }
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return parseFail('EMPTY_LINE', 'Empty JSONL line');
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return parseFail('INVALID_JSON', `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseRequestObject(parsed);
}


export function makeResultResponse(req, result) {
  const out = { ok: true, op: req.op, result };
  if (req.id !== undefined) out.id = req.id;
  return out;
}


export function makeEventResponse(req, event) {
  const out = { ok: true, op: req.op, event };
  if (req.id !== undefined) out.id = req.id;
  return out;
}


export function makeErrorResponse({ id, op, kind, error }) {
  const out = { ok: false, kind, error };
  if (op !== undefined) out.op = op;
  if (id !== undefined) out.id = id;
  return out;
}
