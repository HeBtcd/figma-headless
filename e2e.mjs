import { findFigmaExe, newDoc, bootApi, awaitWritable, setupActions, sleep, evalFacts } from "./tools/verbs.mjs";

const WIDTH = 137;
const HEIGHT = 83;
const FILL = { r: 0.25, g: 0.5, b: 0.75 };
const NAME = `e2e-oracle-${Date.now()}`;
const q = (v) => JSON.stringify(v);
const caps = {};
let pipe = null;
let tab = null;
let docKey = null;
let nodeId = null;
let failures = 0;

const errText = (e) => String((e && e.message) || e).replace(/\s+/g, " ").slice(0, 700);
const factText = (e) => JSON.stringify(e).replace(/\s+/g, " ").slice(0, 700);
const line = (status, stage, facts) => process.stdout.write(`${status} ${stage}${facts ? " " + facts : ""}\n`);
const pass = (stage, facts) => line("PASS", stage, facts);
const fail = (stage, e) => {
  failures += 1;
  process.exitCode = 1;
  line("FAIL", stage, typeof e === "string" ? e : errText(e));
};

async function leg(stage, needs, fn) {
  const missing = needs.filter((n) => !caps[n]);
  if (missing.length) {
    fail(stage, `not-run missing=${missing.join(",")}`);
    return false;
  }
  try {
    pass(stage, await fn());
    return true;
  } catch (e) {
    fail(stage, e);
    return false;
  }
}

function keyFrom(url) {
  const m = String(url || "").match(/\/(?:design|file)\/([A-Za-z0-9]{10,})/);
  return m ? m[1] : null;
}

async function waitDocTarget(maxMs = 45000) {
  const end = Date.now() + maxMs;
  let last = "";
  while (Date.now() < end) {
    const pagesFact = await pipe.listPages().catch(() => ({ ok: false }));
    const pages = pagesFact && pagesFact.ok === true && Array.isArray(pagesFact.pages) ? pagesFact.pages : [];
    let t = pages.find((p) => tab && p.targetId === tab.targetId);
    if (!t && docKey) t = pages.find((p) => keyFrom(p.url) === docKey);
    if (t) {
      last = t.url;
      const key = keyFrom(t.url);
      if (key) return { ...t, key };
    }
    await sleep(1000);
  }
  throw new Error(`document key absent target=${tab && tab.targetId} last=${last}`);
}

function demand(facts, label) {
  if (!facts || facts.error) throw new Error(`${label}: ${factText(facts && facts.error)}`);
  return facts.result.value;
}

async function freshApi() {
  await evalFacts(pipe, `(()=>{ try { delete window.__figmaPluginApi; } catch {}; return 1 })()`, 8000);
  const boot = await bootApi(pipe, { tries: 30, gapMs: 1000 });
  if (boot.ready.error || boot.ready.result.value !== true) {
    throw new Error(`fresh plugin api bootstrap failed ready=${factText(boot.ready.error || boot.ready.result.value)} bootstrap=${factText(boot.bootstrap && (boot.bootstrap.error || boot.bootstrap.result.value))}`);
  }
}

await leg("transport+open", [], async () => {
  const exe = findFigmaExe();
  if (!exe) throw new Error("Figma.exe not found");
  const opened = await newDoc({ exe });
  if (opened.error) throw new Error(`openDoc ${opened.error.kind}: ${factText(opened.error.evidence)}`);
  pipe = opened.pipe;
  tab = opened.tab;
  caps.transport = true;
  return `[weak:target-self-report] target=${tab.targetId} url=${tab.url}`;
});

await leg("writable", ["transport"], async () => {
  const r = await awaitWritable(pipe, { maxSec: 240, gapMs: 2000 });
  if (!r.probe || r.probe.error || r.probe.result.value !== "ok") {
    throw new Error(`write-probe absent after ${r.elapsedSec}s attempts=${r.attempts} probe=${factText(r.probe && (r.probe.error || r.probe.result.value))}`);
  }
  caps.writable = true;
  return `probe=create-append-remove-rectangle elapsedSec=${r.elapsedSec} attempts=${r.attempts}`;
});

