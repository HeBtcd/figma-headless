import { isPlainObject } from '../core/canonical.mjs';
import { LIVE_OPS, STATIC_OPS, parseRequestObject } from '../core/protocol.mjs';
import {
  CDP_CONTROL_OPS,
  DOC_MUTATE_OPS,
  DOC_SESSION_OPS,
  LIVE_READ_OPS,
  STATIC_ALL_OPS,
  sliceCliOpSchema,
} from './spec.mjs';

const STATIC_OP_SET = new Set(STATIC_OPS);
const STATIC_ALL_SET = new Set(STATIC_ALL_OPS);
const LIVE_READ_SET = new Set(LIVE_READ_OPS);
const DOC_SESSION_SET = new Set(DOC_SESSION_OPS);
const DOC_MUTATE_SET = new Set(DOC_MUTATE_OPS);
const CDP_CONTROL_SET = new Set(CDP_CONTROL_OPS);
const DOC_KIND_SET = new Set(['design', 'file', 'board']);
const ENGINE_SET = new Set(['figma-desktop', 'chromium']);

const FIGMA_URL_RE = /figma\.com\/(design|file|board)\/([a-zA-Z0-9]{6,})(?:[/?#]|$)/;
const FILE_KEY_RE = /^[a-zA-Z0-9]{6,}$/;
const HTTP_URL_RE = /^https?:\/\/.+/i;

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function isPosInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

function isNonNegInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

export function extractFileKey(raw) {
  if (!isNonEmptyString(raw)) return null;
  const s = raw.trim();
  const m = FIGMA_URL_RE.exec(s);
  if (m) return { key: m[2], kind: m[1], url: s };
  if (FILE_KEY_RE.test(s)) return { key: s, kind: 'design', url: null };
  return null;
}

function normalizeSource(raw, label) {
  if (raw === undefined) return { ok: true, value: null };
  if (typeof raw === 'string') {
    if (!raw.length) return fail('INVALID_FIELD', `${label} string shortcut must be non-empty`);
    return { ok: true, value: { kind: 'path', path: raw } };
  }
  if (!isPlainObject(raw)) {
    return fail('INVALID_FIELD', `${label} must be a path string or source object { path | base64 | text | value }`);
  }
  const present = ['path', 'base64', 'text', 'value'].filter((k) =>
    Object.prototype.hasOwnProperty.call(raw, k),
  );
  if (present.length !== 1) {
    return fail(
      'INVALID_FIELD',
      `${label} must specify exactly one of: path, base64, text, value`,
    );
  }
  const kind = present[0];
  return { ok: true, value: { kind, [kind]: raw[kind] } };
}

function assignSingleInput(target, src, { allowText = false, allowValue = false } = {}) {
  if (!src) return;
  if (src.kind === 'path') target.path = src.path;
  else if (src.kind === 'base64') target.base64 = src.base64;
  else if (src.kind === 'text' && allowText) target.text = src.text;
  else if (src.kind === 'value' && allowValue) target.value = src.value;
  else target[src.kind] = src[src.kind];
}

function parseStaticTool(rawArgs) {
  if (!isPlainObject(rawArgs) || !isNonEmptyString(rawArgs.op) || !STATIC_ALL_SET.has(rawArgs.op)) {
    return fail(
      'INVALID_OP',
      `inspect_static "op" must be one of: ${STATIC_ALL_OPS.join(', ')}`,
    );
  }
  const extraKeys = Object.keys(rawArgs).filter((k) => !['op', 'source', 'sourceB', 'opts'].includes(k));
  if (extraKeys.length > 0) {
    return fail('UNEXPECTED_PROPERTY', `Unexpected top-level properties: ${extraKeys.join(', ')}`);
  }

  const srcA = normalizeSource(rawArgs.source, 'source');
  if (!srcA.ok) return srcA;
  const srcB = normalizeSource(rawArgs.sourceB, 'sourceB');
  if (!srcB.ok) return srcB;
  const opts = rawArgs.opts === undefined ? {} : rawArgs.opts;
  if (!isPlainObject(opts)) {
    return fail('INVALID_FIELD', 'Field "opts" must be a plain object');
  }

  const op = rawArgs.op;
  if (op === 'actions.build_table') {
    if (!srcA.value || srcA.value.kind !== 'path') {
      return fail('MISSING_FIELD', 'actions.build_table requires source as a path to probe-actions JSON');
    }
    const outPath = opts.outPath;
    if (outPath !== undefined && !isNonEmptyString(outPath)) {
      return fail('INVALID_FIELD', 'opts.outPath must be a non-empty string');
    }
    return {
      ok: true,
      value: Object.freeze({
        tool: 'inspect_static',
        op,
        inPath: srcA.value.path,
        ...(outPath !== undefined ? { outPath } : {}),
      }),
    };
  }

  const cliReq = { op, ...opts };
  if (op === 'wasm.diff' || op === 'png.diff' || op === 'asar.diff') {
    if (srcA.value) {
      if (srcA.value.kind === 'path') cliReq.pathA = srcA.value.path;
      else if (srcA.value.kind === 'base64') cliReq.base64A = srcA.value.base64;
      else return fail('INVALID_FIELD', `Op "${op}" expects source kind "path" or "base64"`);
    }
    if (srcB.value) {
      if (srcB.value.kind === 'path') cliReq.pathB = srcB.value.path;
      else if (srcB.value.kind === 'base64') cliReq.base64B = srcB.value.base64;
      else return fail('INVALID_FIELD', `Op "${op}" expects sourceB kind "path" or "base64"`);
    }
  } else if (op === 'kiwi.decode') {
    if (srcA.value) {
      if (srcA.value.kind === 'path') cliReq.schemaPath = srcA.value.path;
      else if (srcA.value.kind === 'base64') cliReq.schemaBase64 = srcA.value.base64;
      else return fail('INVALID_FIELD', 'Op "kiwi.decode" expects source (schema) as "path" or "base64"');
    }
    if (srcB.value) {
      if (srcB.value.kind === 'path') cliReq.dataPath = srcB.value.path;
      else if (srcB.value.kind === 'base64') cliReq.dataBase64 = srcB.value.base64;
      else return fail('INVALID_FIELD', 'Op "kiwi.decode" expects sourceB (data) as "path" or "base64"');
    }
  } else if (op === 'diff') {
    if (srcA.value && srcB.value) {
      if (srcA.value.kind === 'path' && srcB.value.kind === 'path') {
        cliReq.pathA = srcA.value.path;
        cliReq.pathB = srcB.value.path;
      } else if (srcA.value.kind === 'value' && srcB.value.kind === 'value') {
        cliReq.a = srcA.value.value;
        cliReq.b = srcB.value.value;
      } else if (srcA.value.kind === 'text' && srcB.value.kind === 'text') {
        cliReq.a = srcA.value.text;
        cliReq.b = srcB.value.text;
      } else {
        return fail('INVALID_FIELD', 'Op "diff" requires source and sourceB both as path or both as value');
      }
    }
  } else if (op === 'js.chunks' || op === 'js.module' || op === 'js.calls') {
    assignSingleInput(cliReq, srcA.value, { allowText: true });
  } else if (op === 'hash') {
    assignSingleInput(cliReq, srcA.value, { allowValue: true });
  } else {
    assignSingleInput(cliReq, srcA.value);
  }

  const parsed = parseRequestObject(cliReq);
  if (!parsed.ok) {
    return fail(parsed.error.code, parsed.error.message, {
      field: parsed.error.field,
      opSchema: sliceCliOpSchema(op),
    });
  }

  return {
    ok: true,
    value: Object.freeze({
      tool: 'inspect_static',
      op,
      cliRequest: parsed.value,
    }),
  };
}

function parseInspectLive(rawArgs) {
  if (!isPlainObject(rawArgs) || !isNonEmptyString(rawArgs.op) || !LIVE_READ_SET.has(rawArgs.op)) {
    return fail('INVALID_OP', `inspect_live "op" must be one of: ${LIVE_READ_OPS.join(', ')}`);
  }
  const extraKeys = Object.keys(rawArgs).filter((k) => !['op', 'instanceId', 'target', 'query'].includes(k));
  if (extraKeys.length > 0) {
    return fail('UNEXPECTED_PROPERTY', `Unexpected properties: ${extraKeys.join(', ')}`);
  }
  if (rawArgs.instanceId !== undefined && !isNonEmptyString(rawArgs.instanceId)) {
    return fail('INVALID_FIELD', 'Field "instanceId" must be a non-empty string');
  }
  const query = rawArgs.query === undefined ? {} : rawArgs.query;
  if (!isPlainObject(query)) {
    return fail('INVALID_FIELD', 'Field "query" must be a plain object');
  }

  const op = rawArgs.op;
  let targetDoc = null;
  if (rawArgs.target !== undefined) {
    if (!isNonEmptyString(rawArgs.target)) {
      return fail('INVALID_FIELD', 'Field "target" must be a non-empty string');
    }
    if (op !== 'cdp.fetchLog' && op !== 'cdp.wsLog' && op !== 'list_instances' && op !== 'list_sessions') {
      targetDoc = extractFileKey(rawArgs.target);
    }
  }

  if (op === 'cdp.fetchLog' || op === 'cdp.wsLog') {
    const cliReq = { op, sessionId: rawArgs.target || query.sessionId };
    const parsed = parseRequestObject(cliReq);
    if (!parsed.ok) {
      return fail(parsed.error.code, parsed.error.message, { opSchema: sliceCliOpSchema(op) });
    }
    return {
      ok: true,
      value: Object.freeze({
        tool: 'inspect_live',
        op,
        instanceId: rawArgs.instanceId ?? null,
        cliRequest: parsed.value,
      }),
    };
  }

  if (op === 'count_by_type' && !isNonEmptyString(query.type)) {
    return fail('MISSING_FIELD', 'inspect_live op "count_by_type" requires query.type');
  }
  if (op === 'action_is_enabled' && !isNonEmptyString(query.action)) {
    return fail('MISSING_FIELD', 'inspect_live op "action_is_enabled" requires query.action');
  }
  if (op === 'wp_find' && typeof query.substr !== 'string') {
    return fail('MISSING_FIELD', 'inspect_live op "wp_find" requires query.substr string');
  }
  if (op === 'export_png' && query.scale !== undefined && (!Number.isFinite(query.scale) || query.scale <= 0)) {
    return fail('INVALID_FIELD', 'query.scale must be a positive number');
  }

  return {
    ok: true,
    value: Object.freeze({
      tool: 'inspect_live',
      op,
      instanceId: rawArgs.instanceId ?? null,
      targetKey: targetDoc?.key ?? null,
      targetUrl: targetDoc?.url ?? null,
      targetRaw: rawArgs.target ?? null,
      sessionId: rawArgs.target ?? null,
      query,
    }),
  };
}

function parseDocSession(rawArgs) {
  if (!isPlainObject(rawArgs) || !isNonEmptyString(rawArgs.op) || !DOC_SESSION_SET.has(rawArgs.op)) {
    return fail('INVALID_OP', `doc_session "op" must be one of: ${DOC_SESSION_OPS.join(', ')}`);
  }
  const allowed = new Set([
    'op',
    'instanceId',
    'engine',
    'doc',
    'kind',
    'waitMs',
    'exe',
    'port',
    'userDataDir',
    'profileSource',
    'cookiesPath',
    'headless',
    'takeOver',
    'forcePipe',
    'idempotencyKey',
  ]);
  const extra = Object.keys(rawArgs).filter((k) => !allowed.has(k));
  if (extra.length > 0) {
    return fail('UNEXPECTED_PROPERTY', `Unexpected properties: ${extra.join(', ')}`);
  }

  const op = rawArgs.op;
  if (rawArgs.instanceId !== undefined && !isNonEmptyString(rawArgs.instanceId)) {
    return fail('INVALID_FIELD', 'Field "instanceId" must be a non-empty string');
  }
  if (rawArgs.engine !== undefined && !ENGINE_SET.has(rawArgs.engine)) {
    return fail('INVALID_FIELD', 'Field "engine" must be "figma-desktop" or "chromium"');
  }

  let parsedDoc = null;
  let rawDocUrl = null;
  if (rawArgs.doc !== undefined) {
    parsedDoc = extractFileKey(rawArgs.doc);
    if (HTTP_URL_RE.test(String(rawArgs.doc).trim())) {
      rawDocUrl = String(rawArgs.doc).trim();
    } else if (!parsedDoc) {
      return fail('INVALID_FIELD', 'Field "doc" must be a Figma fileKey, figma.com URL, or http(s) URL');
    }
  }

  if (op === 'open' && !parsedDoc && !rawDocUrl) {
    return fail('MISSING_FIELD', 'doc_session op "open" requires "doc" (fileKey or URL)');
  }
  if (op === 'open_tab' && !parsedDoc && !rawDocUrl) {
    return fail('MISSING_FIELD', 'doc_session op "open_tab" requires "doc" (fileKey or URL)');
  }
  if (rawArgs.kind !== undefined && !DOC_KIND_SET.has(rawArgs.kind)) {
    return fail('INVALID_FIELD', 'Field "kind" must be "design", "file", or "board"');
  }
  if (rawArgs.waitMs !== undefined && !isPosInt(rawArgs.waitMs)) {
    return fail('INVALID_FIELD', 'Field "waitMs" must be a positive integer');
  }
  if (rawArgs.port !== undefined && !isNonNegInt(rawArgs.port)) {
    return fail('INVALID_FIELD', 'Field "port" must be a non-negative integer');
  }
  if (rawArgs.idempotencyKey !== undefined && !isNonEmptyString(rawArgs.idempotencyKey)) {
    return fail('INVALID_FIELD', 'Field "idempotencyKey" must be a non-empty string');
  }

  return {
    ok: true,
    value: Object.freeze({
      tool: 'doc_session',
      op,
      instanceId: rawArgs.instanceId ?? null,
      engine: rawArgs.engine ?? null,
      fileKey: parsedDoc?.key ?? null,
      url: parsedDoc?.url ?? rawDocUrl ?? null,
      kind: rawArgs.kind ?? parsedDoc?.kind ?? 'design',
      waitMs: rawArgs.waitMs ?? 60000,
      exe: rawArgs.exe ?? null,
      port: rawArgs.port ?? null,
      userDataDir: rawArgs.userDataDir ?? null,
      profileSource: rawArgs.profileSource ?? null,
      cookiesPath: rawArgs.cookiesPath ?? null,
      headless: rawArgs.headless ?? 'new',
      takeOver: Boolean(rawArgs.takeOver),
      forcePipe: Boolean(rawArgs.forcePipe),
      idempotencyKey: rawArgs.idempotencyKey ?? null,
    }),
  };
}

function parseDocMutate(rawArgs) {
  if (!isPlainObject(rawArgs) || !isNonEmptyString(rawArgs.op) || !DOC_MUTATE_SET.has(rawArgs.op)) {
    return fail('INVALID_OP', `doc_mutate "op" must be one of: ${DOC_MUTATE_OPS.join(', ')}`);
  }
  const extra = Object.keys(rawArgs).filter(
    (k) => !['op', 'instanceId', 'expectedFileKey', 'idempotencyKey', 'fenceEpoch', 'params'].includes(k),
  );
  if (extra.length > 0) {
    return fail('UNEXPECTED_PROPERTY', `Unexpected properties: ${extra.join(', ')}`);
  }
  if (rawArgs.instanceId !== undefined && !isNonEmptyString(rawArgs.instanceId)) {
    return fail('INVALID_FIELD', 'Field "instanceId" must be a non-empty string');
  }

  const op = rawArgs.op;
  const parsedKey = extractFileKey(rawArgs.expectedFileKey);
  const allowImportSentinel = (op === 'import_fig' || op === 'drive_fig') && rawArgs.expectedFileKey === 'import';
  if (!parsedKey && !allowImportSentinel) {
    return fail('INVALID_FIELD', 'Field "expectedFileKey" must be a valid Figma fileKey or Figma URL (or "import" for import_fig/drive_fig)');
  }
  if (rawArgs.idempotencyKey !== undefined && !isNonEmptyString(rawArgs.idempotencyKey)) {
    return fail('INVALID_FIELD', 'Field "idempotencyKey" must be a non-empty string');
  }
  if (rawArgs.fenceEpoch !== undefined && !isNonNegInt(rawArgs.fenceEpoch)) {
    return fail('INVALID_FIELD', 'Field "fenceEpoch" must be a non-negative integer');
  }

  const params = rawArgs.params === undefined ? {} : rawArgs.params;
  if (!isPlainObject(params)) {
    return fail('INVALID_FIELD', 'Field "params" must be a plain object');
  }

  if (op === 'act') {
    const hasOne = isNonEmptyString(params.action);
    const hasMany = Array.isArray(params.actions) && params.actions.length > 0;
    if (!hasOne && !hasMany) {
      return fail('MISSING_FIELD', 'doc_mutate "act" requires params.action or non-empty params.actions');
    }
    if (hasOne && hasMany) {
      return fail('CONFLICTING_FIELDS', 'doc_mutate "act" accepts params.action or params.actions, not both');
    }
  } else if (op === 'drive') {
    if (!isNonEmptyString(params.script) && !isNonEmptyString(params.jobFile)) {
      return fail('MISSING_FIELD', 'doc_mutate "drive" requires params.script or params.jobFile');
    }
  } else if (op === 'import_fig' || op === 'drive_fig') {
    if (!isNonEmptyString(params.figPath)) {
      return fail('MISSING_FIELD', `doc_mutate "${op}" requires params.figPath`);
    }
  } else if (op === 'select_nodes') {
    if (!Array.isArray(params.ids) || params.ids.some((id) => !isNonEmptyString(id))) {
      return fail('INVALID_FIELD', 'doc_mutate "select_nodes" requires params.ids as non-empty strings');
    }
  } else if (op === 'clone_node') {
    if (!isNonEmptyString(params.id)) {
      return fail('MISSING_FIELD', 'doc_mutate "clone_node" requires params.id');
    }
  } else if (op === 'input_key') {
    const valid = isNonEmptyString(params.key) || (isPlainObject(params.spec) && isNonEmptyString(params.spec.key));
    if (!valid) return fail('MISSING_FIELD', 'doc_mutate "input_key" requires params.key or params.spec.key');
  } else if (op === 'input_type' || op === 'input_click_text') {
    if (typeof params.text !== 'string' || (op === 'input_click_text' && !params.text.length)) {
      return fail('INVALID_FIELD', `doc_mutate "${op}" requires params.text string`);
    }
  } else if (op === 'input_hover' || op === 'input_click') {
    if (!Number.isFinite(params.x) || !Number.isFinite(params.y)) {
      return fail('INVALID_FIELD', `doc_mutate "${op}" requires finite numeric params.x and params.y`);
    }
  } else if (op === 'input_drag') {
    if (![params.x1, params.y1, params.x2, params.y2].every(Number.isFinite)) {
      return fail('INVALID_FIELD', 'doc_mutate "input_drag" requires finite numeric x1, y1, x2, y2');
    }
  }

  return {
    ok: true,
    value: Object.freeze({
      tool: 'doc_mutate',
      op,
      instanceId: rawArgs.instanceId ?? null,
      expectedFileKey: parsedKey ? parsedKey.key : 'import',
      idempotencyKey: rawArgs.idempotencyKey ?? null,
      fenceEpoch: rawArgs.fenceEpoch ?? null,
      params,
    }),
  };
}

function parseWpCall(rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return fail('INVALID_REQUEST', 'wp_call arguments must be an object');
  }
  const extra = Object.keys(rawArgs).filter(
    (k) => !['instanceId', 'expectedFileKey', 'idempotencyKey', 'fenceEpoch', 'calls'].includes(k),
  );
  if (extra.length > 0) {
    return fail('UNEXPECTED_PROPERTY', `Unexpected properties: ${extra.join(', ')}`);
  }
  if (rawArgs.instanceId !== undefined && !isNonEmptyString(rawArgs.instanceId)) {
    return fail('INVALID_FIELD', 'Field "instanceId" must be a non-empty string');
  }

  const parsedKey = extractFileKey(rawArgs.expectedFileKey);
  if (!parsedKey) {
    return fail('INVALID_FIELD', 'Field "expectedFileKey" must be a valid Figma fileKey or Figma URL');
  }
  if (rawArgs.idempotencyKey !== undefined && !isNonEmptyString(rawArgs.idempotencyKey)) {
    return fail('INVALID_FIELD', 'Field "idempotencyKey" must be a non-empty string');
  }
  if (rawArgs.fenceEpoch !== undefined && !isNonNegInt(rawArgs.fenceEpoch)) {
    return fail('INVALID_FIELD', 'Field "fenceEpoch" must be a non-negative integer');
  }
  if (!Array.isArray(rawArgs.calls) || rawArgs.calls.length === 0) {
    return fail('INVALID_FIELD', 'Field "calls" must be a non-empty array');
  }

  const specs = [];
  for (let i = 0; i < rawArgs.calls.length; i += 1) {
    const c = rawArgs.calls[i];
    if (!isPlainObject(c) || !isNonEmptyString(c.path)) {
      return fail('INVALID_FIELD', `calls[${i}] must be an object with non-empty "path"`);
    }
    const targets = ['module', 'msource', 'onHandle'].filter((k) => c[k] !== undefined);
    if (targets.length !== 1) {
      return fail('INVALID_FIELD', `calls[${i}] must specify exactly one of: module, msource, onHandle`);
    }
    const args = c.args === undefined ? [] : c.args;
    if (!Array.isArray(args)) {
      return fail('INVALID_FIELD', `calls[${i}].args must be an array`);
    }
    const spec = { e: c.path, args };
    if (c.onHandle !== undefined) {
      if (!isNonEmptyString(c.onHandle)) {
        return fail('INVALID_FIELD', `calls[${i}].onHandle must be a non-empty string`);
      }
      spec.this = { $h: c.onHandle };
    } else if (c.msource !== undefined) {
      if (!isPlainObject(c.msource) || !isNonEmptyString(c.msource.source)) {
        return fail('INVALID_FIELD', `calls[${i}].msource requires non-empty "source"`);
      }
      spec.m = { source: c.msource.source };
      if (c.msource.pick !== undefined) {
        if (!isNonNegInt(c.msource.pick)) {
          return fail('INVALID_FIELD', `calls[${i}].msource.pick must be a non-negative integer`);
        }
        spec.m.pick = c.msource.pick;
      }
    } else {
      const validMod = isNonEmptyString(c.module) || Number.isSafeInteger(c.module);
      if (!validMod) {
        return fail('INVALID_FIELD', `calls[${i}].module must be a string or integer`);
      }
      spec.m = String(c.module);
    }
    if (c.thisArg !== undefined && !spec.this) {
      spec.this = c.thisArg;
    }
    specs.push(Object.freeze(spec));
  }

  return {
    ok: true,
    value: Object.freeze({
      tool: 'wp_call',
      instanceId: rawArgs.instanceId ?? null,
      expectedFileKey: parsedKey.key,
      idempotencyKey: rawArgs.idempotencyKey ?? null,
      fenceEpoch: rawArgs.fenceEpoch ?? null,
      specs: Object.freeze(specs),
    }),
  };
}

function parseCdpControl(rawArgs) {
  if (!isPlainObject(rawArgs) || !isNonEmptyString(rawArgs.op) || !CDP_CONTROL_SET.has(rawArgs.op)) {
    return fail('INVALID_OP', `cdp_control "op" must be one of: ${CDP_CONTROL_OPS.join(', ')}`);
  }
  if (rawArgs.instanceId !== undefined && !isNonEmptyString(rawArgs.instanceId)) {
    return fail('INVALID_FIELD', 'Field "instanceId" must be a non-empty string');
  }
  if (rawArgs.idempotencyKey !== undefined && !isNonEmptyString(rawArgs.idempotencyKey)) {
    return fail('INVALID_FIELD', 'Field "idempotencyKey" must be a non-empty string');
  }
  if (rawArgs.fenceEpoch !== undefined && !isNonNegInt(rawArgs.fenceEpoch)) {
    return fail('INVALID_FIELD', 'Field "fenceEpoch" must be a non-negative integer');
  }

  const { instanceId = null, idempotencyKey = null, fenceEpoch = null, ...cliRaw } = rawArgs;
  const parsed = parseRequestObject(cliRaw);
  if (!parsed.ok) {
    return fail(parsed.error.code, parsed.error.message, {
      field: parsed.error.field,
      opSchema: sliceCliOpSchema(rawArgs.op),
    });
  }

  return {
    ok: true,
    value: Object.freeze({
      tool: 'cdp_control',
      op: rawArgs.op,
      instanceId,
      idempotencyKey,
      fenceEpoch,
      cliRequest: parsed.value,
    }),
  };
}

export function parseToolCall(toolName, rawArgs = {}) {
  switch (toolName) {
    case 'inspect_static':
      return parseStaticTool(rawArgs);
    case 'inspect_live':
      return parseInspectLive(rawArgs);
    case 'doc_session':
      return parseDocSession(rawArgs);
    case 'doc_mutate':
      return parseDocMutate(rawArgs);
    case 'wp_call':
      return parseWpCall(rawArgs);
    case 'cdp_control':
      return parseCdpControl(rawArgs);
    default:
      return fail('UNKNOWN_TOOL', `Unknown MCP tool: ${String(toolName)}`);
  }
}

export { STATIC_OP_SET, LIVE_OPS };
