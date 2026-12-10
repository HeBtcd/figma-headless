import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs as nodeParseArgs } from "node:util";
import { openFigma, fileKeyFromUrl, findDefaultFigmaExe } from "./cdp-pipe.mjs";
import { awaitDocumentTab, fileKeyOf } from "./document-tab.mjs";
import { activateSurface, evalFacts, assertActivation, cdpOrThrow } from "./activation.mjs";
import { NAVIGATE_MS, POLL_GAP_MS, PROBE_FAST_MS, SETUP_EVAL_MS } from "./timing.mjs";

const BROWSER = /figma\.com\/files\//;

function browserScore(url) {
  if (!url || !url.includes("figma.com/files/")) return 99;
  if (url.includes("/files/feed")) return 5;
  if (url.includes("/files/team/")) return 0;
  if (url.includes("/files/drafts")) return 0;
  return 2;
}

const BROWSER_PROBE_EXTRA = `(()=>({
  ready: document.readyState,
  store: !!window.store,
  body: document.body ? document.body.className : null
}))()`;

export async function activateFileBrowser(pipe, { timeoutMs = 15000, ttlMs = 30000 } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError("activateFileBrowser: timeoutMs must be finite and positive");
  let pagesFact;
  try {
    pagesFact = await pipe.listPages();
  } catch (e) {
    return { error: { kind: "transport", evidence: { step: "listPages", message: String((e && e.message) || e) } } };
  }
  if (!pagesFact || pagesFact.ok !== true || !Array.isArray(pagesFact.pages)) {
    return { error: { kind: "transport", evidence: { step: "listPages", fact: pagesFact ?? null } } };
  }
  const pages = pagesFact.pages;
  const shell = pages.find((p) => p.type === "page" && p.url.includes("/shell.html"));
  const target = pages
    .filter((p) => p.type === "page" && p.url.includes("figma.com/files/"))
    .sort((a, b) => browserScore(a.url) - browserScore(b.url))[0] || null;
  if (!target) {
    return { error: { kind: "no-target", evidence: { pages: pages.map((p) => ({ targetId: p.targetId, type: p.type, url: p.url })) } } };
  }
  const shellClick = { attempted: false, facts: null };
  if (shell) {
    shellClick.attempted = true;
    try {
      await pipe.retarget(shell.targetId);
      shellClick.facts = await evalFacts(pipe, `(()=>{ const b=document.getElementById('__FILE_BROWSER_TAB__'); if (!b) return 'no-tab-button'; b.click(); return 'clicked' })()`, PROBE_FAST_MS);
      await sleep(500);
    } catch (e) {
      shellClick.facts = { error: { kind: "transport", evidence: { message: String((e && e.message) || e) } } };
    }
  }
  let pagesNow;
  try {
    pagesNow = await pipe.listPages();
  } catch (e) {
    return { error: { kind: "transport", evidence: { step: "listPagesAfterShell", message: String((e && e.message) || e), shellClick } } };
  }
  const targetNow = (pagesNow?.pages || [])
    .filter((p) => p.type === "page" && p.url.includes("figma.com/files/"))
    .sort((a, b) => browserScore(a.url) - browserScore(b.url))[0] || null;
  if (!targetNow) return { error: { kind: "target-disappeared", evidence: { shellClick } } };
  const minted = await activateSurface(pipe, targetNow.targetId, { surface: "browser", ttlMs });
  if (minted.error) return { error: { kind: minted.error.kind, evidence: { ...minted.error.evidence, shellClick } } };
  const token = minted;
  await pipe.cdp("Page.enable", {}, PROBE_FAST_MS).catch((e) => e);
  const deadline = Date.now() + timeoutMs;
  const probes = [];
  for (;;) {
    const facts = await evalFacts(pipe, BROWSER_PROBE_EXTRA, PROBE_FAST_MS);
    probes.push(facts);
    if (!facts.error && facts.result.value && facts.result.value.store) {
      return { token, target: targetNow, storeProbe: facts.result.value, storeProbeFacts: facts, activation: token.evidence, shellClick };
    }
    if (Date.now() >= deadline) {
      return { error: { kind: "store-not-visible", evidence: { targetId: targetNow.targetId, timeoutMs, probes, activation: token.evidence } } };
    }
    await sleep(500);
  }
}

