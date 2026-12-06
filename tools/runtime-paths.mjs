import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const HEADLESS_ROOT = resolve(HERE, '..');

function findPackageRoot(pkgName, envKey, probeSubRel, options = {}) {
  const envVal = options.env ? options.env[envKey] : process.env[envKey];
  const explicit = options[`${pkgName}Root`];
  const isSelfHeadless = pkgName === 'figma-headless' || pkgName === 'figma-toolkit/figma-headless';
  const selfRoot = isSelfHeadless ? HEADLESS_ROOT : null;
  const repoRoot = options.repoRoot ? resolve(options.repoRoot) : HEADLESS_ROOT;
  const candidates = [
    explicit ? resolve(explicit) : null,
    envVal ? resolve(envVal) : null,
    selfRoot,
    join(repoRoot, 'vendor', pkgName),
    join(repoRoot, '..', pkgName),
    join(HEADLESS_ROOT, '..', pkgName),
    join(HEADLESS_ROOT, '..', '..', '..', pkgName),
  ].filter(Boolean);

  for (const cand of candidates) {
    if (existsSync(join(cand, probeSubRel))) return cand;
  }
  return null;
}

export function resolveRuntimeFile(relPath, options = {}) {
  const normalizedRel = String(relPath ?? '').replace(/^\/+/, '');
  for (const prefix of ['figma-headless/', 'figma-toolkit/figma-headless/']) {
    if (normalizedRel.startsWith(prefix)) {
      const subRel = normalizedRel.slice(prefix.length);
      const root = findPackageRoot('figma-headless', 'FIGMA_HEADLESS_ROOT', subRel, options);
      if (root) return join(root, subRel);
    }
  }
  if (normalizedRel.startsWith('figma-adapter/')) {
    const subRel = normalizedRel.slice('figma-adapter/'.length);
    const root = findPackageRoot('figma-adapter', 'FIGMA_ADAPTER_ROOT', subRel, options);
    if (root) return join(root, subRel);
  }
  throw new Error(
    `Runtime file not found: ${normalizedRel}. Ensure workspace/npm dependencies are installed or set FIGMA_HEADLESS_ROOT / FIGMA_ADAPTER_ROOT.`,
  );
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
