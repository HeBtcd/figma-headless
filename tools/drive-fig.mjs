import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { resolve, join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { openPipe, FIGMA_API_BOOTSTRAP, FIGMA_API_READY } from "./cdp-pipe.mjs";
import { importFig } from "./import-fig.mjs";
import { documentTabs, findDocumentTab } from "./document-tab.mjs";
import { parseArgs } from "./lib.mjs";
import { evalOrThrow, listPagesOrThrow, retargetOrThrow } from "./activation.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { options } = parseArgs(process.argv.slice(2));
const figPath = options.fig ? resolve(String(options.fig)) : null;
const outDir = options.out ? resolve(String(options.out)) : null;
const jobFile = options.job ? resolve(String(options.job)) : null;
const timeoutSec = Number(options.timeout || 600);

const localAppData = process.env.LOCALAPPDATA || "";
const exe = options.exe
  ? resolve(String(options.exe))
  : (() => {
      const root = join(localAppData, "Figma");
      const dirs = existsSync(root) ? readdirSync(root).filter((d) => d.startsWith("app-"))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true })) : [];
      return dirs.map((d) => join(root, d, "Figma.exe")).find(existsSync) ?? null;
    })();

if (!figPath || !outDir) {
  process.stderr.write(
    "usage: node tools/drive-fig.mjs --fig <path.fig> [--job <bundle.js>] --out <dir> [--exe <Figma.exe>] [--timeout 600]\n"
  );
  process.exit(2);
}
if (!exe) {
  process.stderr.write("drive-fig: Figma.exe not found under %LOCALAPPDATA%\\Figma\\app-* — pass --exe\n");
  process.exit(3);
}
if (!existsSync(figPath)) {
  process.stderr.write(`drive-fig: ${figPath} does not exist\n`);
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = Date.now() + timeoutSec * 1000;
const fail = (msg) => { process.stderr.write(`drive-fig: ${msg}\n`); process.exit(3); };

const DEFAULT_JOB = `(async function(figma){
  await figma.loadAllPagesAsync();
  const page = figma.currentPage;
  const renders = [];
  for (const node of page.children) {
    const png = await node.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 1 } });
    renders.push({ name: node.name, id: node.id, png_b64: figma.base64Encode(png) });
  }
  return { file: figma.root.name, page: page.name, renders };
})(window.__figmaPluginApi)`;

let pipe;
try {
  const wantUrl = options.url ? String(options.url) : null;
  const wantKey = options["file-key"]
    ? String(options["file-key"]).trim()
    : (wantUrl && (wantUrl.match(/\/(file|design)\/([a-zA-Z0-9]+)/) || [])[2]) || null;
  const wantTitle = options.title ? String(options.title) : basename(figPath).replace(/\.fig$/i, "");

  process.stderr.write(`drive-fig: spawn Figma.exe --remote-debugging-pipe${wantUrl ? " <url>" : ""}\n`);
  try {
    pipe = await openPipe({ exe, url: wantUrl, attachAttempts: 10, attachDelayMs: 1500 });
  } catch (e) {
    if (/pipe not connected|getVersion/.test(String(e))) {
      fail("spawned Figma exited — an instance is probably already running without the pipe; close Figma first");
    }
    throw e;
  }

  process.stderr.write(`drive-fig: attached to ${pipe.targetUrl()} (key ${pipe.fileKey()})\n`);

  let docUrl = pipe.targetUrl();
  if (wantUrl) {
    const wantRe = wantKey
      ? new RegExp(`/(design|file)/${wantKey}([?/]|$)`)
      : /figma\.com\/(design|file)\//;
    let mine = null;
    for (let i = 0; i < 60 && Date.now() < deadline; i++) {
      mine = (await listPagesOrThrow(pipe).catch(() => [])).find((p) => wantRe.test(p.url)) || null;
      if (mine) { docUrl = await retargetOrThrow(pipe, mine.targetId); break; }
      await sleep(2000);
    }
    if (!mine) fail(`no document tab matching ${wantKey || wantUrl} appeared`);
    if (wantKey && pipe.fileKey() !== wantKey)
      fail(`attached document ${pipe.fileKey()} is not the requested ${wantKey} — refusing to run the job`);
  } else {
    const attachExisting = options["attach-existing"] === true || !!wantKey;
    const mine = attachExisting
      ? (wantKey ? await findDocumentTab(pipe, wantKey) : (await documentTabs(pipe)).find((t) => t.title === wantTitle) ?? null)
      : null;
    if (mine) {
      process.stderr.write(`drive-fig: attaching to the already-open tab "${mine.title}"\n`);
      docUrl = await retargetOrThrow(pipe, mine.targetId);
    } else {
      process.stderr.write(`drive-fig: importing ${figPath} through the file browser\n`);
      const imported = await importFig(pipe, figPath, {
        into: options.into ? String(options.into) : null,
        timeoutMs: Math.max(30000, deadline - Date.now()),
      });
      if (imported.error) fail(`import failed ${imported.error.kind}: ${JSON.stringify(imported.error.evidence)}`);
      process.stderr.write(`drive-fig: imported into "${imported.into}" → ${imported.url}\n`);
      docUrl = imported.url;
    }
  }
  process.stderr.write(`drive-fig: document page ${docUrl}\n`);
  let ready = false;
  let lastErr = null;
  for (let i = 0; i < 60 && Date.now() < deadline; i++) {
    ready = (await evalOrThrow(pipe, FIGMA_API_READY, 20000).catch((e) => { lastErr = `ready-eval: ${e && e.message || e}`; return null; })) === true;
    if (ready) break;
    const boot = await evalOrThrow(pipe, FIGMA_API_BOOTSTRAP, 30000).catch((e) => { lastErr = `bootstrap: ${e && e.message || e}`; return null; });
    if (boot) process.stderr.write(`drive-fig: bootstrap → ${boot}\n`);
    ready = (await evalOrThrow(pipe, FIGMA_API_READY, 20000).catch(() => null)) === true;
    if (ready) break;
    await sleep(3000);
  }
  if (!ready) {
    const diag = await evalOrThrow(pipe, "String(window.__figmaApiDiag || 'none')", 15000).catch(() => "unavailable");
    fail(`plugin API did not become ready — last: ${lastErr}; diag: ${String(diag).slice(0, 600)}`);
  }

  const rootName = await evalOrThrow(pipe, "String(window.__figmaPluginApi.root.name)", 10000).catch(() => null);
  process.stderr.write(`drive-fig: attached document "${rootName}"\n`);

  const remaining = Math.max(30000, deadline - Date.now());
  const program = jobFile
    ? `(async()=>{${readFileSync(jobFile, "utf8")};try{return{ok:true,value:await globalThis.__rtJob(window.__figmaPluginApi)}}catch(e){return{ok:false,error:String(e&&e.stack||e)}}})()`
    : `(async()=>{try{return{ok:true,value:await(${DEFAULT_JOB})}}catch(e){return{ok:false,error:String(e&&e.stack||e)}}})()`;
  const value = await evalOrThrow(pipe, program, remaining);
  if (!value || !value.ok) fail(`job failed: ${value && value.error}`);

  if (!value.value || !Array.isArray(value.value.renders)) fail(`job malformed: renders missing or not an array`);
  for (const r of value.value.renders) {
    const name = String(r.name || r.id).replace(/[^\w.-]+/g, "_");
    writeFileSync(join(outDir, `${name}.png`), Buffer.from(r.png_b64, "base64"));
    process.stderr.write(`drive-fig: wrote ${name}.png (${r.id})\n`);
  }
  writeFileSync(join(outDir, "render-report.json"), JSON.stringify(value.value, null, 2) + "\n");
  process.stderr.write("drive-fig: done\n");
} catch (e) {
  fail(String(e && e.stack || e));
} finally {
  try { pipe && await pipe.close(); } catch {}
}
process.exit(0);
