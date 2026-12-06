


export class FetchRuleError extends TypeError {
  constructor(code, path, detail) {
    super(`${code} at ${path}: ${detail}`);
    this.name = "FetchRuleError";
    this.code = code;
    this.path = path;
    this.detail = detail;
  }
}

const ALLOWED_RULE_KEYS = new Set(["match", "action"]);
const ALLOWED_MATCH_KEYS = new Set(["urlIncludes", "urlRegex", "resourceType", "method"]);
const ALLOWED_CONTINUE_KEYS = new Set(["kind"]);
const ALLOWED_FAIL_KEYS = new Set(["kind", "errorReason"]);
const ALLOWED_FULFILL_KEYS = new Set(["kind", "status", "headers", "bodyBase64", "responsePhrase"]);
const ALLOWED_PATTERN_KEYS = new Set(["urlPattern", "resourceType", "requestStage"]);
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(obj, allowed, path) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new FetchRuleError("UNKNOWN_KEY", `${path}.${key}`, `Unexpected property "${key}"`);
    }
  }
}

function parseHeaders(rawHeaders, path) {
  if (rawHeaders === undefined) return Object.freeze([]);

  const normalized = [];
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i < rawHeaders.length; i++) {
      const entry = rawHeaders[i];
      const entryPath = `${path}[${i}]`;
      if (!isPlainObject(entry)) {
        throw new FetchRuleError("INVALID_HEADER", entryPath, "Header entry must be a plain object { name, value }");
      }
      for (const k of Object.keys(entry)) {
        if (k !== "name" && k !== "value") {
          throw new FetchRuleError("UNKNOWN_KEY", `${entryPath}.${k}`, `Unexpected header key "${k}"`);
        }
      }
      if (typeof entry.name !== "string" || entry.name.length === 0) {
        throw new FetchRuleError("INVALID_HEADER", `${entryPath}.name`, "Header name must be a non-empty string");
      }
      if (typeof entry.value !== "string") {
        throw new FetchRuleError("INVALID_HEADER", `${entryPath}.value`, "Header value must be a string");
      }
      normalized.push(Object.freeze({ name: entry.name, value: entry.value }));
    }
    return Object.freeze(normalized);
  }

  if (isPlainObject(rawHeaders)) {
    for (const [name, value] of Object.entries(rawHeaders)) {
      if (name.length === 0) {
        throw new FetchRuleError("INVALID_HEADER", path, "Header name must be non-empty");
      }
      if (typeof value !== "string") {
        throw new FetchRuleError("INVALID_HEADER", `${path}.${name}`, "Header value must be a string");
      }
      normalized.push(Object.freeze({ name, value }));
    }
    return Object.freeze(normalized);
  }

  throw new FetchRuleError("INVALID_HEADERS", path, "headers must be a plain object or array of { name, value }");
}