const stem = (figPath) => basename(figPath).replace(/\.fig$/i, "");

async function fileBrowser(pipe, into, deadline) {
  const attempts = [];
  for (; Date.now() < deadline; await sleep(POLL_GAP_MS)) {
    let pagesFact;
    try {
      pagesFact = await pipe.listPages();
    } catch (e) {
      attempts.push({ error: "listPages: " + String((e && e.message) || e) });
      continue;
    }
    if (!pagesFact || pagesFact.ok !== true || !Array.isArray(pagesFact.pages)) {
      attempts.push({ error: "listPages-fact", fact: pagesFact ?? null });
      continue;
    }
    const pages = pagesFact.pages;
    const page = pages.find((p) => BROWSER.test(p.url));
    if (!page) {
      attempts.push({ error: "no-browser-page", pages: pages.map((p) => p.url) });
      continue;
    }
    try {
      await pipe.browser("Target.activateTarget", { targetId: page.targetId }, 6000);
    } catch (e) {
      attempts.push({ error: "activateTarget: " + String((e && e.message) || e) });
      continue;
    }
    const activated = await activateFileBrowser(pipe);
    if (activated.error) {
      attempts.push({ error: "activateFileBrowser: " + activated.error.kind, evidence: activated.error.evidence });
      continue;
    }
    if (into && !(activated.activation.probe && activated.activation.probe.href.startsWith(into))) {
      try {
        await cdpOrThrow(pipe, "Page.navigate", { url: into }, NAVIGATE_MS);
      } catch (e) {
        attempts.push({ error: "navigate: " + String((e && e.message) || e) });
        continue;
      }
      const reactivated = await activateFileBrowser(pipe);
      if (reactivated.error) {
        attempts.push({ error: "reactivate: " + reactivated.error.kind, evidence: reactivated.error.evidence });
        continue;
      }
      return { token: reactivated.token, attempts };
    }
    return { token: activated.token, attempts };
  }
  return { error: { kind: "no-file-browser-surface", evidence: { attempts: attempts.slice(-6) } } };
}

const storeKeys = (pipe) => evalFacts(pipe, `(()=>{
  const st = window.store && window.store.getState && window.store.getState();
  return st && st.fileByKey ? Object.keys(st.fileByKey) : null;
})()`, PROBE_FAST_MS);

const storeFresh = (pipe, before) => evalFacts(pipe, `(()=>{
  const st = window.store && window.store.getState && window.store.getState();
  if (!st || !st.fileByKey) return null;
  return Object.values(st.fileByKey)
    .filter((f) => !${JSON.stringify(before)}.includes(f.key) && !f.trashed_at && !f.deleted_at)
    .map((f) => ({ key: f.key, name: f.name, url: f.url, edit_url: f.edit_url }));
})()`, PROBE_FAST_MS);

const listLinks = (pipe, title) => evalFacts(pipe, `(() => {
  const t = ${JSON.stringify(title)};
  return [...document.querySelectorAll('a[href*="/design/"],a[href*="/file/"]')]
    .map((a) => ({ name: (a.innerText || a.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' '), href: a.href }))
    .filter((l) => l.name.startsWith(t));
})()`, PROBE_FAST_MS);

const toasts = (pipe) => evalFacts(pipe, `(()=>[...document.querySelectorAll('[role=alert],[role=status],[role=dialog],[class*=toast],[class*=Toast]')]
  .map((e) => (e.innerText || '').trim().replace(/\\s+/g, ' ')).filter(Boolean))()`, PROBE_FAST_MS);

