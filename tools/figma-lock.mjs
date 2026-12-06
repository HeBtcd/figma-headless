import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DIR = join(process.env.LOCALAPPDATA || process.env.TMPDIR || '.', 'figma-headless');
const LOCK = join(DIR, 'figma.lock');
const HEARTBEAT_MS = 30 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const lockPath = LOCK;

export function sanitizeLockKey(instanceId = 'default') {
  const safe = String(instanceId || 'default')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return safe || 'default';
}

export function lockPathFor(instanceId = 'default', lockDir = null) {
  const dir = lockDir ? resolve(lockDir) : DIR;
  const key = sanitizeLockKey(instanceId);
  return key === 'default' ? join(dir, 'figma.lock') : join(dir, `figma-${key}.lock`);
}

export async function withFigmaLock(
  fn,
  { timeoutMs = 60 * 60 * 1000, staleMs = 10 * 60 * 1000, label = '', instanceId = 'default', lockDir = null } = {},
) {
  const targetLock = lockPathFor(instanceId, lockDir);
  mkdirSync(lockDir ? resolve(lockDir) : DIR, { recursive: true });
  const t0 = Date.now();
  for (;;) {
    try {
      closeSync(openSync(targetLock, 'wx'));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(targetLock).mtimeMs > staleMs) {
          process.stderr.write(`figma-lock(${sanitizeLockKey(instanceId)}): taking over a stale lock (${label || 'unlabelled'})\n`);
          unlinkSync(targetLock);
          continue;
        }
      } catch {}
      if (Date.now() - t0 > timeoutMs) {
        throw new Error(`figma lock timeout (${sanitizeLockKey(instanceId)})${label ? ` (${label})` : ''}`);
      }
      if (label) {
        const waited = Math.round((Date.now() - t0) / 1000);
        if (waited % 30 === 0) process.stderr.write(`${label}: waiting for lock ${sanitizeLockKey(instanceId)} (${waited}s)\n`);
      }
      await sleep(5000 + Math.random() * 3000);
    }
  }
  const beat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(targetLock, now, now);
    } catch {}
  }, HEARTBEAT_MS);
  beat.unref?.();
  try {
    return await fn({ lockPath: targetLock, instanceId: sanitizeLockKey(instanceId) });
  } finally {
    clearInterval(beat);
    try { unlinkSync(targetLock); } catch {}
  }
}

export function figmaExe() {
  const dir = join(process.env.LOCALAPPDATA || '', 'Figma');
  const app = readdirSync(dir)
    .filter((d) => d.startsWith('app-'))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  return join(dir, app, 'Figma.exe');
}