await leg("write-then-reload", ["writable"], async () => {
  const before = await waitDocTarget();
  docKey = before.key;
  await evalFacts(pipe, `(()=>{ window.__e2eReloadSentinel = ${q(NAME)}; return 1 })()`, 8000);
  const wrote = demand(await evalFacts(pipe, `(async()=>{
    const figma = window.__figmaPluginApi;
    if (!figma) throw new Error("no plugin api");
    const n = figma.createRectangle();
    n.name = ${q(NAME)};
    n.resize(${WIDTH}, ${HEIGHT});
    n.fills = [{ type: "SOLID", color: { r: ${FILL.r}, g: ${FILL.g}, b: ${FILL.b} } }];
    figma.currentPage.appendChild(n);
    const f = n.fills && n.fills[0] && n.fills[0].color;
    return { id: n.id, type: n.type, name: n.name, width: n.width, height: n.height, r: f && f.r, g: f && f.g, b: f && f.b };
  })()`, 20000), "write eval");
  if (!wrote || !wrote.id) throw new Error(`write returned ${q(wrote)}`);
  nodeId = wrote.id;
  caps.node = true;
  await pipe.cdp("Page.enable", {}, 8000).catch((e) => e);
  await pipe.cdp("Page.reload", { ignoreCache: true }, 15000);
  await sleep(4000);
  const after = await waitDocTarget();
  const retargeted = await pipe.retarget(after.targetId);
  if (!retargeted || retargeted.ok !== true) throw new Error(`post-reload retarget failed ${factText(retargeted)}`);
  const boot = await bootApi(pipe, { tries: 40, gapMs: 1500 });
  if (boot.ready.error || boot.ready.result.value !== true) throw new Error(`post-reload bootstrap failed ready=${factText(boot.ready.error || boot.ready.result.value)}`);
  const reborn = demand(await evalFacts(pipe, `(()=>window.__e2eReloadSentinel === undefined)()`, 10000), "sentinel eval");
  const writableAgain = await awaitWritable(pipe, { maxSec: 240, gapMs: 2000 });
  if (!writableAgain.probe || writableAgain.probe.error || writableAgain.probe.result.value !== "ok") {
    throw new Error(`post-reload write-probe absent after ${writableAgain.elapsedSec}s probe=${factText(writableAgain.probe && (writableAgain.probe.error || writableAgain.probe.result.value))}`);
  }
  const read = demand(await evalFacts(pipe, `(async()=>{
    const figma = window.__figmaPluginApi;
    const n = await figma.getNodeByIdAsync(${q(nodeId)});
    if (!n) return { exists: false };
    const f = n.fills && n.fills[0] && n.fills[0].color;
    return { exists: true, id: n.id, type: n.type, name: n.name, width: n.width, height: n.height, r: f && f.r, g: f && f.g, b: f && f.b };
  })()`, 20000), "read eval");
  const problems = [];
  if (wrote.type !== "RECTANGLE") problems.push(`write-type=${wrote.type}`);
  if (wrote.name !== NAME) problems.push(`write-name=${wrote.name}`);
  if (wrote.width !== WIDTH || wrote.height !== HEIGHT) problems.push(`write-size=${wrote.width}x${wrote.height}`);
  if (wrote.r !== FILL.r || wrote.g !== FILL.g || wrote.b !== FILL.b) problems.push(`write-fill=${wrote.r},${wrote.g},${wrote.b}`);
  if (after.key !== docKey) problems.push(`key ${docKey}->${after.key}`);
  if (reborn !== true) problems.push("reload-sentinel-survived");
  if (!read.exists) problems.push(`node ${nodeId} absent after reload`);
  else {
    if (read.id !== nodeId) problems.push(`id ${nodeId}->${read.id}`);
    if (read.type !== "RECTANGLE") problems.push(`read-type=${read.type}`);
    if (read.name !== NAME) problems.push(`read-name=${read.name}`);
    if (read.width !== WIDTH || read.height !== HEIGHT) problems.push(`read-size=${read.width}x${read.height}`);
    if (read.r !== FILL.r || read.g !== FILL.g || read.b !== FILL.b) problems.push(`read-fill=${read.r},${read.g},${read.b}`);
  }
  if (problems.length) throw new Error(problems.join("; "));
  return `key=${docKey} id=${nodeId} reborn=yes rewritableSec=${writableAgain.elapsedSec} node=${read.width}x${read.height} fill=${read.r},${read.g},${read.b}`;
});

await leg("extract-read", ["node"], async () => {
  await freshApi();
  const tree = demand(await evalFacts(pipe, `(async()=>{
    const figma = window.__figmaPluginApi;
    const page = figma.currentPage;
    return {
      documentType: figma.root.type,
      pageCount: figma.root.children.length,
      pageId: page.id,
      pageType: page.type,
      childCount: page.children.length,
      children: page.children.map((n) => ({ id: n.id, type: n.type, name: n.name }))
    };
  })()`, 20000), "tree eval");
  const problems = [];
  if (tree.documentType !== "DOCUMENT") problems.push(`documentType=${tree.documentType}`);
  if (tree.pageType !== "PAGE") problems.push(`pageType=${tree.pageType}`);
  if (tree.pageCount !== 1) problems.push(`pageCount=${tree.pageCount}`);
  if (tree.childCount !== 1) problems.push(`childCount=${tree.childCount}`);
  if (!tree.children || tree.children.length !== 1) problems.push(`children=${q(tree.children)}`);
  else {
    const c = tree.children[0];
    if (c.id !== nodeId) problems.push(`child-id=${c.id}`);
    if (c.type !== "RECTANGLE") problems.push(`child-type=${c.type}`);
    if (c.name !== NAME) problems.push(`child-name=${c.name}`);
  }
  if (problems.length) throw new Error(problems.join("; "));
  return `freshVm=yes pages=${tree.pageCount} children=${tree.childCount} shape=${tree.children[0].type}:${tree.children[0].id}`;
});

