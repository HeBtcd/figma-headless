import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { connectInstance } from './cdp-pipe.mjs';
import { PROBE_FAST_MS } from './timing.mjs';

const note = (msg) => process.stderr.write(`evidence: ${msg}\n`);

const THEME_PROBE = `(() => {
  const mm = (q) => window.matchMedia(q).matches;
  const bg = (el) => (el ? getComputedStyle(el).backgroundColor : null);
  return {
    url: location.href,
    title: document.title,
    visibilityState: document.visibilityState,
    prefersDark: mm('(prefers-color-scheme: dark)'),
    prefersLight: mm('(prefers-color-scheme: light)'),
    bodyBackground: bg(document.body),
    documentBackground: bg(document.documentElement),
    canvasCount: document.querySelectorAll('canvas').length,
    devicePixelRatio: window.devicePixelRatio,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    userAgent: navigator.userAgent,
  };
})()`;

export function readOsColorScheme(platform = process.platform, exec = execFileSync) {
  try {
    if (platform === 'win32') {
      const out = String(exec('reg', ['query', String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`, '/v', 'AppsUseLightTheme'], { encoding: 'utf8' }));
      const m = /AppsUseLightTheme\s+REG_DWORD\s+0x([0-9a-fA-F]+)/.exec(out);
      if (!m) return { scheme: null, error: `unparsed reg output: ${out.trim()}` };
      return { scheme: parseInt(m[1], 16) === 0 ? 'dark' : 'light', raw: `0x${m[1]}` };
    }
    if (platform === 'darwin') {
      const out = String(exec('defaults', ['read', '-g', 'AppleInterfaceStyle'], { encoding: 'utf8' }));
      return { scheme: /dark/i.test(out) ? 'dark' : 'light', raw: out.trim() };
    }
    return { scheme: null, error: `unsupported platform ${platform}` };
  } catch (err) {
    return { scheme: null, error: err?.message || String(err) };
  }
}

export async function captureEvidence({ instanceId = 'default', outDir } = {}) {
  const dir = resolve(outDir || `evidence-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
  let pipe;
  try {
    pipe = await connectInstance(instanceId);
  } catch (err) {
    return { ok: false, error: `no running instance "${instanceId}" to capture from: ${err?.message || err}` };
  }
  try {
    const pagesFact = await pipe.listPages();
    if (!pagesFact?.ok) return { ok: false, error: `listPages failed: ${JSON.stringify(pagesFact)}` };
    mkdirSync(dir, { recursive: true });
    const targets = [];
    let shotIndex = 0;
    for (const page of pagesFact.pages) {
      const rec = { targetId: page.targetId, type: page.type, url: page.url, title: page.title };
      if (page.type !== 'page') {
        rec.skipped = 'not a page target';
        targets.push(rec);
        continue;
      }
      const attached = await pipe.attachTab(page.targetId);
      if (!attached?.ok) {
        rec.error = `attach failed: ${JSON.stringify(attached)}`;
        targets.push(rec);
        continue;
      }
      const probed = await pipe.evaluate(THEME_PROBE, { timeoutMs: PROBE_FAST_MS });
      rec.probe = probed?.ok ? probed.result?.value ?? null : { error: probed?.error?.message || 'evaluate failed' };
      const shot = await pipe.screenshot();
      if (shot?.ok && typeof shot.data === 'string') {
        rec.screenshotFile = `${String(shotIndex++).padStart(2, '0')}-${page.targetId}.png`;
        writeFileSync(resolve(dir, rec.screenshotFile), Buffer.from(shot.data, 'base64'));
      } else {
        rec.screenshotError = JSON.stringify(shot?.error ?? shot ?? null);
      }
      targets.push(rec);
    }
    const evidence = {
      capturedAt: new Date().toISOString(),
      instanceId,
      os: readOsColorScheme(),
      targets,
    };
    writeFileSync(resolve(dir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    return { ok: true, dir, evidence };
  } finally {
    await pipe.close?.().catch(() => {});
  }
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    allowPositionals: false,
    options: {
      instance: { type: 'string', default: 'default' },
      out: { type: 'string' },
    },
  });
  const res = await captureEvidence({ instanceId: values.instance, outDir: values.out });
  if (!res.ok) {
    note(res.error);
    process.exit(1);
  }
  for (const t of res.evidence.targets) {
    const p = t.probe;
    const theme = p && typeof p === 'object' && 'prefersDark' in p ? `prefersDark=${p.prefersDark} bodyBg=${p.bodyBackground}` : (t.skipped || t.error || 'probe failed');
    note(`${t.type} ${t.url || '(no url)'} :: ${theme}${t.screenshotFile ? ` -> ${t.screenshotFile}` : ''}`);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, dir: res.dir, os: res.evidence.os, targetCount: res.evidence.targets.length })}\n`);
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  await main();
}