async function drop(token, figPath) {
  assertActivation(token);
  if (typeof figPath !== "string" || !figPath) throw new TypeError("drop: figPath must be a non-empty string");
  const dims = await evalFacts(token.pipe, "({ w: innerWidth, h: innerHeight })", PROBE_FAST_MS);
  if (dims.error) return { error: dims.error };
  if (!dims.result.value || !(dims.result.value.w > 0) || !(dims.result.value.h > 0)) {
    return { error: { kind: "zero-viewport", evidence: { dimsFacts: dims } } };
  }
  const x = dims.result.value.w / 2, y = dims.result.value.h / 2;
  const data = { items: [], files: [figPath], dragOperationsMask: 1 };
  const dispatched = [];
  for (const type of ["dragEnter", "dragOver", "drop"]) {
    let result;
    try {
      result = await token.pipe.cdp("Input.dispatchDragEvent", { type, x, y, data }, PROBE_FAST_MS);
    } catch (e) {
      return { error: { kind: "transport", evidence: { type, x, y, message: String((e && e.message) || e), dispatched } } };
    }
    dispatched.push({ type, result: result ?? null });
    if (!result || result.ok !== true) {
      return { error: { kind: "transport", evidence: { type, x, y, fact: result ?? null, dispatched } } };
    }
    await sleep(300);
  }
  return { x, y, dispatched };
}

async function documentName(pipe) {
  const titles = [];
  for (let i = 0; i < 30; i++) {
    const t = await evalFacts(pipe, "document.title", PROBE_FAST_MS);
    if (!t.error && typeof t.result.value === "string") {
      titles.push(t.result.value);
      if (!/^\s*figma\s*$/i.test(t.result.value)) {
        return { name: t.result.value.replace(/\s+[–-]\s+Figma\s*$/i, "").trim(), titles: titles.slice(-4) };
      }
    }
    await sleep(1000);
  }
  return { name: null, titles: titles.slice(-4) };
}

