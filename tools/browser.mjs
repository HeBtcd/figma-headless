import { click, key, type } from "./input.mjs";
import { activateSurface, evalFacts, assertActivation } from "./activation.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function browserScore(url) {
  if (!url || !url.includes("figma.com/files/")) return 99;
  if (url.includes("/files/feed")) return 5;
  if (url.includes("/files/team/")) return 0;
  if (url.includes("/files/drafts")) return 0;
  return 2;
}

export async function findFileBrowserTarget(pipe) {
  const facts = await pipe.listPages();
  if (!facts || facts.ok !== true || !Array.isArray(facts.pages)) {
    return { error: { kind: "transport", evidence: { step: "listPages", fact: facts ?? null } } };
  }
  return {
    target: facts.pages
      .filter((p) => p.type === "page" && p.url.includes("figma.com/files/"))
      .sort((a, b) => browserScore(a.url) - browserScore(b.url))[0] || null,
    pages: facts.pages,
  };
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
  let target = pages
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
      shellClick.facts = await evalFacts(pipe, `(()=>{ const b=document.getElementById('__FILE_BROWSER_TAB__'); if (!b) return 'no-tab-button'; b.click(); return 'clicked' })()`, 8000);
      await sleep(500);
    } catch (e) {
      shellClick.facts = { error: { kind: "transport", evidence: { message: String((e && e.message) || e) } } };
    }
  }
  let foundNow;
  try {
    foundNow = await findFileBrowserTarget(pipe);
  } catch (e) {
    return { error: { kind: "transport", evidence: { step: "findFileBrowserTarget", message: String((e && e.message) || e), shellClick } } };
  }
  if (foundNow.error) return { error: { kind: foundNow.error.kind, evidence: { ...foundNow.error.evidence, shellClick } } };
  const targetNow = foundNow.target;
  if (!targetNow) return { error: { kind: "target-disappeared", evidence: { shellClick } } };
  const minted = await activateSurface(pipe, targetNow.targetId, { surface: "browser", ttlMs });
  if (minted.error) return { error: { kind: minted.error.kind, evidence: { ...minted.error.evidence, shellClick } } };
  const token = minted;
  await pipe.cdp("Page.enable", {}, 8000).catch((e) => e);
  const deadline = Date.now() + timeoutMs;
  const probes = [];
  for (;;) {
    const facts = await evalFacts(pipe, BROWSER_PROBE_EXTRA, 8000);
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

export async function browserState(pipe) {
  return evalFacts(pipe, `(()=>{
    const st = window.store && window.store.getState && window.store.getState();
    if (!st) return null;
    const files = st.fileByKey ? Object.values(st.fileByKey).map((f) => ({
      key: f.key, name: f.name, created_at: f.created_at, updated_at: f.updated_at,
      touched_at: f.touched_at, folder_id: f.folder_id, deleted_at: f.deleted_at,
      trashed_at: f.trashed_at, editor_type: f.editor_type, team_id: f.team_id,
      creator_id: f.creator_id, url: f.url, edit_url: f.edit_url
    })) : null;
    return {
      user: st.user ? { id: st.user.id, drafts_folder_id: st.user.drafts_folder_id } : null,
      selectedView: st.selectedView ?? null,
      files,
      fileKeysByFolderId: st.fileKeysByFolderId ?? null
    };
  })()`, 10000);
}

export async function listFiles(pipe, { includeTrashed = false } = {}) {
  const st = await browserState(pipe);
  if (st.error) return { error: st.error };
  if (!st.result.value) return { error: { kind: "store-unavailable", evidence: { stateFacts: st } } };
  if (!Array.isArray(st.result.value.files)) return { error: { kind: "malformed-store", evidence: { stateFacts: st, files: st.result.value.files ?? null } } };
  return { files: st.result.value.files.filter((f) => includeTrashed || (!f.trashed_at && !f.deleted_at)), state: st.result.value, stateFacts: st };
}

export async function getFile(pipe, fileKey) {
  const r = await listFiles(pipe, { includeTrashed: true });
  if (r.error) return { error: r.error };
  return { file: r.files.find((f) => f.key === fileKey) || null };
}

export async function listDrafts(pipe) {
  const st = await browserState(pipe);
  if (st.error) return { error: st.error };
  if (!st.result.value || !st.result.value.user) return { error: { kind: "drafts-folder-unavailable", evidence: { stateFacts: st } } };
  if (!Array.isArray(st.result.value.files)) return { error: { kind: "malformed-store", evidence: { stateFacts: st, files: st.result.value.files ?? null } } };
  return { files: st.result.value.files.filter((f) => f.folder_id === st.result.value.user.drafts_folder_id && !f.trashed_at && !f.deleted_at) };
}

export async function listCards(pipe) {
  return evalFacts(pipe, `(()=>{
    const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();
    const findFile = (root) => {
      const seen = new Set();
      const walk = (v, depth) => {
        if (!v || typeof v !== "object" || depth > 7 || seen.has(v)) return null;
        seen.add(v);
        if (v.file && typeof v.file === "object" && typeof v.file.key === "string") return v.file;
        if (typeof v.key === "string" && typeof v.name === "string" && v.editor_type) return v;
        for (const x of Object.values(v)) {
          if (!x || typeof x !== "object") continue;
          const r = walk(x, depth + 1);
          if (r) return r;
        }
        return null;
      };
      for (const k of Object.keys(root)) {
        if (!k.startsWith("__reactProps$")) continue;
        const r = walk(root[k], 0);
        if (r) return r;
      }
      return null;
    };
    return [...document.querySelectorAll('[role=listitem][data-index]')].map((e) => {
      const r = e.getBoundingClientRect();
      const f = findFile(e);
      return {
        index: Number(e.getAttribute("data-index")),
        key: f && f.key,
        name: f && f.name,
        editor_type: f && f.editor_type,
        text: norm(e.innerText).slice(0, 160),
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        rect: { x: r.x, y: r.y, w: r.width, h: r.height }
      };
    });
  })()`, 10000);
}

async function waitFor(pipe, evalExpr, { timeoutMs = 10000, gapMs = 400, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await evalFacts(pipe, evalExpr, Math.min(8000, timeoutMs));
    if (!last.error && last.result.value) return { value: last.result.value, facts: last };
    await sleep(gapMs);
  }
  return { error: { kind: "timeout", evidence: { label, timeoutMs, last } } };
}

export async function waitForCard(pipe, fileKey, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 10000;
  const deadline = Date.now() + timeoutMs;
  let lastCount = null;
  while (Date.now() < deadline) {
    const cards = await listCards(pipe);
    if (!cards.error && Array.isArray(cards.result.value)) {
      lastCount = cards.result.value.length;
      const card = cards.result.value.find((c) => c.key === fileKey);
      if (card) return { card };
    }
    await sleep(opts.gapMs ?? 400);
  }
  return { error: { kind: "timeout", evidence: { label: "card " + fileKey, timeoutMs, lastCount } } };
}

export async function scrollCardIntoView(pipe, fileKey) {
  const cards = await listCards(pipe);
  if (cards.error) return { error: cards.error };
  if (!Array.isArray(cards.result.value)) return { error: { kind: "malformed-cards", evidence: { cardsFacts: cards } } };
  let card = cards.result.value.find((c) => c.key === fileKey) || null;
  if (!card) return { card: null };
  if (!Number.isInteger(card.index)) return { error: { kind: "card-index-missing", evidence: { card } } };
  await evalFacts(pipe, `(()=>{
    const e = document.querySelector('[role=listitem][data-index="${card.index}"]');
    if (!e) return null;
    e.scrollIntoView({ block: "center", inline: "center" });
    return true;
  })()`, 8000);
  await sleep(400);
  const after = await listCards(pipe);
  if (after.error) return { error: after.error };
  if (!Array.isArray(after.result.value)) return { error: { kind: "malformed-cards", evidence: { cardsFacts: after } } };
  card = after.result.value.find((c) => c.key === fileKey) || null;
  return { card };
}

export async function menuItems(pipe) {
  return evalFacts(pipe, `(()=>{
    const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();
    return [...document.querySelectorAll('[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio]')].map((e) => {
      const r = e.getBoundingClientRect();
      return { text: norm(e.innerText || e.getAttribute('aria-label') || ''), x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, disabled: e.getAttribute('aria-disabled') };
    }).filter((x) => x.w > 0 && x.h > 0);
  })()`, 8000);
}

async function clickExact(token, text, { selector = "button,[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio]", preferDialog = false, timeoutMs = 8000 } = {}) {
  assertActivation(token);
  if (typeof text !== "string" || !text) throw new TypeError("clickExact: text must be a non-empty string");
  const found = await waitFor(token.pipe, `(()=>{
    const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();
    const want = ${JSON.stringify(text)};
    const rows = [...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => {
      const r = e.getBoundingClientRect();
      const label = norm(e.innerText || e.getAttribute('aria-label') || '');
      const dialog = !!e.closest('[role=dialog]');
      return { label, x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, area: r.width * r.height, dialog, disabled: !!e.disabled || e.getAttribute('aria-disabled') === 'true' };
    }).filter((x) => x.label === want && x.w > 0 && x.h > 0 && !x.disabled);
    rows.sort((a, b) => (${preferDialog ? "b.dialog - a.dialog" : "0"} || a.area - b.area));
    return rows[0] || null;
  })()`, { timeoutMs, label: "control " + text });
  if (found.error) return { error: found.error };
  const results = await click(token, found.value.x, found.value.y);
  return { hit: found.value, results };
}

export async function clickTextAny(token, text, opts = {}) {
  return clickExact(token, text, { selector: "button,a,li,div,span", ...opts });
}

export async function clickMenuItem(token, text, opts = {}) {
  return clickExact(token, text, { selector: "[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio]", ...opts });
}

export async function clickButton(token, text, opts = {}) {
  return clickExact(token, text, { selector: "button", preferDialog: true, ...opts });
}

async function awaitHref(pipe, test, { timeoutMs = 10000, label }) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const facts = await evalFacts(pipe, `location.href`, 5000);
    if (!facts.error) {
      last = facts.result.value;
      if (typeof facts.result.value === "string" && test.test(facts.result.value)) return { url: facts.result.value, facts };
    }
    await sleep(400);
  }
  return { error: { kind: "timeout", evidence: { label, timeoutMs, lastHref: last } } };
}

