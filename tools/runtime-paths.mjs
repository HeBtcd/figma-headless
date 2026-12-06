import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const HEADLESS_ROOT = resolve(HERE, '..');

function resolveHeadlessRoot(options = {}) {
  const envVal = options.env ? options.env.FIGMA_HEADLESS_ROOT : process.env.FIGMA_HEADLESS_ROOT;
  return resolve(envVal || HEADLESS_ROOT);
}

export function resolveRuntimeFile(relPath, options = {}) {
  const normalizedRel = String(relPath ?? '').replace(/^\/+/, '');
  for (const prefix of ['figma-headless/', '']) {
    if (prefix && !normalizedRel.startsWith(prefix)) continue;
    const subRel = prefix ? normalizedRel.slice(prefix.length) : normalizedRel;
    const candidate = join(resolveHeadlessRoot(options), subRel);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Runtime file not found: ${normalizedRel}`);
}

export async function loadHeadlessRuntime(options = {}) {
  const verbsPath = resolveRuntimeFile('figma-headless/tools/verbs.mjs', options);
  const lockPath = resolveRuntimeFile('figma-headless/tools/figma-lock.mjs', options);
  const [verbsMod, lockMod] = await Promise.all([
    import(pathToFileURL(verbsPath).href),
    import(pathToFileURL(lockPath).href),
  ]);
  return {
    awaitWritable: verbsMod.awaitWritable,
    bootApi: verbsMod.bootApi,
    evalOrThrow: verbsMod.evalOrThrow,
    openDoc: verbsMod.openDoc,
    sleep: verbsMod.sleep,
    withFigmaLock: lockMod.withFigmaLock,
  };
}
