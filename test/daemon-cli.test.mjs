import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDaemonArgs, runDaemonCli } from '../tools/daemon.mjs';
import { findDefaultChromiumExe } from '../tools/cdp-pipe.mjs';

test('parseDaemonArgs parses takeover, instance, engine, and lifecycle flags', () => {
  const parsed = parseDaemonArgs([
    '--takeover',
    '--instance', 'worker-1',
    '--engine', 'chromium',
    '--url', 'https://example.com',
    '--headless',
  ]);
  assert.equal(parsed.takeover, true);
  assert.equal(parsed.instance, 'worker-1');
  assert.equal(parsed.engine, 'chromium');
  assert.equal(parsed.url, 'https://example.com');
  assert.equal(parsed.headless, true);
});

test('launch-figma-ai.vbs exists and reuses tools\\daemon.mjs without takeover', () => {
  const vbsPath = join(import.meta.dirname, '..', 'launch-figma-ai.vbs');
  assert.equal(existsSync(vbsPath), true);
  const src = readFileSync(vbsPath, 'utf8');
  assert.match(src, /tools\\daemon\.mjs/);
  const cmdLine = src.split(/\r?\n/).find((line) => line.startsWith('cmd =')) ?? '';
  assert.doesNotMatch(cmdLine, /--takeover/);
});

test('runDaemonCli manages multiple isolated chromium instances and stops them cleanly', async (t) => {
  if (!findDefaultChromiumExe()) {
    t.skip('No Chromium/Edge executable available');
    return;
  }
  const rootDir = mkdtempSync(join(tmpdir(), 'fh-daemon-cli-'));
  try {
    const a = await runDaemonCli([
      '--instance', 'worker-a',
      '--engine', 'chromium',
      '--headless',
      '--root-dir', rootDir,
    ]);
    assert.equal(a.ok, true);
    assert.equal(a.instanceId, 'worker-a');

    const b = await runDaemonCli([
      '--instance', 'worker-b',
      '--engine', 'chromium',
      '--headless',
      '--root-dir', rootDir,
    ]);
    assert.equal(b.ok, true);
    assert.equal(b.instanceId, 'worker-b');
    assert.notEqual(a.port, b.port);

    const status = await runDaemonCli(['--status', '--instance', 'worker-a', '--root-dir', rootDir]);
    assert.equal(status.ok, true);
    assert.equal(status.probe.ok, true);
    assert.deepEqual(status.instances.map((x) => x.instanceId), ['worker-a', 'worker-b']);

    const stopped = await runDaemonCli(['--stop', '--all', '--root-dir', rootDir]);
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped.length, 2);

    const after = await runDaemonCli(['--status', '--instance', 'worker-a', '--root-dir', rootDir]);
    assert.equal(after.instances.length, 0);
  } finally {
    await runDaemonCli(['--stop', '--all', '--root-dir', rootDir]).catch(() => {});
    rmSync(rootDir, { recursive: true, force: true });
  }
});
