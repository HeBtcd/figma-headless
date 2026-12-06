
import { fileKeyFromUrl } from "./cdp-pipe.mjs";

const EDITOR = /figma\.com\/(?:design|file|board)\/([a-zA-Z0-9]+)/;
const PLACEHOLDER = /figma\.com\/file\/([a-zA-Z0-9]+)\/?(?:[?#]|$)/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function fileKeyOf(url) {
  return fileKeyFromUrl(url);
}

export function isEditorTarget(target) {
  const url = target?.url ?? "";
  if (!EDITOR.test(url)) return false;
  if (PLACEHOLDER.test(url)) return false;
  return /figma\.com\/(?:design|board)\//.test(url) || /figma\.com\/file\/[a-zA-Z0-9]+\/.+/.test(url);
}

export async function documentTabs(pipe) {
  const pagesFact = await pipe.listPages().catch((e) => ({ ok: false, reason: "throw", error: String((e && e.message) || e) }));
  const pages = (pagesFact && pagesFact.ok === true && Array.isArray(pagesFact.pages) ? pagesFact.pages : []).filter((p) => p.type === "page");
  const seen = new Set();
  const out = [];
  for (const p of pages) {
    if (!isEditorTarget(p)) continue;
    const key = fileKeyOf(p.url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, targetId: p.targetId, url: p.url, title: p.title });
  }
  return out;
}

export async function findDocumentTab(pipe, key) {
  return (await documentTabs(pipe)).find((t) => t.key === key) ?? null;
}

export async function awaitDocumentTab(pipe, key, { timeoutMs = 30000, delayMs = 1500 } = {}) {
  for (const until = Date.now() + timeoutMs; Date.now() < until; await sleep(delayMs)) {
    const tab = await findDocumentTab(pipe, key);
    if (tab) return tab;
  }
  return null;
}