export async function importFig(pipe, figPath, { into = null, timeoutMs = 180000 } = {}) {
  if (typeof figPath !== "string" || !figPath) throw new TypeError("importFig: figPath must be a non-empty string");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError("importFig: timeoutMs must be finite and positive");
  const abs = resolve(figPath);
  if (!existsSync(abs)) return { error: { kind: "missing-file", evidence: { path: abs } } };
  const want = stem(abs);
  const deadline = Date.now() + timeoutMs;

  const browser = await fileBrowser(pipe, into, deadline);
  if (browser.error) return { error: browser.error };
  const token = browser.token;

  let keysBefore = [];
  let lastCount = -1, stableTicks = 0;
  const keySnapshots = [];
  for (let i = 0; i < 40 && Date.now() < deadline; i++) {
    const keys = await storeKeys(pipe);
    if (keys.error) {
      keySnapshots.push({ error: keys.error.kind });
    } else if (!Array.isArray(keys.result.value)) {
      keySnapshots.push({ error: "malformed-store-keys", value: keys.result.value ?? null });
    } else {
      keysBefore = keys.result.value;
      keySnapshots.push({ count: keysBefore.length });
      if (keysBefore.length === lastCount && keysBefore.length > 0) {
        stableTicks++;
        if (stableTicks >= 3) break;
      } else {
        stableTicks = 0;
        lastCount = keysBefore.length;
      }
    }
    await sleep(POLL_GAP_MS);
  }
  await sleep(POLL_GAP_MS);
  const linksBeforeFacts = await listLinks(pipe, want);
  if (linksBeforeFacts.error) return { error: { kind: "links-before-failed", evidence: linksBeforeFacts.error } };
  if (!Array.isArray(linksBeforeFacts.result.value)) return { error: { kind: "malformed-links", evidence: { linksBeforeFacts } } };
  const before = new Set(linksBeforeFacts.result.value.map((l) => l.href));
  const dropped = await drop(token, abs);
  if (dropped.error) return { error: { kind: "drop-failed", evidence: dropped.error } };

  let folder = null, done = false, link = null, lastToast = [], freshFile = null;
  const pollErrors = [];
  for (; Date.now() < deadline && !(done && (link || freshFile)); await sleep(POLL_GAP_MS)) {
    const toastFacts = await toasts(pipe);
    if (toastFacts.error) {
      pollErrors.push({ step: "toasts", kind: toastFacts.error.kind });
    } else if (!Array.isArray(toastFacts.result.value)) {
      pollErrors.push({ step: "toasts", kind: "malformed-result", value: toastFacts.result.value ?? null });
    } else {
      lastToast = toastFacts.result.value;
      for (const t of lastToast) {
        const m = /Import(?:ing|ed) to (.+?) (?:Loading|\S+\.fig)/.exec(t);
        if (m) folder = m[1].trim();
        if (/Imported to .*\bDone\b/.test(t)) done = true;
        if (/fail|error|couldn.t|unable/i.test(t) && /import/i.test(t)) {
          return { error: { kind: "figma-reported-failure", evidence: { toast: t, allToasts: lastToast, drop: { x: dropped.x, y: dropped.y } } } };
        }
      }
    }
    const freshFacts = await storeFresh(pipe, keysBefore);
    if (freshFacts.error) {
      pollErrors.push({ step: "storeFresh", kind: freshFacts.error.kind });
    } else if (!Array.isArray(freshFacts.result.value)) {
      pollErrors.push({ step: "storeFresh", kind: "malformed-result", value: freshFacts.result.value ?? null });
    } else {
      const fresh = freshFacts.result.value.filter((f) => !before.has(f.url) && !before.has(f.edit_url));
      freshFile = fresh.find((f) => typeof f.name === "string" && f.name.startsWith(want)) ?? (fresh.length === 1 ? fresh[0] : null);
      if (freshFile) done = true;
    }
    const linkFacts = await listLinks(pipe, want);
    if (linkFacts.error) {
      pollErrors.push({ step: "listLinks", kind: linkFacts.error.kind });
    } else if (!Array.isArray(linkFacts.result.value)) {
      pollErrors.push({ step: "listLinks", kind: "malformed-result", value: linkFacts.result.value ?? null });
    } else {
      link = linkFacts.result.value.find((l) => !before.has(l.href)) ?? null;
      if (link) done = true;
    }
  }
  if (!freshFile && !link) {
    return { error: { kind: "no-imported-file", evidence: { lastToast, keysBeforeCount: keysBefore.length, keySnapshots: keySnapshots.slice(-4), pollErrors: pollErrors.slice(-6), drop: { x: dropped.x, y: dropped.y } } } };
  }

  const href = link ? link.href : (freshFile.edit_url || freshFile.url || `https://www.figma.com/design/${freshFile.key}`);
  try {
    await cdpOrThrow(pipe, "Page.navigate", { url: href }, NAVIGATE_MS);
  } catch (e) {
    return { error: { kind: "navigate-failed", evidence: { href, message: String((e && e.message) || e) } } };
  }
  const key = fileKeyOf(href) || (freshFile && freshFile.key);
  const tab = await awaitDocumentTab(pipe, key, { timeoutMs: Math.max(SETUP_EVAL_MS, deadline - Date.now()) });
  if (!tab) return { error: { kind: "editor-tab-absent", evidence: { href, key } } };
  let retargeted;
  try {
    retargeted = await pipe.retarget(tab.targetId);
  } catch (e) {
    return { error: { kind: "retarget-failed", evidence: { targetId: tab.targetId, message: String((e && e.message) || e) } } };
  }
  if (!retargeted || retargeted.ok !== true) {
    return { error: { kind: "retarget-failed", evidence: { targetId: tab.targetId, fact: retargeted ?? null } } };
  }
  const docName = await documentName(pipe);
  return { url: retargeted.url, fileKey: key, into: folder, name: docName.name, importedName: freshFile ? freshFile.name : null, titles: docName.titles };
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const { values: options } = nodeParseArgs({ args: process.argv.slice(2), strict: false });
  if (!options.fig) {
    process.stderr.write("usage: node tools/import-fig.mjs --fig <path.fig> [--into <figma.com/files/… url>] [--exe <Figma.exe>] [--timeout 180]\n");
    process.exit(2);
  }
  const exe = options.exe ? resolve(String(options.exe)) : findDefaultFigmaExe();
  if (!exe) { process.stderr.write("import-fig: Figma.exe not found — pass --exe\n"); process.exit(3); }
  let pipe;
  try {
    pipe = await openFigma({ exe });
    const r = await importFig(pipe, String(options.fig), {
      into: options.into ? String(options.into) : null,
      timeoutMs: Number(options.timeout || 180) * 1000,
    });
    if (r.error) {
      process.stderr.write(JSON.stringify(r.error) + "\n");
      process.exitCode = 3;
    } else {
      process.stdout.write(JSON.stringify(r) + "\n");
    }
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 3;
  } finally {
    try { pipe && await pipe.close(); } catch {}
  }
}
