
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openFigma, FIGMA_API_BOOTSTRAP, FIGMA_API_READY } from "./cdp-pipe.mjs";
import { documentTabs, findDocumentTab } from "./document-tab.mjs";
import { parseArgs } from "./lib.mjs";
import { evalOrThrow, retargetOrThrow } from "./activation.mjs";

const { options } = parseArgs(process.argv.slice(2));

const url = options.url ? String(options.url) : null;
const jobFile = options.job ? resolve(String(options.job)) : null;
const out = options.out ? resolve(String(options.out)) : null;
const timeoutSec = options.timeout ? Number(options.timeout) : 600;
const graceSec = options.grace !== undefined ? Number(options.grace) : 12;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const localAppData = process.env.LOCALAPPDATA || "";

if (!url || !out) {
  process.stderr.write(
    "usage: node tools/drive.mjs --url <figma-url> [--job <bundle.js>] --out <file> [--exe <Figma.exe>] [--timeout 600]\n"
  );
  process.exit(2);
}
if (jobFile && !existsSync(jobFile)) {
  process.stderr.write(`drive: job bundle not found: ${jobFile}\n`);
  process.exit(3);
}

function newestVersioned(dir, prefix) {
  if (!existsSync(dir)) return null;
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return entries.length ? join(dir, entries[0]) : null;
}

const exe = options.exe
  ? resolve(String(options.exe))
  : (() => {
      const appDir = newestVersioned(join(localAppData, "Figma"), "app-");
      const candidate = appDir && join(appDir, "Figma.exe");
      return candidate && existsSync(candidate) ? candidate : null;
    })();

if (!exe) {
  process.stderr.write("drive: Figma.exe not found under %LOCALAPPDATA%\\Figma\\app-* — pass --exe\n");
  process.exit(3);
}

const deepLink = (() => {
  const m = /^https:\/\/(?:www\.)?figma\.com\/(.+)$/.exec(url);
  return m ? `figma://${m[1]}` : url;
})();

const SMOKE_JOB = `
  await figma.loadAllPagesAsync();
  const pages = figma.root.children.map(p => ({ id: p.id, name: p.children.length }));
  return { file: figma.root.name, pages };
`;

try {
  const pipe = await openFigma({
    exe,
    url: deepLink,
    ...(options.port ? { port: Number(options.port) } : {}),
    attachOnly: Boolean(options.attach),
    takeOver: Boolean(options.takeover),
    forcePipe: Boolean(options.ephemeral),
  });

  const wantKey = options.url ? (String(options.url).match(/\/(?:design|file)\/([a-zA-Z0-9]+)/) || [])[1] : null;
  let verdict = null;
  let ready = false;
  for (let i = 0; i < 45 && !ready; i++) {
    try {
      const doc = wantKey ? await findDocumentTab(pipe, wantKey) : (await documentTabs(pipe))[0];
      if (!doc) throw new Error(wantKey ? `no editor target for ${wantKey} yet` : "no editor target yet");
      if (pipe.targetUrl() !== doc.url) await retargetOrThrow(pipe, doc.targetId).catch(() => {});
      verdict = await evalOrThrow(pipe, FIGMA_API_BOOTSTRAP, 20000);
      ready = await evalOrThrow(pipe, FIGMA_API_READY, 10000);
    } catch (e) {
      verdict = String(e && e.message || e);
      await sleep(2000);
    }
  }
  if (!ready) {
    process.stderr.write(`drive: plugin API not ready (bootstrap said '${verdict}')\n`);
    await pipe.close();
    process.exit(3);
  }
  process.stderr.write(`drive: attached to ${pipe.targetUrl()} (${pipe.mode?.() || "pipe"}, api ${verdict})\n`);

    const payloadPrefix = options.payload
    ? `window.__rtPayload = ${readFileSync(resolve(String(options.payload)), "utf8")};\n`
    : "";
  const source = jobFile
    ? `${payloadPrefix}${readFileSync(jobFile, "utf8")}\n;__rtJob(window.__figmaPluginApi)`
    : `(async function(figma){${SMOKE_JOB}})(window.__figmaPluginApi)`;

  const value = await evalOrThrow(pipe, source, timeoutSec * 1000);
  writeFileSync(out, JSON.stringify({ ok: true, fileKey: pipe.fileKey(), url: pipe.targetUrl(), mode: pipe.mode?.() || "pipe", value }, null, 2) + "\n");
  process.stdout.write(`${out}\n`);
  const effectiveGraceSec = pipe.mode?.() === "daemon" && options.grace === undefined ? 0 : graceSec;
  if (effectiveGraceSec > 0) {
    process.stderr.write(`drive: grace ${effectiveGraceSec}s for cloud sync`);
    await sleep(effectiveGraceSec * 1000);
  }
  await pipe.close();
} catch (e) {
  process.stderr.write(`drive: ${e.message}\n`);
  process.exit(3);
}
