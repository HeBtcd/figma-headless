import { writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { openPipe, FIGMA_API_BOOTSTRAP, FIGMA_API_READY } from "./cdp-pipe.mjs";
import { parseArgs } from "./lib.mjs";
import { evalOrThrow, listPagesOrThrow, retargetOrThrow } from "./activation.mjs";

const { options } = parseArgs(process.argv.slice(2));
const outDir = options.out ? resolve(String(options.out)) : null;
const nodeId = options.node ? String(options.node) : null;
const scale = Number(options.scale || 1);
if (!outDir) {
  process.stderr.write("usage: node tools/capture-doc-cdp.mjs --out <dir> [--node <id>] [--scale N]\n");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

const localAppData = process.env.LOCALAPPDATA || "";
const appDir = readdirSync(join(localAppData, "Figma")).filter((d) => d.startsWith("app-")).sort().pop();
const exe = join(localAppData, "Figma", appDir, "Figma.exe");

const pipe = await openPipe({ exe, attachAttempts: 15, attachDelayMs: 1500 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let docUrl = null;
for (let i = 0; i < 30; i++) {
  const pages = await listPagesOrThrow(pipe).catch(() => []);
  const doc = pages.find((p) => p.url.includes("/design/"));
  if (doc) { docUrl = await retargetOrThrow(pipe, doc.targetId); break; }
  await sleep(2000);
}
if (!docUrl) { console.error("no /design/ editor page"); await pipe.close(); process.exit(3); }
console.error("doc:", docUrl);
await sleep(3000);

let ready = false;
for (let i = 0; i < 45 && !ready; i++) {
  try {
    const pages = await listPagesOrThrow(pipe);
    const doc = pages.find((p) => p.url.includes("/design/"));
    if (doc && pipe.targetUrl() !== doc.url) await retargetOrThrow(pipe, doc.targetId).catch(() => {});
    await evalOrThrow(pipe, FIGMA_API_BOOTSTRAP, 20000);
    ready = await evalOrThrow(pipe, FIGMA_API_READY, 10000);
  } catch {
    await sleep(2000);
  }
}
if (!ready) { console.error("api not ready"); await pipe.close(); process.exit(3); }

const job = `(async()=>{try{
  const f = window.__figmaPluginApi;
  await f.loadAllPagesAsync();
  const sel = ${JSON.stringify(nodeId)};
  const nodes = sel ? [await f.getNodeByIdAsync(sel)].filter(Boolean) : f.currentPage.children;
  const renders = [];
  for (const n of nodes) {
    const png = await n.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: ${scale} } });
    renders.push({ name: n.name, id: n.id, type: n.type, w: n.width, h: n.height, png_b64: f.base64Encode(png) });
  }
  return { ok: true, file: f.root.name, page: f.currentPage.name, renders };
}catch(e){return{ok:false,error:String(e&&e.stack||e)}}})()`;

const res = await evalOrThrow(pipe, job, 120000);
if (!res || !res.ok) { console.error("export failed:", res && res.error); await pipe.close(); process.exit(3); }
for (const r of res.renders) {
  const name = String(r.name || r.id).replace(/[^\w.-]+/g, "_");
  writeFileSync(join(outDir, `${name}.png`), Buffer.from(r.png_b64, "base64"));
  console.error(`wrote ${name}.png  ${r.type} ${r.w}x${r.h} (${r.id})`);
}
writeFileSync(join(outDir, "render-report.json"), JSON.stringify({ file: res.file, page: res.page, renders: res.renders.map(({ png_b64, ...r }) => r) }, null, 2) + "\n");
console.error("done");
await pipe.close();
process.exit(0);
