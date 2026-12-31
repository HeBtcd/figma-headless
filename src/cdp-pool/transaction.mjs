export async function runOptimisticBatch({
  ops = [],
  apply,
  applyBatch,
  verify,
  rollback,
} = {}) {
  if (!Array.isArray(ops)) {
    throw new TypeError('ops must be an array');
  }
  if (typeof verify !== 'function') {
    throw new TypeError('verify must be a function');
  }
  if (typeof rollback !== 'function') {
    throw new TypeError('rollback must be a function');
  }
  if (!apply && !applyBatch) {
    throw new TypeError('apply or applyBatch must be provided');
  }
  if (ops.length === 0) {
    return { applied: [], rejected: [], verifyCount: 0, fallbackUsed: false };
  }

  const entries = ops.map((op, index) => ({ op, index }));
  const execSlice = async (slice) => {
    if (typeof applyBatch === 'function') {
      const batchResult = await applyBatch(slice);
      if (Array.isArray(batchResult)) {
        return slice.map((entry, i) => ({
          ...entry,
          result: batchResult[i],
        }));
      }
      return slice.map((entry) => ({ ...entry, result: batchResult }));
    }
    const out = [];
    for (const entry of slice) {
      const result = await apply(entry.op, entry.index);
      out.push({ ...entry, result });
    }
    return out;
  };

  let verifyCount = 0;
  const runVerify = async (records) => {
    verifyCount += 1;
    const verdict = await verify(records);
    if (typeof verdict === 'boolean') {
      return { ok: verdict };
    }
    if (verdict && typeof verdict === 'object') {
      return { ...verdict, ok: Boolean(verdict.ok) };
    }
    return { ok: Boolean(verdict) };
  };

  const fullRecords = await execSlice(entries);
  const fullVerdict = await runVerify(fullRecords);
  if (fullVerdict.ok) {
    return {
      applied: fullRecords,
      rejected: [],
      verifyCount,
      fallbackUsed: false,
      verdict: fullVerdict,
    };
  }

  await rollback(fullRecords);
  const applied = [];
  const rejected = [];

  const isolate = async (lo, hi) => {
    const slice = entries.slice(lo, hi);
    const records = await execSlice(slice);
    const verdict = await runVerify(records);
    if (verdict.ok) {
      applied.push(...records);
      return;
    }
    await rollback(records);
    if (hi - lo === 1) {
      rejected.push({
        op: slice[0].op,
        index: slice[0].index,
        evidence: verdict,
      });
      return;
    }
    const mid = lo + Math.floor((hi - lo) / 2);
    await isolate(lo, mid);
    await isolate(mid, hi);
  };

  await isolate(0, entries.length);
  applied.sort((a, b) => a.index - b.index);
  rejected.sort((a, b) => a.index - b.index);

  return {
    applied,
    rejected,
    verifyCount,
    fallbackUsed: true,
  };
}
