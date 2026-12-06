
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openPipe } from "./cdp-pipe.mjs";
import { parseArgs } from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const note = (msg) => process.stderr.write(`net: ${msg}\n`);

const { options } = parseArgs(process.argv.slice(2));

const observe = !!options.observe;
const rawRules = options.rules;
if (!observe && !rawRules) {
  process.stderr.write(
    "usage: node tools/net.mjs [--url <u>] [--exe <Figma.exe>] [--seconds N] [--out <file>]\n" +
    "         --observe\n" +
    "         --rules '<json-array | rules.json>'\n"
  );
  process.exit(2);
}
if (observe && rawRules) {
  process.stderr.write("net: --observe and --rules are mutually exclusive\n");
  process.exit(2);
}

const seconds = Number(options.seconds || 30);
const filter = typeof options.filter === "string" ? options.filter : null;
const outPath = options.out ? resolve(String(options.out)) : null;

let rules = [];
if (rawRules) {
  const text = String(rawRules).trim().startsWith("[")
    ? String(rawRules)
    : readFileSync(resolve(String(rawRules)), "utf8");
  try {
    rules = JSON.parse(text);
    if (!Array.isArray(rules)) throw new Error("rules must be a JSON array");
  } catch (e) {
    process.stderr.write(`net: ${e.message}\n`);
    process.exit(2);
  }
}

const lockModule = process.env.FIGMA_LOCK_MODULE || resolve(HERE, "figma-lock.mjs");
if (!existsSync(lockModule)) {
  process.stderr.write(`net: figma-lock.mjs not found — refusing to spawn without the single-instance lock\n`);
  process.exit(3);
}
const { withFigmaLock, figmaExe } = await import(pathToFileURL(lockModule).href);

let exe = options.exe ? resolve(String(options.exe)) : null;
if (!exe) {
  try {
    exe = figmaExe();
  } catch (e) {
    process.stderr.write(`net: Figma.exe not found (${e.message}); pass --exe\n`);
    process.exit(3);
  }
}

const url = options.url ? String(options.url) : null;
const deepLink = (() => {
  if (!url) return null;
  const m = /^https:\/\/(?:www\.)?figma\.com\/(.+)$/.exec(url);
  return m ? `figma://${m[1]}` : url;
})();

const matches = (u, pat) => pat === "*" || u.includes(pat);
const pickRule = (u) => rules.find((r) => matches(u, String(r.match ?? "*")));
const cdp = async (pipe, method, params = {}, timeoutMs = 10000) => {
  const fact = await pipe.cdp(method, params, timeoutMs);
  if (!fact || fact.ok !== true) throw new Error(`${method} failed: ${JSON.stringify(fact ?? null)}`);
  return fact.result;
};

const summary = { seen: 0, continued: 0, fulfilled: 0, failed: 0 };
const lines = [];
const emit = (rec) => {
  const line = JSON.stringify(rec);
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    appendFileSync(outPath, line + "\n");
  } else process.stdout.write(line + "\n");
  lines.push(rec);
};

try {
  await withFigmaLock(
    async () => {
      const pipe = await openPipe({ exe, url: deepLink });
      try {
        note(`channel ${pipe.targetUrl()} · ${seconds}s`);
        pipe.on("Fetch.requestPaused", async (p) => {
          const u = p.request?.url || "";
          summary.seen += 1;
          if (filter && !u.includes(filter)) {
            await cdp(pipe, "Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
            summary.continued += 1;
            return;
          }
          const rule = observe ? null : pickRule(u);
          const action = rule ? String(rule.action || "continue") : "continue";
          const rec = { url: u, method: p.request?.method, type: p.resourceType, action: rule ? action : "observe" };
          try {
            if (action === "fulfill") {
              const headers = rule.headers
                ? Object.entries(rule.headers).map(([name, value]) => ({ name, value: String(value) }))
                : [];
              let body = rule.bodyBase64;
              if (body === undefined && rule.bodyFile) body = readFileSync(resolve(String(rule.bodyFile))).toString("base64");
              if (body === undefined) body = Buffer.from(String(rule.body ?? ""), "utf8").toString("base64");
              await cdp(pipe, "Fetch.fulfillRequest", {
                requestId: p.requestId,
                responseCode: Number(rule.status || 200),
                responseHeaders: headers,
                body,
              });
              summary.fulfilled += 1;
            } else if (action === "fail") {
              await cdp(pipe, "Fetch.failRequest", {
                requestId: p.requestId,
                errorReason: String(rule.errorReason || "Failed"),
              });
              summary.failed += 1;
            } else {
              const cont = { requestId: p.requestId };
              if (rule?.url) cont.url = String(rule.url);
              if (rule?.method) cont.method = String(rule.method);
              if (rule?.headers) {
                cont.headers = Object.entries(rule.headers).map(([name, value]) => ({ name, value: String(value) }));
              }
              await cdp(pipe, "Fetch.continueRequest", cont);
              summary.continued += 1;
            }
          } catch (e) {
            rec.error = String((e && e.message) || e);
            await cdp(pipe, "Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
          }
          if (!filter || u.includes(filter)) emit(rec);
        });

        await cdp(pipe, "Fetch.enable", { patterns: [{ urlPattern: "*" }] });
        await new Promise((r) => setTimeout(r, seconds * 1000));
        await cdp(pipe, "Fetch.disable").catch(() => {});
      } finally {
        await pipe.close();
      }
    },
    { label: "net-cli" }
  );
} catch (e) {
  process.stderr.write(`net: ${(e && e.message) || e}\n`);
  process.exit(3);
}

note(JSON.stringify(summary));
