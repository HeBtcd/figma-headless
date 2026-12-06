import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [inPath, outPath = join(here, "..", "actions.json")] = process.argv.slice(2);
if (!inPath) {
  console.error("usage: node tools/actions-table.mjs <drive-result.json> [out.json]");
  process.exit(2);
}

const { value } = JSON.parse(readFileSync(inPath, "utf8"));
const build = (/Figma\/([\d.]+)/.exec(value.figma.userAgent) || [])[1] ?? null;

const actions = {};
for (const a of value.actions) {
  actions[a.id] = {
    handler: a.handler,
    team: a.team,
    isEdit: a.isEdit,
    fullscreen: a.fullscreen,
    codeName: a.codeName,
    editorTypes: a.allowedEditorTypes,
    topLevelModes: a.allowedTopLevelModes,
  };
}

writeFileSync(outPath, JSON.stringify({
  about:
    "Every action Figma registers, read from its action registry by tools/probe-actions.mjs; " +
    "re-run that probe and this script when Figma changes. handler:js runs in the editor page, " +
    "handler:CppHandler runs in Figma's native action bridge. Fire either by name through the " +
    "dispatcher — the return value is a routing flag, not a success flag.",
  figma: build,
  count: value.count,
  actions,
}, null, 1) + "\n");

const js = value.actions.filter((a) => a.handler === "js").length;
console.log(`[actions-table] ${outPath} · ${value.count} actions · ${js} js / ${value.count - js} native · Figma ${build}`);
