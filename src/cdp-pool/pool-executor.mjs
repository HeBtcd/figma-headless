import { spawnSync } from 'node:child_process';
import { openSession, stopInstance } from './session.mjs';

export function getProcessMemoryMb(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const res = spawnSync(
        'tasklist',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { encoding: 'utf8', timeout: 3000 },
      );
      if (res.status !== 0 || !res.stdout) return null;
      const line = res.stdout.trim().split(/\r?\n/).find((row) => row.includes(`"${pid}"`));
      if (!line) return null;
      const cols = line.split('","').map((c) => c.replace(/^"|"$/g, ''));
      const memRaw = cols[4] || '';
      const kb = Number(memRaw.replace(/[^\d]/g, ''));
      if (!Number.isFinite(kb) || kb <= 0) return null;
      return Math.round((kb / 1024) * 100) / 100;
    }
    const res = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 3000,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const kb = Number(res.stdout.trim());
    if (!Number.isFinite(kb) || kb <= 0) return null;
    return Math.round((kb / 1024) * 100) / 100;
  } catch {
    return null;
  }
}

async function defaultReadMemoryMb(pipe) {
  let maxMb = null;
  if (typeof pipe?.getMetrics === 'function') {
    const metrics = await pipe.getMetrics().catch(() => null);
    if (metrics?.ok && Number.isFinite(metrics.jsHeapUsedMB)) {
      maxMb = maxMb === null ? metrics.jsHeapUsedMB : Math.max(maxMb, metrics.jsHeapUsedMB);
    }
  }
  const pid = typeof pipe?.pid === 'function' ? pipe.pid() : null;
  const rssMb = getProcessMemoryMb(pid);
  if (Number.isFinite(rssMb)) {
    maxMb = maxMb === null ? rssMb : Math.max(maxMb, rssMb);
  }
  return maxMb;
}

