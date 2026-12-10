import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  connectInstance,
  ensureInstance,
  findDefaultChromiumExe,
  findDefaultFigmaExe,
  httpsFormOfFigmaUrl,
  listInstances,
  probeInstance,
  stopInstance,
} from './cdp-pipe.mjs';

export function parseDaemonArgs(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      takeover: { type: 'boolean', default: false },
      status: { type: 'boolean', default: false },
      stop: { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
      headless: { type: 'boolean' },
      'windows-hide': { type: 'boolean' },
      instance: { type: 'string', default: 'default' },
      engine: { type: 'string', default: 'figma-desktop' },
      url: { type: 'string' },
      exe: { type: 'string' },
      port: { type: 'string' },
      cookies: { type: 'string' },
      profile: { type: 'string' },
      'root-dir': { type: 'string' },
    },
  });
  return values;
}

export async function runDaemonCli(argv = process.argv.slice(2)) {
  const opt = parseDaemonArgs(argv);
  const instanceId = opt.instance || 'default';
  const engine = opt.engine || 'figma-desktop';
  const rootDir = opt['root-dir'] ? resolve(opt['root-dir']) : null;
  const port = opt.port ? Number(opt.port) : undefined;

  if (opt.status) {
    const instances = listInstances({ rootDir });
    const probed = await probeInstance({ instanceId, rootDir, port });
    return { ok: true, instanceId, probe: probed, instances };
  }

  if (opt.stop) {
    if (opt.all) {
      const instances = listInstances({ rootDir });
      const stopped = [];
      for (const rec of instances) {
        stopped.push(await stopInstance({ instanceId: rec.instanceId, rootDir }));
      }
      return { ok: true, stopped };
    }
    const res = await stopInstance({ instanceId, rootDir, port });
    return { ok: true, instanceId, stopped: res };
  }

  const exe = opt.exe
    ? resolve(opt.exe)
    : (engine === 'chromium' ? findDefaultChromiumExe() : findDefaultFigmaExe());
  if (!exe) {
    throw new Error(`Executable not found for engine "${engine}"; pass --exe`);
  }

  const existing = await probeInstance({ instanceId, rootDir, port });
  if (existing.ok && !opt.takeover) {
    if (opt.url) {
      const pipe = await connectInstance({ instanceId, rootDir, port: existing.port });
      try {
        const opened = await pipe.openTab(engine === 'chromium' ? opt.url : httpsFormOfFigmaUrl(opt.url));
        if (!opened?.ok) throw new Error(`openTab failed on reused instance: ${JSON.stringify(opened)}`);
      } finally {
        await pipe.close().catch(() => {});
      }
    }
    return { ...existing, mode: 'daemon', reused: true, instanceId };
  }

  const res = await ensureInstance({
    instanceId,
    engine,
    exe,
    url: opt.url || undefined,
    port,
    takeOver: Boolean(opt.takeover),
    headless: opt.headless,
    windowsHide: opt['windows-hide'],
    cookiesPath: opt.cookies ? resolve(opt.cookies) : undefined,
    profileSource: opt.profile ? resolve(opt.profile) : undefined,
    rootDir,
  });
  if (!res.ok) {
    throw new Error(res.error?.message || 'ensureInstance failed');
  }
  return res;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  runDaemonCli().then((res) => {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  }).catch((err) => {
    process.stderr.write(`daemon: ${err.message}\n`);
    process.exit(1);
  });
}
