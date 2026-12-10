import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs as nodeParseArgs } from "node:util";
import { openFigma, fileKeyFromUrl, findDefaultFigmaExe, toFigmaDeepLink, FIGMA_API_BOOTSTRAP, FIGMA_API_READY } from "./cdp-pipe.mjs";
import { findDocumentTab } from "./document-tab.mjs";
import { ACTION_SETUP_EVAL, ACTION_API_READY, fireActionExpression, selectPageExpression } from "./verbs.mjs";
import { evalOrThrow, retargetOrThrow, activateSurface, cdpOrThrow } from "./activation.mjs";
import { drag as dragVerb } from "./input.mjs";
import { BOOTSTRAP_EVAL_MS, DEFAULT_EVAL_MS, HEAVY_EVAL_MS, LOCK_TICK_MS, POLL_GAP_MS, PROBE_FAST_MS, READY_EVAL_MS, SETUP_EVAL_MS } from "./timing.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const note = (msg) => process.stderr.write(`act: ${msg}\n`);

const SCREENSHOT_READY = `(() => {
  if (!document.body) return false;
  if (document.querySelector('[class*="progressBarCoverShowUI"]')) return false;
  return document.querySelectorAll('canvas').length > 0 && (document.body.innerText || '').length > 0;
})()`;

function usage() {
  process.stderr.write(
    "usage: node tools/act.mjs --url <figma-url> (--action <name> [--args '<json>'] | --actions '<json-array>')\n" +
      "                             [--page <name>] [--out <file>] [--screenshot <png>] [--settle <ms>]\n" +
      "                             [--then '<js>'] [--files '<json-array>'] [--drop '<json-array>' [--at '<x,y>']]\n" +
      "                             [--drag '<x1,y1,x2,y2>'] [--download-dir <path>] [--exe <Figma.exe>]\n"
  );
}

export function resolveDownloadDirOption(options) {
  const raw = options?.['download-dir'] ?? options?.downloadDir;
  return raw ? resolve(String(raw)) : null;
}