export function createPoolExecutor({
  workers,
  openWorker,
  closeWorker,
  recycleWorker,
  onReady,
  readMemoryMb = defaultReadMemoryMb,
  memLimitMb = null,
  memCheckEvery = 8,
  retries = 1,
  stopOnClose = false,
  reloadOnRecycle = true,
  postConcurrency = 4,
} = {}) {
  if (!Array.isArray(workers) || workers.length === 0) {
    throw new TypeError('workers must be a non-empty array');
  }
  if (!Number.isInteger(memCheckEvery) || memCheckEvery < 1) {
    throw new RangeError('memCheckEvery must be a positive integer');
  }
  if (!Number.isInteger(retries) || retries < 0) {
    throw new RangeError('retries must be a non-negative integer');
  }
  if (!Number.isInteger(postConcurrency) || postConcurrency < 1) {
    throw new RangeError('postConcurrency must be a positive integer');
  }

  const doOpen = openWorker || (async (spec) => {
    const pipe = await openSession(spec);
    try {
      if (typeof spec.onReady === 'function') {
        await spec.onReady(pipe, spec);
      } else if (typeof onReady === 'function') {
        await onReady(pipe, spec);
      }
      return { pipe, spec };
    } catch (err) {
      await pipe.close().catch(() => {});
      throw err;
    }
  });

  const doClose = closeWorker || (async (handle) => {
    if (!handle) return;
    await handle.pipe?.close?.().catch(() => {});
    if (stopOnClose && handle.spec?.instanceId) {
      await stopInstance({
        instanceId: handle.spec.instanceId,
        rootDir: handle.spec.rootDir ?? null,
      }).catch(() => {});
    }
  });

  const doRecycle = recycleWorker || (async (handle, _reason) => {
    const spec = handle.spec;
    if (reloadOnRecycle && typeof handle.pipe?.cdp === 'function') {
      const reloaded = await handle.pipe.cdp('Page.reload', {}).catch(() => null);
      if (reloaded?.ok) {
        if (typeof spec.onReady === 'function') {
          await spec.onReady(handle.pipe, spec);
        } else if (typeof onReady === 'function') {
          await onReady(handle.pipe, spec);
        }
        return handle;
      }
    }
    await doClose(handle);
    return doOpen(spec);
  });

  let handles = [];
  let closed = false;

  const ensureOpen = async () => {
    if (handles.length > 0) return handles;
    handles = await Promise.all(
      workers.map(async (spec, workerIndex) => {
        const opened = await doOpen(spec, workerIndex);
        const normalized = opened && typeof opened === 'object' && 'pipe' in opened
          ? opened
          : { pipe: opened, spec };
        return {
          ...normalized,
          spec: normalized.spec ?? spec,
          workerIndex,
          completed: 0,
        };
      }),
    );
    return handles;
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    const current = handles;
    handles = [];
    await Promise.all(current.map((h) => Promise.resolve().then(() => doClose(h)).catch(() => {})));
  };

  const map = async (items, taskFn, { onResult } = {}) => {
    if (!Array.isArray(items)) {
      throw new TypeError('items must be an array');
    }
    if (typeof taskFn !== 'function') {
      throw new TypeError('taskFn must be a function');
    }
    const t0 = Date.now();
    const results = new Array(items.length);
    const stats = {
      total: items.length,
      ok: 0,
      failed: 0,
      recycles: 0,
      retries: 0,
      elapsedMs: 0,
      perWorker: workers.map(() => ({ ok: 0, failed: 0, recycles: 0, retries: 0 })),
    };

    if (items.length === 0) {
      return { results, stats };
    }

    const activeHandles = await ensureOpen();
    let nextIndex = 0;
    let activePost = 0;
    const postQueue = [];
    const postPromises = [];
    let postError = null;

    const drainPost = () => {
      while (activePost < postConcurrency && postQueue.length > 0) {
        const job = postQueue.shift();
        activePost += 1;
        const p = Promise.resolve()
          .then(job)
          .catch((err) => {
            if (!postError) postError = err;
          })
          .finally(() => {
            activePost -= 1;
            drainPost();
          });
        postPromises.push(p);
      }
    };

    const schedulePost = (item, rawResult, meta) => {
      if (typeof onResult !== 'function') return;
      postQueue.push(() => onResult(item, rawResult, meta));
      drainPost();
    };

    const recycleHandle = async (slot, reason) => {
      const updated = await doRecycle(activeHandles[slot], reason);
      const normalized = updated && typeof updated === 'object' && 'pipe' in updated
        ? updated
        : { pipe: updated, spec: activeHandles[slot].spec };
      activeHandles[slot] = {
        ...normalized,
        spec: normalized.spec ?? activeHandles[slot].spec,
        workerIndex: slot,
        completed: 0,
      };
      stats.recycles += 1;
      stats.perWorker[slot].recycles += 1;
      return activeHandles[slot];
    };

    const runSlot = async (slot) => {
      while (true) {
        const itemIndex = nextIndex;
        if (itemIndex >= items.length) return;
        nextIndex += 1;

        let handle = activeHandles[slot];
        if (
          memLimitMb !== null
          && memLimitMb > 0
          && handle.completed > 0
          && handle.completed % memCheckEvery === 0
        ) {
          const memMb = await readMemoryMb(handle.pipe, handle.spec).catch(() => null);
          if (Number.isFinite(memMb) && memMb > memLimitMb) {
            handle = await recycleHandle(slot, `memory ${memMb}MB > ${memLimitMb}MB`);
          }
        }

        const item = items[itemIndex];
        let succeeded = false;
        let lastErr = null;
        for (let attempt = 0; attempt <= retries; attempt += 1) {
          try {
            const raw = await taskFn(item, {
              pipe: activeHandles[slot].pipe,
              spec: activeHandles[slot].spec,
              workerIndex: slot,
              itemIndex,
              attempt,
              recycle: (reason = 'manual') => recycleHandle(slot, reason),
            });
            results[itemIndex] = raw;
            stats.ok += 1;
            stats.perWorker[slot].ok += 1;
            activeHandles[slot].completed += 1;
            schedulePost(item, raw, { itemIndex, workerIndex: slot });
            succeeded = true;
            break;
          } catch (err) {
            lastErr = err;
            if (attempt < retries) {
              stats.retries += 1;
              stats.perWorker[slot].retries += 1;
              await recycleHandle(slot, err?.message || 'task error');
            }
          }
        }
        if (!succeeded) {
          stats.failed += 1;
          stats.perWorker[slot].failed += 1;
          results[itemIndex] = { ok: false, error: lastErr?.message || String(lastErr) };
        }
      }
    };

    await Promise.all(activeHandles.map((_, slot) => runSlot(slot)));
    while (postQueue.length > 0 || activePost > 0) {
      await Promise.all(postPromises.splice(0));
    }
    stats.elapsedMs = Date.now() - t0;
    if (postError) throw postError;
    return { results, stats };
  };

  return { map, close, getWorkers: () => handles.slice() };
}

export async function runPool(items, taskFn, opts = {}) {
  const { onResult, ...poolOpts } = opts;
  const pool = createPoolExecutor(poolOpts);
  try {
    return await pool.map(items, taskFn, { onResult });
  } finally {
    await pool.close();
  }
}
