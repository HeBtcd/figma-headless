const BRAND = Symbol("figma-headless.activation-brand");

const DEFAULT_TTL_MS = 30000;

export function finitePositive(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be finite and positive, got ${value}`);
  return value;
}

export function encodeNum(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be finite, got ${value}`);
  return JSON.stringify(value);
}

export const ACTIVATION_PROBE = `(()=>({
  href: location.href,
  w: window.innerWidth,
  h: window.innerHeight,
  hasFocus: document.hasFocus(),
  visibilityState: document.visibilityState
}))()`;

const ERROR_CTORS = {
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
};

export async function evalFacts(pipe, expression, timeoutMs = 20000) {
  let raw;
  try {
    raw = await pipe.evaluate(expression, timeoutMs);
  } catch (e) {
    return { error: { kind: "transport", evidence: { message: String((e && e.message) || e) } } };
  }
  if (raw && typeof raw === "object" && raw.ok === false) {
    const errObj = raw.error;
    const details = errObj?.details ?? errObj?.exceptionDetails ?? raw.exceptionDetails ?? (errObj?.exceptionId !== undefined ? errObj : null);
    if (details) {
      return {
        error: {
          kind: "exception",
          evidence: {
            message: errObj?.message ?? details.exception?.description ?? details.text ?? null,
            exceptionDetails: details,
          },
        },
      };
    }
    return {
      error: {
        kind: "transport",
        evidence: {
          message: errObj?.message ?? (typeof errObj === "string" ? errObj : null),
          fact: raw,
        },
      },
    };
  }
  if (!raw || typeof raw !== "object" || raw.ok !== true || !raw.result || typeof raw.result !== "object") {
    return { error: { kind: "malformed-result", evidence: { raw: raw ?? null } } };
  }
  if (raw.exceptionDetails) {
    return { error: { kind: "exception", evidence: { exceptionDetails: raw.exceptionDetails } } };
  }
  return { result: raw.result };
}

export async function evalOrThrow(pipe, expression, timeoutMs = 20000) {
  const facts = await evalFacts(pipe, expression, timeoutMs);
  if (facts.error) {
    const details = facts.error.evidence?.exceptionDetails;
    const exception = details?.exception;
    const rawDetail =
      exception?.description ??
      exception?.value ??
      details?.text ??
      facts.error.evidence?.message ??
      facts.error.evidence?.fact?.error?.message ??
      facts.error.kind;
    const rawStr = String(rawDetail);
    const className =
      exception?.className ||
      (/^([A-Za-z_$][\w$]*Error):/.exec(rawStr)?.[1] ?? null);
    let msg = rawStr;
    if (className && msg.startsWith(`${className}: `)) {
      msg = msg.slice(className.length + 2).split(/\r?\n/)[0] || msg;
    }
    const Ctor = (className && ERROR_CTORS[className]) || Error;
    const err = new Ctor(msg);
    if (className && !(className in ERROR_CTORS)) {
      err.name = className;
    }
    err.kind = facts.error.kind;
    err.facts = facts.error;
    if (details) err.exceptionDetails = details;
    if (rawStr !== msg) err.remoteStack = rawStr;
    throw err;
  }
  return facts.result.value;
}

export async function listPagesOrThrow(pipe) {
  let facts;
  try {
    facts = await pipe.listPages();
  } catch (e) {
    const err = new Error(String((e && e.message) || e));
    err.facts = { kind: "transport", evidence: { message: err.message } };
    throw err;
  }
  if (!facts || facts.ok !== true || !Array.isArray(facts.pages)) {
    const err = new Error(`listPages failed: ${JSON.stringify(facts ?? null)}`);
    err.facts = facts ?? null;
    throw err;
  }
  return facts.pages;
}

export async function retargetOrThrow(pipe, targetId = null) {
  let facts;
  try {
    facts = await pipe.retarget(targetId);
  } catch (e) {
    const err = new Error(String((e && e.message) || e));
    err.facts = { kind: "transport", evidence: { message: err.message } };
    throw err;
  }
  if (!facts || facts.ok !== true) {
    const err = new Error(`retarget failed: ${JSON.stringify(facts ?? null)}`);
    err.facts = facts ?? null;
    throw err;
  }
  return facts.url;
}

export async function cdpOrThrow(pipe, method, params = {}, timeoutMs = 10000) {
  let facts;
  try {
    facts = await pipe.cdp(method, params, timeoutMs);
  } catch (e) {
    const err = new Error(String((e && e.message) || e));
    err.facts = { kind: "transport", evidence: { message: err.message } };
    throw err;
  }
  if (!facts || facts.ok !== true) {
    const err = new Error(`${method} failed: ${JSON.stringify(facts ?? null)}`);
    err.facts = facts ?? null;
    throw err;
  }
  return facts.result;
}

export function isActivation(token) {
  return !!token && typeof token === "object" && Object.prototype.hasOwnProperty.call(token, BRAND) && token[BRAND] === true;
}

export function assertActivation(token) {
  if (!isActivation(token)) {
    throw new TypeError("activation token required — forged or foreign object passed where only activation.mjs minted tokens are accepted");
  }
  return token;
}

export function activationExpired(token) {
  assertActivation(token);
  return Date.now() >= token.evidence.at + token.evidence.ttlMs;
}

