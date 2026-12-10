import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs as nodeParseArgs } from "node:util";
import { openFigma, findDefaultFigmaExe, toFigmaDeepLink, FIGMA_API_BOOTSTRAP } from "./cdp-pipe.mjs";
import { CALL_API_SETUP, CALL_API_READY, findExpression, callExpression, callsExpression, handlesExpression, preloadExpression } from "./call-api.mjs";
import { evalOrThrow, listPagesOrThrow, retargetOrThrow } from "./activation.mjs";
import { BOOTSTRAP_EVAL_MS, DEFAULT_EVAL_MS, HEAVY_EVAL_MS, LOCK_TICK_MS, POLL_GAP_MS, PLUGIN_EVAL_MS, READY_EVAL_MS, SETUP_EVAL_MS } from "./timing.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const note = (msg) => process.stderr.write(`call: ${msg}\n`);

function usage() {
  process.stderr.write(
    "usage: node tools/call.mjs [--url <figma-url>] [--target <url-substr>] [--exe <Figma.exe>] [--out <file>] [--audit <path>]\n" +
    "         --find '<source-substring>'\n" +
    "         --handles\n" +
    "         --calls '[{spec},{spec},…]'  (one page lifetime — handle chains)\n" +
    "         (--module <id> | --msource '<substr>' [--mpick N] | --on <handle>)\n" +
    "         --call <a.b.path> [--args '<json-array>'] [--this '<json>']\n"
  );
}

export function exitCodeForCallError(err) {
  const msg = (err && err.message) || String(err);
  return msg.includes("ambiguous") || msg.includes("no module source") || msg.includes("no handle") ? 2 : 3;
}

