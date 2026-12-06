
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openPipe, FIGMA_API_BOOTSTRAP, FIGMA_API_READY } from "./cdp-pipe.mjs";
import { findDocumentTab } from "./document-tab.mjs";
import { ACTION_API_SETUP, ACTION_API_READY, fireActionExpression, selectPageExpression } from "./action-api.mjs";
import { parseArgs } from "./lib.mjs";
import { evalOrThrow, retargetOrThrow, activateSurface, cdpOrThrow } from "./activation.mjs";
import { drag as dragVerb } from "./input.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TABLE = resolve(HERE, "..", "actions.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const note = (msg) => process.stderr.write(`act: ${msg}\n`);

const SCREENSHOT_READY = `(() => {
  if (!document.body) return false;
  if (document.querySelector('[class*="progressBarCoverShowUI"]')) return false;
  return document.querySelectorAll('canvas').length > 0 && (document.body.innerText || '').length > 0;
})()`;

const { options } = parseArgs(process.argv.slice(2));

const usage = () => {
  process.stderr.write(
    "usage: node tools/act.mjs --url <figma-url> (--action <name> [--args '<json>'] | --actions '<json-array>')\n" +
      "                             [--page <name>] [--out <file>] [--screenshot <png>] [--settle <ms>]\n" +
      "                             [--then '<js>'] [--files '<json-array>'] [--drop '<json-array>' [--at '<x,y>']]\n" +
      "                             [--drag '<x1,y1,x2,y2>'] [--download-dir <path>] [--exe <Figma.exe>]\n"
  );
};

const url = options.url ? String(options.url) : null;
const out = options.out ? resolve(String(options.out)) : null;
const shotPath = options.screenshot ? resolve(String(options.screenshot)) : null;
const settleMs = options.settle !== undefined ? Number(options.settle) : 700;
const pageName = typeof options.page === "string" ? options.page : null;
const downloadDir = options.downloadDir ? resolve(String(options.downloadDir)) : null;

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

const fileKey = (() => {
  const m = /\/(?:design|file|board)\/([a-zA-Z0-9]+)/.exec(url);
  return m ? m[1] : null;
})();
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

const table = (() => {
  try { return JSON.parse(readFileSync(TABLE, "utf8")); } catch { return null; }
})();
if (table) {
  const known = table.actions || {};
  const unknown = plan.filter((r) => !Object.prototype.hasOwnProperty.call(known, r.action));
  if (unknown.length) {
    for (const r of unknown) {
      const near = Object.keys(known)
        .filter((k) => k.includes(r.action) || r.action.includes(k))
        .slice(0, 6);
      process.stderr.write(
        `act: unknown action "${r.action}" (not in actions.json${near.length ? `; similar: ${near.join(", ")}` : ""})\n`
      );
    }
    process.exit(2);
  }
}


const lockModule = process.env.FIGMA_LOCK_MODULE || resolve(HERE, "figma-lock.mjs");
if (!existsSync(lockModule)) {
  process.stderr.write(
    `act: single-instance lock not found at ${lockModule} — refusing to spawn Figma without it\n` +
      "     (set FIGMA_LOCK_MODULE to the path of figma-lock.mjs)\n"
  );
  process.exit(3);
}
const { withFigmaLock, figmaExe } = await import(pathToFileURL(lockModule).href);

let exe = options.exe ? resolve(String(options.exe)) : null;
if (!exe) {
  try {
    exe = figmaExe();
  } catch (e) {
    process.stderr.write(`act: Figma.exe not found (${e.message}); pass --exe\n`);
    process.exit(3);
  }
}

const deepLink = (() => {
  const m = /^https:\/\/(?:www\.)?figma\.com\/(.+)$/.exec(url);
  return m ? `figma://${m[1]}` : url;
})();

let outcome;
let lockTicks = 0;
const lockHeartbeat = setInterval(() => {
  lockTicks += 1;
  note(`waiting for the figma lock (${lockTicks * 15}s)`);
}, 15000);
lockHeartbeat.unref();

try {
  outcome = await withFigmaLock(
    async () => {
      clearInterval(lockHeartbeat);
      let pipe = null;
      try {
        pipe = await openPipe({ exe, url: deepLink });

        let ready = false;
        let verdict = null;
        for (let i = 0; i < 45 && !ready; i++) {
          try {
            const doc = await findDocumentTab(pipe, fileKey);
            if (!doc) throw new Error(`no editor target for ${fileKey} yet`);
            if (pipe.targetUrl() !== doc.url) await retargetOrThrow(pipe, doc.targetId).catch(() => {});
            verdict = await evalOrThrow(pipe, FIGMA_API_BOOTSTRAP, 20000);
            ready = await evalOrThrow(pipe, FIGMA_API_READY, 10000);
          } catch (e) {
            verdict = String((e && e.message) || e);
            await sleep(2000);
          }
        }
        if (!ready) throw new Error(`plugin API not ready (bootstrap said '${verdict}')`);

        const apiSetup = await evalOrThrow(pipe, ACTION_API_SETUP, 30000);
        if (!(await evalOrThrow(pipe, ACTION_API_READY, 10000))) throw new Error("action API setup did not stick");
        note(`channel ${pipe.targetUrl()} · ${apiSetup.actions} actions · dispatch ${apiSetup.dispatchModule}.${apiSetup.dispatchExport}`);

        if (pageName) {
          const docNow = await evalOrThrow(pipe, selectPageExpression(pageName), 30000);
          note(`current page ${docNow.page ? docNow.page.name : "?"}`);
        }

        if (downloadDir) {
          mkdirSync(downloadDir, { recursive: true });
          await cdpOrThrow(pipe, "Page.enable", {}, 8000);
          await cdpOrThrow(pipe, "Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir }, 8000);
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
            120000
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
          thenResult = await evalOrThrow(pipe, options.then, 60000);
          note(`--then → ${JSON.stringify(thenResult)?.slice(0, 120)}`);
        }

        if (shotPath) {
          let stable = false;
          for (let i = 0; i < 20 && !stable; i++) {
            stable = await evalOrThrow(pipe, SCREENSHOT_READY, 8000);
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
