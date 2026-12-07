import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs as nodeParseArgs } from "node:util";
import {
  openFigma,
  fileKeyFromUrl,
  findDefaultFigmaExe,
  toFigmaDeepLink,
  FIGMA_API_BOOTSTRAP,
  FIGMA_API_READY,
} from "./cdp-pipe.mjs";
import { documentTabs, findDocumentTab } from "./document-tab.mjs";
import { evalOrThrow, retargetOrThrow } from "./activation.mjs";

const SMOKE_JOB = `
  await figma.loadAllPagesAsync();
  const pages = figma.root.children.map(p => ({ id: p.id, name: p.name, children: p.children.length }));
  return { file: figma.root.name, pages };
`;

async function main() {
  const { values: options } = nodeParseArgs({
    args: process.argv.slice(2),
    strict: false,
    options: {
      url: { type: "string" },
      job: { type: "string" },
      out: { type: "string" },
      exe: { type: "string" },
      payload: { type: "string" },
      timeout: { type: "string" },
      grace: { type: "string" },
      port: { type: "string" },
      instance: { type: "string" },
      engine: { type: "string" },
      attach: { type: "boolean" },
      takeover: { type: "boolean" },
      ephemeral: { type: "boolean" },
    },
  });

  const url = options.url ? String(options.url) : null;
  const jobFile = options.job ? resolve(String(options.job)) : null;
  const out = options.out ? resolve(String(options.out)) : null;
  const timeoutSec = options.timeout ? Number(options.timeout) : 600;
  const graceSec = options.grace !== undefined ? Number(options.grace) : 12;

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

  const engine = options.engine ? String(options.engine) : "figma-desktop";
  const instanceId = options.instance ? String(options.instance) : (engine === "chromium" ? "chromium" : "default");
  const exe = options.exe ? resolve(String(options.exe)) : (engine === "figma-desktop" ? findDefaultFigmaExe() : undefined);
  if (engine === "figma-desktop" && !exe) {
    process.stderr.write("drive: Figma.exe not found; pass --exe\n");
    process.exit(3);
  }

  const deepLink = engine === "chromium" ? url : toFigmaDeepLink(url);

  try {
    const pipe = await openFigma({
      engine,
      instanceId,
      ...(exe ? { exe } : {}),
      url: deepLink,
      ...(options.port ? { port: Number(options.port) } : {}),
      attachOnly: Boolean(options.attach),
      takeOver: Boolean(options.takeover),
      forcePipe: Boolean(options.ephemeral),
    });

    const wantKey = fileKeyFromUrl(url);
    let verdict = null;
    let ready = false;
    for (let i = 0; i < 45 && !ready; i++) {
      try {
        const doc = wantKey ? await findDocumentTab(pipe, wantKey) : (await documentTabs(pipe))[0];
        if (!doc) throw new Error(wantKey ? `no editor target for ${wantKey} yet` : "no editor target yet");
        if (pipe.targetUrl() !== doc.url) {
          await pipe.cdp("Target.activateTarget", { targetId: doc.targetId }, 5000).catch(() => {});
          await retargetOrThrow(pipe, doc.targetId).catch(() => {});
          await pipe.cdp("Page.bringToFront", {}, 5000).catch(() => {});
        }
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
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  await main();
}