async function main() {
  const { values: options } = nodeParseArgs({ args: process.argv.slice(2), strict: false });

  const find = typeof options.find === "string" ? options.find : null;
  const wantHandles = !!options.handles;
  const callPath = typeof options.call === "string" ? options.call : null;
  let batch = null;
  if (typeof options.calls === "string") {
    try {
      batch = JSON.parse(options.calls);
      if (!Array.isArray(batch) || batch.length === 0) throw new Error("--calls must be a non-empty JSON array of specs");
    } catch (e) {
      process.stderr.write(`call: ${e.message}\n`);
      process.exit(2);
    }
  }

  if (!find && !wantHandles && !callPath && !batch && typeof options.eval !== "string") {
    usage();
    process.exit(2);
  }
  if (batch && callPath) {
    process.stderr.write("call: --calls and --call are mutually exclusive\n");
    process.exit(2);
  }
  if (callPath && options.module === undefined && options.msource === undefined && options.on === undefined) {
    process.stderr.write("call: --call needs a target: --module, --msource or --on\n");
    process.exit(2);
  }
  if (options.module !== undefined && options.msource !== undefined) {
    process.stderr.write("call: --module and --msource are mutually exclusive\n");
    process.exit(2);
  }

  let args = [];
  if (options.args !== undefined) {
    try {
      args = JSON.parse(String(options.args));
      if (!Array.isArray(args)) throw new Error("--args must be a JSON array");
    } catch (e) {
      process.stderr.write(`call: ${e.message}\n`);
      process.exit(2);
    }
  }

  const spec = callPath
    ? (() => {
        const s = { e: callPath, args };
        if (options.on !== undefined) s.this = { $h: String(options.on) };
        else if (options.msource !== undefined) {
          s.m = { source: String(options.msource) };
          if (options.mpick !== undefined) s.m.pick = Number(options.mpick);
        } else s.m = String(options.module);
        if (options.this !== undefined && !s.this) s.this = JSON.parse(String(options.this));
        return s;
      })()
    : null;

  const outPath = options.out ? resolve(String(options.out)) : null;
  const auditPath = options.audit ? resolve(String(options.audit)) : null;

  const lockModule = process.env.FIGMA_LOCK_MODULE || resolve(HERE, "figma-lock.mjs");
  if (!existsSync(lockModule)) {
    process.stderr.write(
      `call: single-instance lock not found at ${lockModule} — refusing to spawn Figma without it\n` +
        "     (set FIGMA_LOCK_MODULE to the path of figma-lock.mjs)\n"
    );
    process.exit(3);
  }
  const { withFigmaLock } = await import(pathToFileURL(lockModule).href);

  const exe = options.exe ? resolve(String(options.exe)) : findDefaultFigmaExe();
  if (!exe) {
    process.stderr.write("call: Figma.exe not found; pass --exe\n");
    process.exit(3);
  }

  const url = options.url ? String(options.url) : null;
  const deepLink = toFigmaDeepLink(url);

  let result;
  let lockTicks = 0;
  const lockHeartbeat = setInterval(() => {
    lockTicks += 1;
    note(`waiting for the figma lock (${lockTicks * (LOCK_TICK_MS / 1000)}s)`);
  }, LOCK_TICK_MS);
  lockHeartbeat.unref();

  const t0 = Date.now();
  try {
    result = await withFigmaLock(
      async () => {
        clearInterval(lockHeartbeat);
        let pipe = null;
        try {
          pipe = await openFigma({ exe, url: deepLink });
          if (typeof options.target === "string") {
            const pages = await listPagesOrThrow(pipe);
            const hit = pages.find((p) => (p.url || "").includes(options.target));
            if (!hit) throw new Error(`no page target contains ${JSON.stringify(options.target)} — saw ${pages.map((p) => p.url).join(" | ")}`);
            await retargetOrThrow(pipe, hit.targetId);
          }
          note(`channel ${pipe.targetUrl()}`);

          let setup = null;
          for (let i = 0; i < 30; i++) {
            try {
              await retargetOrThrow(pipe).catch(() => {});
              setup = await evalOrThrow(pipe, CALL_API_SETUP, SETUP_EVAL_MS);
              break;
            } catch (e) {
              if (i === 29) throw new Error(`call API setup failed after retries: ${String((e && e.message) || e)}`);
              await sleep(POLL_GAP_MS);
            }
          }
          if (!(await evalOrThrow(pipe, CALL_API_READY, READY_EVAL_MS))) throw new Error("call API setup did not stick");
          note(`callCli ${JSON.stringify(setup)}`);

          const specs = batch || (spec ? [spec] : []);
          const mParts = specs.map((s) => s && (s.m !== undefined ? s.m : s.module)).filter((m) => m !== undefined);
          if (mParts.length) {
            const pre = await evalOrThrow(pipe, preloadExpression(mParts), HEAVY_EVAL_MS);
            const loaded = Object.entries(pre);
            if (loaded.length) note(`materialized ${loaded.map(([id, c]) => id + '←' + c).join(', ')}`);
          }

          let verdict = null;
          for (let i = 0; i < 30; i++) {
            try {
              verdict = await evalOrThrow(pipe, FIGMA_API_BOOTSTRAP, BOOTSTRAP_EVAL_MS);
              note(`bootstrap ${verdict}`);
              break;
            } catch (e) {
              verdict = String((e && e.message) || e);
              await sleep(POLL_GAP_MS);
            }
          }

          if (find) return { mode: "find", find: await evalOrThrow(pipe, findExpression(find), DEFAULT_EVAL_MS) };
          if (wantHandles) return { mode: "handles", handles: await evalOrThrow(pipe, handlesExpression(), PLUGIN_EVAL_MS) };
          if (typeof options.eval === "string") {
            return { mode: "eval", value: await evalOrThrow(pipe, options.eval, DEFAULT_EVAL_MS) };
          }
          if (batch) return { mode: "calls", calls: batch, results: await evalOrThrow(pipe, callsExpression(batch), HEAVY_EVAL_MS) };
          const r = await evalOrThrow(pipe, callExpression(spec), HEAVY_EVAL_MS);
          return { mode: "call", spec, result: r };
        } finally {
          if (pipe) await pipe.close();
        }
      },
      { label: "call-cli" }
    );
  } catch (e) {
    const msg = (e && e.message) || String(e);
    process.stderr.write(`call: ${msg}\n`);
    if (e && e.candidates) process.stderr.write(`call: candidates: ${e.candidates.join(", ")}\n`);
    process.exit(exitCodeForCallError(e));
  }
  const ms = Date.now() - t0;

  const audit = { at: new Date().toISOString(), ms, ...(result.mode === "call" ? { spec: result.spec } : result.mode === "calls" ? { calls: result.calls } : { mode: result.mode }) };
  if (result.mode === "call") {
    audit.module = result.result?.module;
  }
  if (auditPath) try {
    mkdirSync(dirname(auditPath), { recursive: true });
    appendFileSync(auditPath, JSON.stringify(audit) + "\n");
  } catch (e) {
    note(`audit append failed: ${(e && e.message) || e}`);
  }

  const text = JSON.stringify(result, null, 2) + "\n";
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, text);
    process.stdout.write(`${outPath}\n`);
  } else {
    process.stdout.write(text);
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  await main();
}
