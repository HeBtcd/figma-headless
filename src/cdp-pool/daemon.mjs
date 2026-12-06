import { pathToFileURL } from 'node:url';
import { openPipeWsBridge } from './pipe-ws-bridge.mjs';
import { removeInstanceRecord, sanitizeInstanceId, writeInstanceRecord } from './registry.mjs';

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  const b64 = process.env.FH_DAEMON_CONFIG_B64 || '';
  if (!b64) {
    process.stderr.write('cdp-pool/daemon: missing FH_DAEMON_CONFIG_B64\n');
    process.exit(2);
  }
  const cfg = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  const instanceId = sanitizeInstanceId(cfg.instanceId || 'default');
  const rootDir = cfg.rootDir || null;
  let bridge = null;
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    removeInstanceRecord(instanceId, rootDir);
    if (bridge) await bridge.close().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    bridge = await openPipeWsBridge({
      exe: cfg.exe,
      args: cfg.args || [],
      env: cfg.env,
      port: cfg.port ?? 0,
      windowsHide: Boolean(cfg.windowsHide),
      onShutdown: shutdown,
      healthInfo: async () => {
        const res = await bridge.sendRaw('Target.getTargets', {}, 3000);
        if (!res.ok) {
          throw new Error(res.error?.message || 'Target.getTargets failed');
        }
        const infos = Array.isArray(res.result?.targetInfos) ? res.result.targetInfos : [];
        const page = infos.find((t) => t.type === 'page') || null;
        return {
          service: cfg.serviceName || 'cdp-pool-daemon',
          instanceId,
          engine: cfg.engine || 'chromium',
          daemonPid: process.pid,
          browserPid: bridge.pid,
          targetUrl: page?.url || null,
          targetId: page?.targetId || null,
        };
      },
    });

    await bridge.sendRaw('Browser.getVersion', {}, 8000);
    if (Array.isArray(cfg.cookies) && cfg.cookies.length > 0) {
      const cookieRes = await bridge.sendRaw('Storage.setCookies', { cookies: cfg.cookies }, 5000);
      if (!cookieRes.ok) {
        throw new Error(cookieRes.error?.message || 'Storage.setCookies failed');
      }
    }
    writeInstanceRecord(
      {
        instanceId,
        service: cfg.serviceName || 'cdp-pool-daemon',
        engine: cfg.engine || 'chromium',
        host: '127.0.0.1',
        port: bridge.port,
        daemonPid: process.pid,
        browserPid: bridge.pid,
        httpEndpoint: bridge.httpEndpoint,
        wsEndpoint: bridge.wsEndpoint,
      },
      rootDir,
    );

    bridge.exitPromise.then(() => shutdown());
  } catch (err) {
    removeInstanceRecord(instanceId, rootDir);
    process.stderr.write(`cdp-pool/daemon: ${err?.message || err}\n`);
    process.exit(3);
  }
}