export async function openDrafts(token, { timeoutMs = 10000 } = {}) {
  assertActivation(token);
  const clicked = await clickTextAny(token, "Drafts", { timeoutMs: 5000 });
  if (clicked.error) return { error: clicked.error };
  return awaitHref(token.pipe, /\/drafts/, { timeoutMs, label: "drafts navigation" });
}

export async function openRecents(token, { timeoutMs = 10000 } = {}) {
  assertActivation(token);
  const clicked = await clickTextAny(token, "Recents", { timeoutMs: 5000 });
  if (clicked.error) return { error: clicked.error };
  return awaitHref(token.pipe, /recently-viewed|recents-and-sharing/, { timeoutMs, label: "recents navigation" });
}

export async function openCardMenu(token, fileKey) {
  assertActivation(token);
  const scrolled = await scrollCardIntoView(token.pipe, fileKey);
  if (scrolled.error) return { error: scrolled.error };
  let card = scrolled.card;
  if (!card) {
    const waited = await waitForCard(token.pipe, fileKey, { timeoutMs: 5000 });
    if (waited.error) return { error: waited.error };
    card = waited.card;
  }
  const rightClick = await click(token, card.x, card.y, { button: "right" });
  if (rightClick.error) return { error: rightClick.error };
  const deadline = Date.now() + 5000;
  let count = 0;
  while (Date.now() < deadline) {
    const items = await menuItems(token.pipe);
    if (!items.error && Array.isArray(items.result.value) && items.result.value.length) {
      return { card, menuItemCount: items.result.value.length, itemsFacts: items };
    }
    await sleep(300);
  }
  return { error: { kind: "timeout", evidence: { label: "card context menu", lastCount: count } } };
}