async function main() {
  const { values: options } = nodeParseArgs({ args: process.argv.slice(2), strict: false });

  const url = options.url ? String(options.url) : null;
  const out = options.out ? resolve(String(options.out)) : null;
  const shotPath = options.screenshot ? resolve(String(options.screenshot)) : null;
  const settleMs = options.settle !== undefined ? Number(options.settle) : 700;
  const pageName = typeof options.page === "string" ? options.page : null;
  const downloadDir = resolveDownloadDirOption(options);

  const jsonArrayOpt = (name) => {
    if (options[name] === undefined) return null;
    try {
      const v = JSON.parse(String(options[name]));
      if (!Array.isArray(v)) throw new Error(`--${name} must be a JSON array`);
      return v;
    } catch (e) {
      process.stderr.write(`act: ${e.message}\n`);
      process.exit(2);
    }
  };
  const chooserFiles = jsonArrayOpt("files");
  const dropFiles = jsonArrayOpt("drop");
  const dropAt = typeof options.at === "string" ? options.at.split(",").map(Number) : null;
  if (dropAt && (dropAt.length !== 2 || dropAt.some((n) => !Number.isFinite(n)))) {
    process.stderr.write("act: --at must be '<x>,<y>'\n");
    process.exit(2);
  }

  if (!url || (typeof options.action !== "string" && typeof options.actions !== "string")) {
    usage();
    process.exit(2);
  }
  if (options.action !== undefined && options.actions !== undefined) {
    process.stderr.write("act: --action and --actions are mutually exclusive\n");
    process.exit(2);
  }

  const fileKey = fileKeyFromUrl(url);
  if (!fileKey) {
    process.stderr.write(`act: not a Figma file url: ${url}\n`);
    process.exit(2);
  }

  let plan;
  try {
    if (typeof options.actions === "string") {
      const raw = JSON.parse(options.actions);
      if (!Array.isArray(raw) || raw.length === 0) throw new Error("--actions must be a non-empty JSON array");
      plan = raw.map((entry, i) => {
        if (typeof entry === "string") return { action: entry, args: null };
        if (!entry || typeof entry !== "object" || typeof entry.action !== "string") {
          throw new Error(`--actions[${i}] needs an "action" string`);
        }
        return { action: entry.action, args: entry.args === undefined ? null : entry.args };
      });
    } else {
      plan = [{ action: String(options.action), args: options.args === undefined ? null : JSON.parse(String(options.args)) }];
    }
  } catch (e) {
    process.stderr.write(`act: ${e.message}\n`);
    process.exit(2);
  }

  const lockModule = process.env.FIGMA_LOCK_MODULE || resolve(HERE, "figma-lock.mjs");
  if (!existsSync(lockModule)) {
    process.stderr.write(
      `act: single-instance lock not found at ${lockModule} — refusing to spawn Figma without it\n` +
        "     (set FIGMA_LOCK_MODULE to the path of figma-lock.mjs)\n"
    );
    process.exit(3);
  }
  const { withFigmaLock } = await import(pathToFileURL(lockModule).href);

  const exe = options.exe ? resolve(String(options.exe)) : findDefaultFigmaExe();
  if (!exe) {
    process.stderr.write("act: Figma.exe not found; pass --exe\n");
    process.exit(3);
  }

  const deepLink = toFigmaDeepLink(url);

  let outcome;
  let lockTicks = 0;
  const lockHeartbeat = setInterval(() => {
    lockTicks += 1;
    note(`waiting for the figma lock (${lockTicks * (LOCK_TICK_MS / 1000)}s)`);
  }, LOCK_TICK_MS);
  lockHeartbeat.unref();

  try {
    outcome = await withFigmaLock(
      async () => {
        clearInterval(lockHeartbeat);
        let pipe = null;
        try {
          pipe = await openFigma({ exe, url: deepLink });

          let ready = false;
          let verdict = null;
          for (let i = 0; i < 45 && !ready; i++) {
            try {
              const doc = await findDocumentTab(pipe, fileKey);
              if (!doc) throw new Error(`no editor target for ${fileKey} yet`);
              if (pipe.targetUrl() !== doc.url) await retargetOrThrow(pipe, doc.targetId).catch(() => {});
              verdict = await evalOrThrow(pipe, FIGMA_API_BOOTSTRAP, BOOTSTRAP_EVAL_MS);
              ready = await evalOrThrow(pipe, FIGMA_API_READY, READY_EVAL_MS);
            } catch (e) {
              verdict = String((e && e.message) || e);
              await sleep(POLL_GAP_MS);
            }
          }
          if (!ready) throw new Error(`plugin API not ready (bootstrap said '${verdict}')`);

          const apiSetup = await evalOrThrow(pipe, ACTION_SETUP_EVAL, SETUP_EVAL_MS);
          if (!(await evalOrThrow(pipe, ACTION_API_READY, READY_EVAL_MS))) throw new Error("action API setup did not stick");
          note(`channel ${pipe.targetUrl()} · ${apiSetup.actions} actions`);

          if (pageName) {
            const docNow = await evalOrThrow(pipe, selectPageExpression(pageName), SETUP_EVAL_MS);
            if (docNow && docNow.found === false) throw new Error(`page "${pageName}" not found`);
            note(`current page ${docNow.page ? docNow.page.name : "?"}`);
          }

          if (downloadDir) {
            mkdirSync(downloadDir, { recursive: true });
            await cdpOrThrow(pipe, "Page.enable", {}, PROBE_FAST_MS);
            await cdpOrThrow(pipe, "Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir }, PROBE_FAST_MS);
            note(`downloads → ${downloadDir}`);
          }

          const chooserEvents = [];
          if (chooserFiles) {
            const interceptor = await pipe.interceptFileChooser(async (p) => {
              chooserEvents.push({ mode: p.mode, hasBackendNode: !!p.backendNodeId });
              return chooserFiles;
            });
            if (!interceptor || interceptor.ok !== true) throw new Error(`file chooser interception failed: ${JSON.stringify(interceptor ?? null)}`);
            note(`file chooser → ${chooserFiles.length} file(s)`);
          }

          const runs = [];
          for (const run of plan) {
            const started = Date.now();
            const result = await evalOrThrow(pipe,
              fireActionExpression({ action: run.action, args: run.args, settleMs }),
              HEAVY_EVAL_MS
            );
            runs.push(result);
            note(
              `${run.action} → ret=${JSON.stringify(result.ret)} throws=${result.threw ? "yes" : "no"}` +
                `${result.unregistered ? " UNREGISTERED" : ""} (${Date.now() - started}ms)`
            );
            if (result.unregistered) throw new Error(`action "${run.action}" is not in the live registry`);
          }

          let dragResult;
          if (options.drag !== undefined) {
            const d = String(options.drag).split(",").map(Number);
            if (d.length !== 4 || d.some((n) => !Number.isFinite(n))) {
              process.stderr.write("act: --drag must be 'x1,y1,x2,y2'\n");
              process.exit(2);
            }
            const activation = await activateSurface(pipe, fileKey);
            if (activation.error) throw new Error(`drag activation failed: ${JSON.stringify(activation.error)}`);
            const dragged = await dragVerb(activation, d[0], d[1], d[2], d[3], { steps: 8, stepMs: 30 });
            if (dragged.error) throw new Error(`drag dispatch failed: ${JSON.stringify(dragged.error)}`);
            dragResult = { from: [d[0], d[1]], to: [d[2], d[3]], dispatched: dragged.dispatched.length };
            note(`drag ${d[0]},${d[1]} → ${d[2]},${d[3]}`);
          }

          let dropResult;
          if (dropFiles) {
            const at = dropAt || (await evalOrThrow(pipe,
              `(() => { const c = document.querySelector('canvas'); const r = c ? c.getBoundingClientRect() : null; return r ? [r.x + r.width/2, r.y + r.height/2] : [innerWidth/2, innerHeight/2]; })()`,
              10000
            ));
            const activation = await activateSurface(pipe, fileKey);
            if (activation.error) throw new Error(`drop activation failed: ${JSON.stringify(activation.error)}`);
            const dropped = await pipe.dropFiles(at[0], at[1], dropFiles);
            if (!dropped || dropped.ok !== true) throw new Error(`drop dispatch failed: ${JSON.stringify(dropped ?? null)}`);
            dropResult = { files: dropFiles, at };
            note(`drop ${dropFiles.length} file(s) @ ${at[0]},${at[1]}`);
          }

          let thenResult;
          if (typeof options.then === "string") {
            thenResult = await evalOrThrow(pipe, options.then, DEFAULT_EVAL_MS);
            note(`--then → ${JSON.stringify(thenResult)?.slice(0, 120)}`);
          }

          if (shotPath) {
            let stable = false;
            for (let i = 0; i < 20 && !stable; i++) {
              stable = await evalOrThrow(pipe, SCREENSHOT_READY, PROBE_FAST_MS);
              if (!stable) await sleep(500);
            }
            await pipe.pageEnable().catch(() => {});
            const shot = await pipe.screenshot();
            if (!shot || shot.ok !== true || typeof shot.data !== "string") throw new Error(`screenshot failed: ${JSON.stringify(shot ?? null)}`);
            mkdirSync(dirname(shotPath), { recursive: true });
            writeFileSync(shotPath, Buffer.from(shot.data, "base64"));
            note(`screenshot ${shotPath}${stable ? "" : " (loading cover still up)"}`);
          }

          return { runs, setup: apiSetup, thenResult, chooserEvents, dropResult, dragResult };
        } finally {
          if (pipe) await pipe.close();
        }
      },
      { label: "act-cli" }
    );
  } catch (e) {
    process.stderr.write(`act: ${(e && e.message) || e}\n`);
    process.exit(3);
  }

  const payload =
    outcome.runs.length === 1
      ? { fileKey, ...outcome.runs[0] }
      : { fileKey, runs: outcome.runs };
  if (outcome.thenResult !== undefined) payload.then = outcome.thenResult;
  if (outcome.chooserEvents && outcome.chooserEvents.length) payload.chooserEvents = outcome.chooserEvents;
  if (outcome.dropResult) payload.drop = outcome.dropResult;
  if (outcome.dragResult) payload.drag = outcome.dragResult;

  const text = JSON.stringify(payload, null, 2) + "\n";
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, text);
    process.stdout.write(`${out}\n`);
  } else {
    process.stdout.write(text);
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  await main();
}
