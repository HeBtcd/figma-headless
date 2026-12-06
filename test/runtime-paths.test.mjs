import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HEADLESS_ROOT, loadHeadlessRuntime, resolveRuntimeFile } from '../tools/runtime-paths.mjs';

test('resolveRuntimeFile resolves local package tools and honors FIGMA_HEADLESS_ROOT / FIGMA_ADAPTER_ROOT', () => {
  const defaultVerbs = resolveRuntimeFile('figma-headless/tools/verbs.mjs', { env: {} });
  assert.equal(defaultVerbs, join(HEADLESS_ROOT, 'tools', 'verbs.mjs'));
  assert.equal(existsSync(defaultVerbs), true);

  const scratch = mkdtempSync(join(tmpdir(), 'fh-rt-'));
  try {
    const customHeadless = join(scratch, 'custom-headless');
    const customVerbs = join(customHeadless, 'tools', 'verbs.mjs');
    mkdirSync(join(customVerbs, '..'), { recursive: true });
    writeFileSync(customVerbs, 'export {};\n');
    const overridden = resolveRuntimeFile('figma-headless/tools/verbs.mjs', {
      env: { FIGMA_HEADLESS_ROOT: customHeadless },
    });
    assert.equal(overridden, customVerbs);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('loadHeadlessRuntime loads openDoc, bootApi, withFigmaLock from figma-headless', async () => {
  const rt = await loadHeadlessRuntime({ env: {} });
  assert.equal(typeof rt.openDoc, 'function');
  assert.equal(typeof rt.bootApi, 'function');
  assert.equal(typeof rt.withFigmaLock, 'function');
});