async function listTargets(pipe) {
  const facts = await pipe.browser("Target.getTargets", {}, 8000);
  if (!facts || typeof facts !== "object" || facts.ok !== true) {
    const err = new Error("Target.getTargets transport failed");
    err.facts = facts ?? null;
    throw err;
  }
  if (!facts.result || !Array.isArray(facts.result.targetInfos)) {
    const err = new Error("Target.getTargets malformed result");
    err.facts = facts;
    throw err;
  }
  return facts.result.targetInfos;
}

async function findPage(pipe, match) {
  let infos;
  try {
    infos = await listTargets(pipe);
  } catch (e) {
    return { error: { kind: "transport", evidence: { step: "Target.getTargets", message: String((e && e.message) || e) } } };
  }
  const pages = infos.filter((t) => t.type === "page");
  let target = null;
  if (match == null) {
    target = pages.find((t) => /\/(design|file|board)\//.test(t.url)) ?? null;
  } else if (typeof match === "string" && infos.some((t) => t.targetId === match)) {
    target = infos.find((t) => t.targetId === match);
  } else if (match instanceof RegExp) {
    target = pages.find((t) => match.test(t.url)) ?? null;
  } else if (typeof match === "function") {
    target = pages.find(match) ?? null;
  } else {
    target = pages.find((t) => t.url.includes(String(match))) ?? null;
  }
  return { target, pages };
}

function probeSufficient(probe) {
  return !!probe && probe.w > 0 && probe.h > 0;
}

async function mint(pipe, targetId, surface, ttlMs, probeTimeoutMs = 10000) {
  const evidence = { at: null, ttlMs, activateResult: null, probe: null };
  let activateResult;
  try {
    activateResult = await pipe.browser("Target.activateTarget", { targetId }, 8000);
  } catch (e) {
    return { error: { kind: "activate-failed", evidence: { targetId, message: String((e && e.message) || e) } } };
  }
  evidence.activateResult = activateResult ?? null;
  let retargetResult;
  try {
    retargetResult = await pipe.retarget(targetId);
  } catch (e) {
    return { error: { kind: "retarget-failed", evidence: { targetId, activateResult: evidence.activateResult, message: String((e && e.message) || e) } } };
  }
  evidence.retargetResult = retargetResult ?? null;
  if (!retargetResult || retargetResult.ok !== true) {
    return { error: { kind: "retarget-failed", evidence: { targetId, activateResult: evidence.activateResult, retargetResult: retargetResult ?? null } } };
  }
  let probeFacts = null;
  const probes = [];
  const deadline = Date.now() + probeTimeoutMs;
  for (;;) {
    probeFacts = await evalFacts(pipe, ACTIVATION_PROBE, 8000);
    probes.push(probeFacts);
    if (!probeFacts.error && probeSufficient(probeFacts.result.value)) break;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  if (probeFacts.error) {
    return { error: { kind: "probe-failed", evidence: { targetId, activateResult: evidence.activateResult, probeError: probeFacts.error, probes } } };
  }
  evidence.probe = probeFacts.result.value;
  evidence.probeFacts = probeFacts;
  if (!probeSufficient(probeFacts.result.value)) {
    return { error: { kind: "inactive-evidence", evidence: { targetId, activateResult: evidence.activateResult, probe: probeFacts.result.value, probeFacts, probes } } };
  }
  evidence.at = Date.now();
  const token = { pipe, targetId, surface, evidence };
  Object.defineProperty(token, BRAND, { value: true, enumerable: false, writable: false, configurable: false });
  return Object.freeze(token);
}

export async function activateSurface(pipe, match = null, { ttlMs = DEFAULT_TTL_MS, surface = "document", probeTimeoutMs = 10000 } = {}) {
  if (!pipe || typeof pipe.browser !== "function" || typeof pipe.evaluate !== "function") {
    throw new TypeError("activateSurface: pipe with browser/evaluate required");
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError("activateSurface: ttlMs must be finite and positive");
  }
  const found = await findPage(pipe, match);
  if (found.error) return { error: found.error };
  if (!found.target) {
    return { error: { kind: "no-target", evidence: { match: String(match), pages: found.pages.map((p) => ({ targetId: p.targetId, type: p.type, url: p.url })) } } };
  }
  return mint(pipe, found.target.targetId, surface, ttlMs, probeTimeoutMs);
}

export async function revalidate(token, { ttlMs = DEFAULT_TTL_MS, probeTimeoutMs = 10000 } = {}) {
  assertActivation(token);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError("revalidate: ttlMs must be finite and positive");
  }
  return mint(token.pipe, token.targetId, token.surface, ttlMs, probeTimeoutMs);
}

export async function useActivation(token, { ttlMs = DEFAULT_TTL_MS, probeTimeoutMs = 10000 } = {}) {
  assertActivation(token);
  if (!activationExpired(token)) {
    return { pipe: token.pipe, targetId: token.targetId, surface: token.surface, token };
  }
  const fresh = await revalidate(token, { ttlMs, probeTimeoutMs });
  if (fresh.error) return { error: fresh.error };
  return { pipe: fresh.pipe, targetId: fresh.targetId, surface: fresh.surface, token: fresh };
}