await leg("export", ["node"], async () => {
  await freshApi();
  const fact = demand(await evalFacts(pipe, `(async()=>{
    const figma = window.__figmaPluginApi;
    const n = await figma.getNodeByIdAsync(${q(nodeId)});
    if (!n) return { exists: false };
    const raw = await n.exportAsync({ format: "PNG" });
    const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    let s = "";
    for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode(...u8.subarray(i, i + 32768));
    return { exists: true, byteLength: u8.length, b64: btoa(s) };
  })()`, 30000), "export eval");
  if (!fact.exists) throw new Error(`node ${nodeId} absent at export`);
  const bytes = Buffer.from(fact.b64, "base64");
  const magic = bytes.subarray(0, 8).toString("hex");
  const type = bytes.length > 16 ? bytes.toString("ascii", 12, 16) : "";
  const ihdrW = bytes.length > 24 ? bytes.readUInt32BE(16) : -1;
  const ihdrH = bytes.length > 24 ? bytes.readUInt32BE(20) : -1;
  const problems = [];
  if (bytes.length !== fact.byteLength) problems.push(`byteLength ${fact.byteLength}->${bytes.length}`);
  if (magic !== "89504e470d0a1a0a") problems.push(`magic=${magic}`);
  if (type !== "IHDR") problems.push(`chunk=${type}`);
  if (ihdrW !== WIDTH || ihdrH !== HEIGHT) problems.push(`ihdr=${ihdrW}x${ihdrH}`);
  if (problems.length) throw new Error(problems.join("; "));
  return `bytes=${bytes.length} magic=${magic} ihdr=${ihdrW}x${ihdrH}`;
});

await leg("action-leg", ["node"], async () => {
  await freshApi();
  const before = demand(await evalFacts(pipe, `(async()=>{
    const figma = window.__figmaPluginApi;
    const n = await figma.getNodeByIdAsync(${q(nodeId)});
    if (!n) return { exists: false, childCount: figma.currentPage.children.length, selection: [] };
    figma.currentPage.selection = [n];
    return { exists: true, childCount: figma.currentPage.children.length, selection: figma.currentPage.selection.map((x) => x.id) };
  })()`, 20000), "pre-action eval");
  if (!before.exists) throw new Error(`node ${nodeId} absent before action`);
  if (before.selection.length !== 1 || before.selection[0] !== nodeId) throw new Error(`selection=${q(before.selection)}`);
  const actions = await setupActions(pipe);
  if (actions.error) throw new Error(`setupActions ${factText(actions.error)}`);
  if (!(actions.count > 500)) throw new Error(`actionCount=${actions.count}`);
  const enabledFacts = await actions.isEnabled("duplicate-in-place");
  const enabled = enabledFacts.error ? `eval-error:${enabledFacts.error.kind}` : enabledFacts.result.value;
  const firedFacts = await actions.fire("duplicate-in-place", null, 1200);
  const fired = firedFacts.error ? null : firedFacts.result.value;
  const after = demand(await evalFacts(pipe, `(()=>{
    const figma = window.__figmaPluginApi;
    return { childCount: figma.currentPage.children.length, ids: figma.currentPage.children.map((n) => n.id) };
  })()`, 20000), "post-action eval");
  const delta = after.childCount - before.childCount;
  const problems = [];
  if (firedFacts.error) problems.push(`fire eval ${factText(firedFacts.error)}`);
  if (fired && fired.unregistered) problems.push("duplicate-in-place unregistered");
  if (fired && fired.threw) problems.push(`fire threw ${fired.threw}`);
  if (delta !== 1) problems.push(`childCount ${before.childCount}->${after.childCount} delta=${delta}`);
  if (problems.length) throw new Error(problems.join("; "));
  return `actions=${actions.count} enabled=${enabled} before=${before.childCount} after=${after.childCount} delta=${delta}`;
});

await leg("cleanup-grace", [], async () => {
  if (!pipe) return "grace=not-needed closed=no delete=no-delete-path";
  await sleep(12000);
  const closed = await pipe.close();
  pipe = null;
  return `sleptSec=12 closed=${closed && closed.ok === true ? "yes" : "fact:" + factText(closed)} delete=no-delete-path`;
});

if (failures) process.exit(1);
process.stdout.write("e2e PASS\n");
process.exit(0);