function parseMatch(rawMatch, path) {
  if (!isPlainObject(rawMatch)) {
    throw new FetchRuleError("INVALID_MATCH", path, "match must be a plain object");
  }
  assertAllowedKeys(rawMatch, ALLOWED_MATCH_KEYS, path);

  const parsed = {};

  if (rawMatch.urlIncludes !== undefined) {
    if (typeof rawMatch.urlIncludes !== "string" || rawMatch.urlIncludes.length === 0) {
      throw new FetchRuleError("INVALID_MATCH", `${path}.urlIncludes`, "urlIncludes must be a non-empty string");
    }
    parsed.urlIncludes = rawMatch.urlIncludes;
  }

  if (rawMatch.urlRegex !== undefined) {
    if (typeof rawMatch.urlRegex !== "string" || rawMatch.urlRegex.length === 0) {
      throw new FetchRuleError("INVALID_MATCH", `${path}.urlRegex`, "urlRegex must be a non-empty string");
    }
    let compiled;
    try {
      compiled = new RegExp(rawMatch.urlRegex);
    } catch (err) {
      throw new FetchRuleError(
        "INVALID_REGEX",
        `${path}.urlRegex`,
        err instanceof Error ? err.message : String(err),
      );
    }
    parsed.urlRegex = rawMatch.urlRegex;
    Object.defineProperty(parsed, "urlRegExp", {
      value: compiled,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }

  if (rawMatch.resourceType !== undefined) {
    if (typeof rawMatch.resourceType !== "string" || rawMatch.resourceType.length === 0) {
      throw new FetchRuleError("INVALID_MATCH", `${path}.resourceType`, "resourceType must be a non-empty string");
    }
    parsed.resourceType = rawMatch.resourceType;
  }

  if (rawMatch.method !== undefined) {
    if (typeof rawMatch.method !== "string" || rawMatch.method.length === 0) {
      throw new FetchRuleError("INVALID_MATCH", `${path}.method`, "method must be a non-empty string");
    }
    parsed.method = rawMatch.method.toUpperCase();
  }

  return Object.freeze(parsed);
}

function parseAction(rawAction, path) {
  if (!isPlainObject(rawAction)) {
    throw new FetchRuleError("INVALID_ACTION", path, "action must be a plain object");
  }
  const kind = rawAction.kind;

  if (kind === "continue") {
    assertAllowedKeys(rawAction, ALLOWED_CONTINUE_KEYS, path);
    return Object.freeze({ kind: "continue" });
  }

  if (kind === "fail") {
    assertAllowedKeys(rawAction, ALLOWED_FAIL_KEYS, path);
    if (typeof rawAction.errorReason !== "string" || rawAction.errorReason.length === 0) {
      throw new FetchRuleError("INVALID_ACTION", `${path}.errorReason`, "errorReason must be a non-empty string");
    }
    return Object.freeze({
      kind: "fail",
      errorReason: rawAction.errorReason,
    });
  }

  if (kind === "fulfill") {
    assertAllowedKeys(rawAction, ALLOWED_FULFILL_KEYS, path);
    if (!Number.isInteger(rawAction.status) || rawAction.status < 100 || rawAction.status > 599) {
      throw new FetchRuleError("INVALID_ACTION", `${path}.status`, "status must be an HTTP integer in 100..599");
    }
    if (typeof rawAction.bodyBase64 !== "string" || !BASE64_RE.test(rawAction.bodyBase64)) {
      throw new FetchRuleError("INVALID_BASE64", `${path}.bodyBase64`, "bodyBase64 must be a valid base64 string");
    }
    if (rawAction.responsePhrase !== undefined && (typeof rawAction.responsePhrase !== "string" || rawAction.responsePhrase.length === 0)) {
      throw new FetchRuleError("INVALID_ACTION", `${path}.responsePhrase`, "responsePhrase must be a non-empty string");
    }
    const headers = parseHeaders(rawAction.headers, `${path}.headers`);
    const parsed = {
      kind: "fulfill",
      status: rawAction.status,
      headers,
      bodyBase64: rawAction.bodyBase64,
    };
    if (rawAction.responsePhrase !== undefined) {
      parsed.responsePhrase = rawAction.responsePhrase;
    }
    return Object.freeze(parsed);
  }

  throw new FetchRuleError(
    "INVALID_ACTION_KIND",
    `${path}.kind`,
    'action.kind must be "continue", "fail", or "fulfill"',
  );
}


export function parseFetchRules(rawRules) {
  if (!Array.isArray(rawRules)) {
    throw new FetchRuleError("INVALID_RULES", "rules", "rules must be an array");
  }
  const parsed = new Array(rawRules.length);
  for (let i = 0; i < rawRules.length; i++) {
    const rawRule = rawRules[i];
    const rulePath = `rules[${i}]`;
    if (!isPlainObject(rawRule)) {
      throw new FetchRuleError("INVALID_RULE", rulePath, "Rule must be a plain object");
    }
    assertAllowedKeys(rawRule, ALLOWED_RULE_KEYS, rulePath);
    if (rawRule.match === undefined) {
      throw new FetchRuleError("MISSING_FIELD", `${rulePath}.match`, "Rule requires match object");
    }
    if (rawRule.action === undefined) {
      throw new FetchRuleError("MISSING_FIELD", `${rulePath}.action`, "Rule requires action object");
    }
    parsed[i] = Object.freeze({
      match: parseMatch(rawRule.match, `${rulePath}.match`),
      action: parseAction(rawRule.action, `${rulePath}.action`),
    });
  }
  return Object.freeze(parsed);
}


export function parseFetchPatterns(rawPatterns) {
  if (!Array.isArray(rawPatterns)) {
    throw new FetchRuleError("INVALID_PATTERNS", "patterns", "patterns must be an array");
  }
  const parsed = new Array(rawPatterns.length);
  for (let i = 0; i < rawPatterns.length; i++) {
    const p = rawPatterns[i];
    const path = `patterns[${i}]`;
    if (!isPlainObject(p)) {
      throw new FetchRuleError("INVALID_PATTERN", path, "Pattern must be a plain object");
    }
    assertAllowedKeys(p, ALLOWED_PATTERN_KEYS, path);
    const out = {};
    if (p.urlPattern !== undefined) {
      if (typeof p.urlPattern !== "string") {
        throw new FetchRuleError("INVALID_PATTERN", `${path}.urlPattern`, "urlPattern must be a string");
      }
      out.urlPattern = p.urlPattern;
    }
    if (p.resourceType !== undefined) {
      if (typeof p.resourceType !== "string" || p.resourceType.length === 0) {
        throw new FetchRuleError("INVALID_PATTERN", `${path}.resourceType`, "resourceType must be a non-empty string");
      }
      out.resourceType = p.resourceType;
    }
    if (p.requestStage !== undefined) {
      if (p.requestStage !== "Request" && p.requestStage !== "Response") {
        throw new FetchRuleError("INVALID_PATTERN", `${path}.requestStage`, 'requestStage must be "Request" or "Response"');
      }
      out.requestStage = p.requestStage;
    }
    parsed[i] = Object.freeze(out);
  }
  return Object.freeze(parsed);
}


export function matchFetchRule(rules, request) {
  if (!Array.isArray(rules)) {
    throw new FetchRuleError("INVALID_RULES", "rules", "rules must be an array");
  }
  if (request === null || typeof request !== "object") {
    throw new FetchRuleError("INVALID_REQUEST", "request", "request must be an object");
  }

  const nested = request.request && typeof request.request === "object" ? request.request : null;
  const url = typeof nested?.url === "string"
    ? nested.url
    : (typeof request.url === "string" ? request.url : "");
  const methodRaw = typeof nested?.method === "string"
    ? nested.method
    : (typeof request.method === "string" ? request.method : "");
  const methodUpper = methodRaw.toUpperCase();
  const resourceType = typeof request.resourceType === "string" ? request.resourceType : "";

  for (let i = 0; i < rules.length; i++) {
    const { match, action } = rules[i];
    if (match.urlIncludes !== undefined && !url.includes(match.urlIncludes)) continue;
    if (match.urlRegExp !== undefined && !match.urlRegExp.test(url)) continue;
    if (match.resourceType !== undefined && resourceType !== match.resourceType) continue;
    if (match.method !== undefined && methodUpper !== match.method) continue;
    return {
      matched: true,
      ruleIndex: i,
      action,
    };
  }

  return {
    matched: false,
    ruleIndex: -1,
    action: null,
  };
}

function assertRequestId(requestId) {
  if (typeof requestId !== "string" || requestId.length === 0) {
    throw new FetchRuleError("INVALID_REQUEST_ID", "requestId", "requestId must be a non-empty string");
  }
}


export function toCdpFulfillParams(requestId, action) {
  assertRequestId(requestId);
  if (!action || typeof action !== "object" || action.kind !== "fulfill") {
    throw new FetchRuleError("INVALID_ACTION", "action", 'toCdpFulfillParams requires action.kind === "fulfill"');
  }
  const params = {
    requestId,
    responseCode: action.status,
    body: action.bodyBase64,
  };
  if (action.responsePhrase !== undefined) {
    params.responsePhrase = action.responsePhrase;
  }
  if (Array.isArray(action.headers) && action.headers.length > 0) {
    params.responseHeaders = action.headers.map((h) => ({ name: h.name, value: h.value }));
  }
  return params;
}


export function toCdpFailParams(requestId, action) {
  assertRequestId(requestId);
  if (!action || typeof action !== "object" || action.kind !== "fail") {
    throw new FetchRuleError("INVALID_ACTION", "action", 'toCdpFailParams requires action.kind === "fail"');
  }
  return {
    requestId,
    errorReason: action.errorReason,
  };
}


export function toCdpContinueParams(requestId, action) {
  assertRequestId(requestId);
  if (action !== undefined && action !== null && (typeof action !== "object" || action.kind !== "continue")) {
    throw new FetchRuleError("INVALID_ACTION", "action", 'toCdpContinueParams requires action.kind === "continue" or null/undefined');
  }
  return { requestId };
}
