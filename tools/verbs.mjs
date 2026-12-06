import { openFigma, findDefaultFigmaExe, FIGMA_API_BOOTSTRAP, FIGMA_API_READY } from "./cdp-pipe.mjs";
import { evalFacts, evalOrThrow, listPagesOrThrow, retargetOrThrow } from "./activation.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export { evalFacts, evalOrThrow, listPagesOrThrow, retargetOrThrow };

function finitePositive(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be finite and positive, got ${value}`);
  return value;
}

export function findFigmaExe() {
  return findDefaultFigmaExe();
}

export async function openDoc({ exe = findFigmaExe(), key, kind = "design", settleMs = 1000, tabWaitMs = 60000, pollMs = 2000, persistent = false, forcePipe = false }) {
  if (typeof key !== "string" || !key) throw new TypeError("openDoc: key must be a non-empty string");
  finitePositive(tabWaitMs, "openDoc tabWaitMs");
  finitePositive(settleMs, "openDoc settleMs");
  finitePositive(pollMs, "openDoc pollMs");
  if (!exe) return { error: { kind: "no-exe", evidence: { platform: process.platform, searched: "FIGMA_EXE/FIGMA_EXECUTABLE or platform default" } } };
  let pipe;
  try {
    pipe = await openFigma({ exe, url: key === "new" ? null : `figma://${kind}/${key}`, settleMs, persistent, forcePipe });
  } catch (e) {
    return { error: { kind: "pipe-open-failed", evidence: { message: String((e && e.message) || e) } } };
  }
  const deadline = Date.now() + tabWaitMs;
  let tab = null;
  let lastError = null;
  const pagesSeen = [];
  const readPages = async () => {
    let pagesFact;
    try {
      pagesFact = await pipe.listPages();
    } catch (e) {
      lastError = String((e && e.message) || e);
      return [];
    }
    if (!pagesFact || pagesFact.ok !== true || !Array.isArray(pagesFact.pages)) {
      lastError = `listPages ${JSON.stringify(pagesFact ?? null)}`;
      return [];
    }
    lastError = null;
    pagesSeen.length = 0;
    for (const p of pagesFact.pages) pagesSeen.push(p.url);
    return pagesFact.pages;
  };
  if (key === "new") {
    let base = null;
    while (!base && Date.now() < deadline) {
      await sleep(pollMs);
      const pages = await readPages();
      base = pages.find((p) => p.url.includes("figma.com/files/")) ?? null;
    }
    if (!base) {
      try { await pipe.close(); } catch {}
      return { error: { kind: "browser-tab-not-found", evidence: { key, tabWaitMs, lastError, pagesSeen } } };
    }
    const priorTargetIds = new Set((await readPages()).map((p) => p.targetId));
    const retargetBase = await pipe.retarget(base.targetId);
    if (!retargetBase || retargetBase.ok !== true) {
      try { await pipe.close(); } catch {}
      return { error: { kind: "retarget-failed", evidence: { targetId: base.targetId, fact: retargetBase ?? null } } };
    }
    await pipe.cdp("Page.enable", {}, 8000);
    const nav = await pipe.cdp("Page.navigate", { url: "https://www.figma.com/design/new" }, 15000);
    if (!nav || nav.ok !== true) {
      try { await pipe.close(); } catch {}
      return { error: { kind: "navigate-failed", evidence: { targetId: base.targetId, fact: nav ?? null } } };
    }
    while (!tab && Date.now() < deadline) {
      await sleep(pollMs);
      const pages = await readPages();
      tab = pages.find((p) => (p.targetId === base.targetId || !priorTargetIds.has(p.targetId)) && /figma\.com\/(?:design|file)\/[a-zA-Z0-9]{10,}(?:[/?#]|$)/.test(p.url)) ?? null;
    }
  } else {
    while (!tab && Date.now() < deadline) {
      await sleep(pollMs);
      const pages = await readPages();
      tab = pages.find((p) => p.url.includes(key)) ?? null;
    }
  }
  if (!tab) {
    try { await pipe.close(); } catch {}
    return { error: { kind: "tab-not-found", evidence: { key, tabWaitMs, lastError, pagesSeen } } };
  }
  let retargeted;
  try {
    retargeted = await pipe.retarget(tab.targetId);
  } catch (e) {
    try { await pipe.close(); } catch {}
    return { error: { kind: "retarget-failed", evidence: { targetId: tab.targetId, message: String((e && e.message) || e) } } };
  }
  if (!retargeted || retargeted.ok !== true) {
    try { await pipe.close(); } catch {}
    return { error: { kind: "retarget-failed", evidence: { targetId: tab.targetId, fact: retargeted ?? null } } };
  }
  const pageEnable = await pipe.cdp("Page.enable", {}, 8000).catch((e) => ({ ok: false, reason: "throw", error: String((e && e.message) || e) }));
  await pipe.cdp("Page.bringToFront", {}, 5000).catch(() => {});
  return { pipe, tab, pageEnable };
}

export async function newDoc(opts = {}) {
  return openDoc({ ...opts, key: "new", kind: "design" });
}

export async function bootApi(pipe, { tries = 40, gapMs = 2000 } = {}) {
  finitePositive(tries, "bootApi tries");
  finitePositive(gapMs, "bootApi gapMs");
  const t0 = Date.now();
  let bootstrap = null;
  let ready = null;
  let attempts = 0;
  for (let i = 0; i < tries; i++) {
    attempts = i + 1;
    bootstrap = await evalFacts(pipe, FIGMA_API_BOOTSTRAP, 20000);
    ready = await evalFacts(pipe, FIGMA_API_READY, 10000);
    if (!ready.error && ready.result.value === true) break;
    await sleep(gapMs);
  }
  return { attempts, elapsedMs: Date.now() - t0, bootstrap, ready };
}

const WRITABLE_PROBE = `(async()=>{
  const figma = window.__figmaPluginApi;
  if (!figma) return 'no-api';
  try {
    const r = figma.createRectangle();
    r.resize(10, 10);
    figma.currentPage.appendChild(r);
    r.remove();
    return 'ok';
  } catch (e) { return String(e && e.message || e); }
})()`;

export async function awaitWritable(pipe, { maxSec = 240, gapMs = 2000, onTick = null } = {}) {
  finitePositive(maxSec, "awaitWritable maxSec");
  finitePositive(gapMs, "awaitWritable gapMs");
  const t0 = Date.now();
  const probes = [];
  let probe = null;
  let attempts = 0;
  for (;;) {
    const elapsedSec = (Date.now() - t0) / 1000;
    if (elapsedSec >= maxSec) break;
    attempts += 1;
    await evalFacts(pipe, `(()=>{ try { delete window.__figmaPluginApi; } catch {}; return 1 })()`, 8000);
    await evalFacts(pipe, FIGMA_API_BOOTSTRAP, 20000);
    probe = await evalFacts(pipe, WRITABLE_PROBE, 15000);
    probes.push(probe);
    if (onTick) onTick(elapsedSec, probe.error ? probe.error : probe.result.value);
    if (!probe.error && probe.result.value === "ok") break;
    await sleep(gapMs);
  }
  return { elapsedSec: (Date.now() - t0) / 1000, attempts, probe, probes };
}

export const ACTION_SETUP_EVAL = `(async () => {
  if (window.__actCli2) return { actions: window.__actCli2.count, reused: true };
  const r = window.__webpackRequire__;
  if (!r || !r.m) throw new Error('no webpackRequire');
  const ids = Object.keys(r.m);
  const source = (id) => { try { return r.m[id].toString(); } catch { return ''; } };
  let registry = null;
  for (const id of ids.filter((i) => { const s = source(i); return s.includes('createRegisteredActionDefinition') && s.includes('reportUnregisteredTrigger'); })) {
    let mod; try { mod = r(id); } catch { continue; }
    for (const k of Object.keys(mod)) {
      if (typeof mod[k] !== 'function' || mod[k].length !== 0) continue;
      let v; try { v = mod[k](); } catch { continue; }
      if (v && typeof v.get === 'function' && typeof v.getAll === 'function' && typeof v.isEnabled === 'function') { registry = { reg: v }; break; }
    }
    if (registry) break;
  }
  if (!registry) throw new Error('action registry not found');
  let dispatch = null;
  for (const id of ids.filter((i) => source(i).includes('reportUnregisteredTrigger'))) {
    let mod; try { mod = r(id); } catch { continue; }
    for (const k of Object.keys(mod)) {
      const f = mod[k];
      if (typeof f !== 'function' || f.length !== 2 || !String(f).includes('reportUnregisteredTrigger')) continue;
      dispatch = f; break;
    }
    if (dispatch) break;
  }
  if (!dispatch) throw new Error('action dispatcher not found');
  const names = [];
  for (const key of registry.reg.getAll().keys()) names.push(String(key));
  window.__actCli2 = {
    count: names.length,
    names,
    fire: async (name, payload = null, settleMs = 700) => {
      if (!registry.reg.get(name)) return { unregistered: true };
      let ret, threw = null;
      try { ret = dispatch(name, payload); } catch (e) { threw = String(e && e.message || e); }
      await new Promise((res) => setTimeout(res, settleMs));
      let value = ret === undefined ? null : ret;
      try { value = JSON.parse(JSON.stringify(value)); } catch { value = null; }
      return { ret: value, threw };
    },
    isEnabled: (name) => registry.reg.isEnabled(name),
  };
  return { actions: names.length, reused: false };
})()`;

function encodeNum(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be finite, got ${value}`);
  return JSON.stringify(value);
}

export const ACTION_API_READY = `Boolean(window.__actCli2 && typeof window.__actCli2.fire === 'function')`;

export function selectPageExpression(pageName) {
  return `(async () => {
    const f = window.__figmaPluginApi;
    if (!f) throw new Error('plugin API not ready');
    await f.loadAllPagesAsync();
    const page = f.root.children.find((p) => p.name === ${JSON.stringify(pageName)});
    if (!page) {
      return { found: false, requested: ${JSON.stringify(pageName)}, available: f.root.children.map((p) => p.name) };
    }
    await f.setCurrentPageAsync(page);
    return { found: true, page: { id: page.id, name: page.name } };
  })()`;
}

export function fireActionExpression({ action, args = null, settleMs = 700 }) {
  return `(async () => await window.__actCli2.fire(${JSON.stringify(action)}, ${JSON.stringify(args)}, ${encodeNum(settleMs, "fire settleMs")}))()`;
}

export async function setupActions(pipe) {
  const r = await evalFacts(pipe, ACTION_SETUP_EVAL, 30000);
  if (r.error) return { error: r.error };
  if (!r.result.value || typeof r.result.value.actions !== "number") {
    return { error: { kind: "malformed-action-setup", evidence: { facts: r } } };
  }
  const evalIn = (body) => evalFacts(pipe, `(async()=>{ ${body} })()`, 20000);
  return {
    count: r.result.value.actions,
    reused: r.result.value.reused,
    fire: (name, payload = null, settleMs = 700) => {
      if (typeof name !== "string" || !name) throw new TypeError("fire: name must be a non-empty string");
      return evalIn(`return await window.__actCli2.fire(${JSON.stringify(name)}, ${JSON.stringify(payload)}, ${encodeNum(settleMs, "fire settleMs")});`);
    },
    isEnabled: (name) => {
      if (typeof name !== "string" || !name) throw new TypeError("isEnabled: name must be a non-empty string");
      return evalIn(`return window.__actCli2.isEnabled(${JSON.stringify(name)});`);
    },
    names: () => evalIn(`return window.__actCli2.names;`),
  };
}
