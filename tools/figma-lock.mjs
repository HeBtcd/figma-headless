import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sanitizeInstanceId } from '../src/cdp-pool/registry.mjs';

const DIR = join(process.env.LOCALAPPDATA || process.env.TMPDIR || '.', 'figma-headless');
const LOCK = join(DIR, 'figma.lock');
const HEARTBEAT_MS = 30 * 1000;

export const lockPath = LOCK;

function defaultLockDir() {
  return process.env.FIGMA_HEADLESS_LOCK_DIR ? resolve(process.env.FIGMA_HEADLESS_LOCK_DIR) : DIR;
}

export function sanitizeLockKey(instanceId = 'default') {
  return sanitizeInstanceId(instanceId);
}

export function lockPathFor(instanceId = 'default', lockDir = null) {
  const dir = lockDir ? resolve(lockDir) : defaultLockDir();
  const key = sanitizeLockKey(instanceId);
  return key === 'default' ? join(dir, 'figma.lock') : join(dir, `figma-${key}.lock`);
}

export function epochPathFor(instanceId = 'default', lockDir = null) {
  return `${lockPathFor(instanceId, lockDir)}.epoch`;
}

export async function withFigmaLock(
  fn,
  { timeoutMs = 60 * 60 * 1000, staleMs = 10 * 60 * 1000, label = '', instanceId = 'default', lockDir = null, ownerId = null } = {},
) {
  const targetLock = lockPathFor(instanceId, lockDir);
  const targetEpoch = epochPathFor(instanceId, lockDir);
  const owner = ownerId ? String(ownerId) : `pid:${process.pid}`;
  mkdirSync(lockDir ? resolve(lockDir) : defaultLockDir(), { recursive: true });
  const t0 = Date.now();
  let tookOverStale = false;
  for (;;) {
    try {
      const fd = openSync(targetLock, 'wx');
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, owner, at: Date.now() }) + '\n');
      } finally {
        closeSync(fd);
      }
      break;
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e;
      if (e.code === 'EEXIST') {
        let st = null;
        try {
          st = statSync(targetLock);
        } catch (stErr) {
          if (stErr?.code === 'ENOENT') continue;
        }
        if (st && Date.now() - st.mtimeMs > staleMs) {
          const staleTmp = `${targetLock}.stale.${process.pid}.${Date.now()}`;
          try {
            renameSync(targetLock, staleTmp);
            try { unlinkSync(staleTmp); } catch {}
            process.stderr.write(`figma-lock(${sanitizeLockKey(instanceId)}): taking over a stale lock (${label || 'unlabelled'})\n`);
            tookOverStale = true;
            continue;
          } catch (renErr) {
            if (renErr?.code === 'ENOENT') continue;
          }
        }
      }
      const elapsed = Date.now() - t0;
      if (elapsed > timeoutMs) {
        throw new Error(`figma lock timeout (${sanitizeLockKey(instanceId)})${label ? ` (${label})` : ''}`);
      }
      if (label) {
        const waited = Math.round(elapsed / 1000);
        if (waited > 0 && waited % 30 === 0) process.stderr.write(`${label}: waiting for lock ${sanitizeLockKey(instanceId)} (${waited}s)\n`);
      }
      const remaining = Math.max(10, timeoutMs - elapsed);
      const waitMs = Math.min(1000 + Math.random() * 500, Math.max(20, Math.floor(remaining / 4)));
      await sleep(waitMs);
    }
  }

  let prevEpochState = null;
  try {
    prevEpochState = JSON.parse(readFileSync(targetEpoch, 'utf8'));
  } catch {
    prevEpochState = null;
  }
  const prevEpoch = Number.isInteger(prevEpochState?.epoch) ? prevEpochState.epoch : null;
  const fenceEpoch = prevEpoch === null
    ? 0
    : (tookOverStale || prevEpochState?.lastOwner !== owner ? prevEpoch + 1 : prevEpoch);
  writeFileSync(
    targetEpoch,
    JSON.stringify({ epoch: fenceEpoch, lastOwner: owner, updatedAt: Date.now() }) + '\n',
    'utf8',
  );

  const beat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(targetLock, now, now);
    } catch {}
  }, HEARTBEAT_MS);
  beat.unref?.();
  try {
    return await fn({ lockPath: targetLock, instanceId: sanitizeLockKey(instanceId), fenceEpoch, owner });
  } finally {
    clearInterval(beat);
    try { unlinkSync(targetLock); } catch {}
  }
}
