import { evalFacts, assertActivation } from "./activation.mjs";
import { key } from "./input.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function finitePositive(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be finite and positive, got ${value}`);
  return value;
}

function encodeNum(value, name) {
  finitePositive(value, name);
  return JSON.stringify(value);
}

export async function countChildren(pipe) {
  return evalFacts(pipe, `(()=>window.__figmaPluginApi.currentPage.children.length)()`, 15000);
}

export async function countByType(pipe, type) {
  if (typeof type !== "string" || !type) throw new TypeError("countByType: type must be a non-empty string");
  return evalFacts(pipe, `(()=>window.__figmaPluginApi.currentPage.findAll((n)=>n.type===${JSON.stringify(type)}).length)()`, 15000);
}

export async function listChildren(pipe) {
  return evalFacts(pipe, `(()=>window.__figmaPluginApi.currentPage.children.map((n)=>({id:n.id,type:n.type,name:n.name})))()`, 15000);
}

export async function selectNodes(pipe, ids, { settleMs = 500 } = {}) {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw new TypeError("selectNodes: ids must be an array of strings");
  return evalFacts(pipe, `(async()=>{
    const figma = window.__figmaPluginApi;
    const nodes = [];
    const missing = [];
    for (const id of ${JSON.stringify(ids)}) {
      const n = figma.currentPage.findOne((x) => x.id === id);
      if (n) nodes.push(n); else missing.push(id);
    }
    figma.currentPage.selection = nodes;
    await new Promise((r) => setTimeout(r, ${encodeNum(settleMs, "selectNodes settleMs")}));
    return { selected: figma.currentPage.selection.map((n) => n.id), missing };
  })()`, 20000);
}

export async function selectAllChildren(pipe, { settleMs = 500 } = {}) {
  return evalFacts(pipe, `(async()=>{
    const figma = window.__figmaPluginApi;
    figma.currentPage.selection = [...figma.currentPage.children];
    await new Promise((r) => setTimeout(r, ${encodeNum(settleMs, "selectAllChildren settleMs")}));
    return { selected: figma.currentPage.selection.map((n) => n.id) };
  })()`, 20000);
}

const countFor = async (pipe, type) => (type ? countByType(pipe, type) : countChildren(pipe));

export async function duplicateInPlace(pipe, actions, { type = null, settleMs = 1500, postMs = 1200 } = {}) {
  finitePositive(postMs, "duplicateInPlace postMs");
  const enabled = await actions.isEnabled("duplicate-in-place");
  const before = await countFor(pipe, type);
  const fire = await actions.fire("duplicate-in-place", null, settleMs);
  await sleep(postMs);
  const after = await countFor(pipe, type);
  return { enabled, before, after, fire };
}

export async function copySelection(pipe, actions, { settleMs = 2000 } = {}) {
  const enabled = await actions.isEnabled("copy");
  const selected = await evalFacts(pipe, `(()=>window.__figmaPluginApi.currentPage.selection.map((n)=>n.id))()`, 15000);
  const fire = await actions.fire("copy", null, settleMs);
  return { enabled, selected, fire };
}

export async function pasteHere(pipe, actions, { type = null, settleMs = 2500, postMs = 1500 } = {}) {
  finitePositive(postMs, "pasteHere postMs");
  const enabled = await actions.isEnabled("paste");
  const before = await countFor(pipe, type);
  const fire = await actions.fire("paste", null, settleMs);
  await sleep(postMs);
  const after = await countFor(pipe, type);
  const ids = type
    ? await evalFacts(pipe, `(()=>window.__figmaPluginApi.currentPage.findAll((n)=>n.type===${JSON.stringify(type)}).map((n)=>n.id))()`, 15000)
    : await evalFacts(pipe, `(()=>window.__figmaPluginApi.currentPage.children.map((n)=>n.id))()`, 15000);
  return { enabled, before, after, ids, fire };
}

export async function cloneNode(pipe, id) {
  if (typeof id !== "string" || !id) throw new TypeError("cloneNode: id must be a non-empty string");
  return evalFacts(pipe, `(async()=>{
    const figma = window.__figmaPluginApi;
    const n = figma.currentPage.findOne((x) => x.id === ${JSON.stringify(id)});
    if (!n) return { found: false, threw: null, id: null };
    try { const c = n.clone(); return { found: true, threw: null, id: c.id }; }
    catch (e) { return { found: true, threw: String(e && e.message || e), id: null }; }
  })()`, 20000);
}

export async function copySelectionKeyboard(token, { postMs = 1500 } = {}) {
  assertActivation(token);
  finitePositive(postMs, "copySelectionKeyboard postMs");
  const selected = await evalFacts(token.pipe, `(()=>window.__figmaPluginApi.currentPage.selection.map((n)=>n.id))()`, 15000);
  const chord = await key(token, { key: "c", ctrl: true });
  await sleep(postMs);
  return { selected, chord };
}

export async function pasteKeyboard(token, { type = null, postMs = 2500 } = {}) {
  assertActivation(token);
  finitePositive(postMs, "pasteKeyboard postMs");
  const before = await countFor(token.pipe, type);
  const chord = await key(token, { key: "v", ctrl: true });
  await sleep(postMs);
  const after = await countFor(token.pipe, type);
  const ids = type
    ? await evalFacts(token.pipe, `(()=>window.__figmaPluginApi.currentPage.findAll((n)=>n.type===${JSON.stringify(type)}).map((n)=>n.id))()`, 15000)
    : await evalFacts(token.pipe, `(()=>window.__figmaPluginApi.currentPage.children.map((n)=>n.id))()`, 15000);
  return { before, after, ids, chord };
}
