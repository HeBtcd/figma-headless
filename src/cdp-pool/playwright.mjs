import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { openPipeWsBridge } from './pipe-ws-bridge.mjs';
import { findDefaultChromiumExe } from './registry.mjs';

export async function launchPlaywrightChromium({
  exe = null,
  userDataDir = null,
  headless = true,
  args = [],
} = {}) {
  const executablePath = exe || findDefaultChromiumExe();
  if (!executablePath) {
    throw new Error('ERR_CHROMIUM_NOT_FOUND: Chrome or Edge executable required');
  }
  const dir = userDataDir || mkdtempSync(join(tmpdir(), 'fh-pw-'));
  return chromium.launchPersistentContext(dir, {
    executablePath,
    headless,
    args,
  });
}

export async function connectSignedElectron({
  exe,
  args = ['--remote-debugging-pipe'],
  env,
  windowsHide = false,
  timeoutMs = 15000,
} = {}) {
  const bridge = await openPipeWsBridge({ exe, args, env, windowsHide });
  try {
    const browser = await chromium.connectOverCDP(bridge.httpEndpoint, { timeout: timeoutMs });
    return {
      browser,
      bridge,
      contexts: () => browser.contexts(),
      pages: () => browser.contexts().flatMap((ctx) => ctx.pages()),
      newCDPSession: (page) => page.context().newCDPSession(page),
      async close() {
        await browser.close().catch(() => {});
        await bridge.close();
      },
    };
  } catch (err) {
    await bridge.close().catch(() => {});
    throw err;
  }
}

export const connectPlaywright = connectSignedElectron;
