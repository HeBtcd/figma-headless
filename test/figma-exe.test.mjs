import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findDefaultFigmaExe } from '../tools/cdp-pipe.mjs';
import { findFigmaExe } from '../tools/verbs.mjs';

test('FIGMA_EXE explicit override is honored by both Figma executable lookups', () => {
  const dir = mkdtempSync(join(tmpdir(), 'figma-exe-'));
  const exe = join(dir, process.platform === 'win32' ? 'Figma.exe' : 'Figma');
  writeFileSync(exe, '');
  const oldExe = process.env.FIGMA_EXE;
  const oldExecutable = process.env.FIGMA_EXECUTABLE;
  process.env.FIGMA_EXE = exe;
  delete process.env.FIGMA_EXECUTABLE;
  try {
    assert.equal(findDefaultFigmaExe(), exe);
    assert.equal(findFigmaExe(), exe);
  } finally {
    if (oldExe === undefined) delete process.env.FIGMA_EXE;
    else process.env.FIGMA_EXE = oldExe;
    if (oldExecutable === undefined) delete process.env.FIGMA_EXECUTABLE;
    else process.env.FIGMA_EXECUTABLE = oldExecutable;
    rmSync(dir, { recursive: true, force: true });
  }
});