export async function renameDoc(token, fileKey, newName, { timeoutMs = 12000 } = {}) {
  assertActivation(token);
  if (typeof newName !== "string" || !newName) throw new TypeError("renameDoc: newName must be a non-empty string");
  const beforeR = await getFile(token.pipe, fileKey);
  if (beforeR.error) return { error: beforeR.error };
  if (!beforeR.file) return { error: { kind: "file-not-found", evidence: { fileKey } } };
  const before = beforeR.file;
  const menu = await openCardMenu(token, fileKey);
  if (menu.error) return { error: menu.error };
  const mi = await clickMenuItem(token, "Rename");
  if (mi.error) return { error: mi.error };
  const inputWait = await waitFor(token.pipe, `(()=>document.activeElement && document.activeElement.tagName === 'INPUT' ? true : null)()`, { timeoutMs: 5000, label: "rename input" });
  if (inputWait.error) return { error: inputWait.error };
  const typed = await type(token, String(newName));
  if (typed.error) return { error: typed.error };
  const entered = await key(token, { key: "Enter" });
  if (entered.error) return { error: entered.error };
  const deadline = Date.now() + timeoutMs;
  let after = null;
  while (Date.now() < deadline) {
    const r = await getFile(token.pipe, fileKey);
    if (!r.error && r.file) {
      after = r.file;
      if (r.file.name === newName) return { before, after };
    }
    await sleep(500);
  }
  return { before, after };
}

export async function duplicateDoc(token, fileKey, { timeoutMs = 15000 } = {}) {
  assertActivation(token);
  const beforeR = await listFiles(token.pipe, { includeTrashed: true });
  if (beforeR.error) return { error: beforeR.error };
  const beforeKeys = new Set(beforeR.files.map((f) => f.key));
  const source = beforeR.files.find((f) => f.key === fileKey);
  if (!source) return { error: { kind: "file-not-found", evidence: { fileKey } } };
  const menu = await openCardMenu(token, fileKey);
  if (menu.error) return { error: menu.error };
  const mi = await clickMenuItem(token, "Duplicate");
  if (mi.error) return { error: mi.error };
  const deadline = Date.now() + timeoutMs;
  let created = null;
  while (Date.now() < deadline) {
    const r = await listFiles(token.pipe, { includeTrashed: true });
    if (!r.error) {
      created = r.files.filter((f) => !beforeKeys.has(f.key))[0] || null;
      if (created) return { source, created };
    }
    await sleep(600);
  }
  return { error: { kind: "timeout", evidence: { label: "duplicated file", timeoutMs, source } } };
}

export async function moveDoc(token, fileKey, destinationName = "Team project", { timeoutMs = 15000 } = {}) {
  assertActivation(token);
  const beforeR = await getFile(token.pipe, fileKey);
  if (beforeR.error) return { error: beforeR.error };
  if (!beforeR.file) return { error: { kind: "file-not-found", evidence: { fileKey } } };
  const before = beforeR.file;
  const menu = await openCardMenu(token, fileKey);
  if (menu.error) return { error: menu.error };
  const mi = await clickMenuItem(token, "Move file…");
  if (mi.error) return { error: mi.error };
  const dialogWait = await waitFor(token.pipe, `(()=>document.querySelector('[role=dialog]') && document.querySelector('[role=dialog]').innerText.includes('Move file') ? true : null)()`, { timeoutMs: 5000, label: "move dialog" });
  if (dialogWait.error) return { error: dialogWait.error };
  const dest = await clickTextAny(token, destinationName, { preferDialog: true, timeoutMs: 5000 });
  if (dest.error) return { error: dest.error };
  const btnWait = await waitFor(token.pipe, `(()=>{
    const d = document.querySelector('[role=dialog]');
    if (!d) return null;
    const b = [...d.querySelectorAll('button')].find((x) => String(x.innerText || '').replace(/\\s+/g, ' ').trim() === 'Move');
    return b && !b.disabled ? true : null;
  })()`, { timeoutMs: 5000, label: "enabled move button" });
  if (btnWait.error) return { error: btnWait.error };
  const moved = await clickButton(token, "Move");
  if (moved.error) return { error: moved.error };
  await sleep(1200);
  const upgradeFacts = await evalFacts(token.pipe, `(()=>{
    const ds = [...document.querySelectorAll('[role=dialog]')];
    const d = ds.find((x) => x.innerText.includes('Want to add this file to your team?') || x.innerText.includes('Upgrade to Professional'));
    return d ? d.innerText.replace(/\\s+/g, ' ').trim().slice(0, 700) : null;
  })()`, 8000);
  const upgradeDialog = upgradeFacts.error ? null : upgradeFacts.result.value;
  if (upgradeDialog) {
    await clickButton(token, "Close", { timeoutMs: 3000 });
    await sleep(400);
    await clickButton(token, "Cancel", { timeoutMs: 3000 });
    const afterR = await getFile(token.pipe, fileKey);
    return { before, after: afterR.error ? null : afterR.file, upgradeDialog };
  }
  const deadline = Date.now() + timeoutMs;
  let after = null;
  while (Date.now() < deadline) {
    const r = await getFile(token.pipe, fileKey);
    if (!r.error && r.file) {
      after = r.file;
      if (after.folder_id !== before.folder_id) return { before, after, upgradeDialog: null };
    }
    await sleep(800);
  }
  return { before, after, upgradeDialog: null };
}

export async function deleteDoc(token, fileKey, { timeoutMs = 15000 } = {}) {
  assertActivation(token);
  const beforeR = await getFile(token.pipe, fileKey);
  if (beforeR.error) return { error: beforeR.error };
  if (!beforeR.file) return { error: { kind: "file-not-found", evidence: { fileKey } } };
  const before = beforeR.file;
  if (before.trashed_at || before.deleted_at) return { before, after: before, card: null };
  const menu = await openCardMenu(token, fileKey);
  if (menu.error) return { error: menu.error };
  const mi = await clickMenuItem(token, "Move to trash");
  if (mi.error) return { error: mi.error };
  const dialogWait = await waitFor(token.pipe, `(()=>document.querySelector('[role=dialog]') && document.querySelector('[role=dialog]').innerText.includes('Move file to trash') ? true : null)()`, { timeoutMs: 5000, label: "trash confirmation" });
  if (dialogWait.error) return { error: dialogWait.error };
  const confirmed = await clickButton(token, "Move file to trash");
  if (confirmed.error) return { error: confirmed.error };
  const deadline = Date.now() + timeoutMs;
  let after = null;
  let card = null;
  while (Date.now() < deadline) {
    const r = await getFile(token.pipe, fileKey);
    const cards = await listCards(token.pipe);
    if (!r.error) after = r.file;
    if (!cards.error && Array.isArray(cards.result.value)) card = cards.result.value.find((c) => c.key === fileKey) || null;
    if (after && (after.trashed_at || after.deleted_at)) return { before, after, card };
    await sleep(600);
  }
  return { before, after, card };
}
