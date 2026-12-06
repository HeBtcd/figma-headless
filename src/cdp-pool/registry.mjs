import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export function sanitizeInstanceId(id = 'default') {
  const raw = String(id || 'default').trim();
  const safe = raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe || 'default';
}

export function instancesRootDir(overrideDir = null) {
  if (overrideDir) return resolve(overrideDir);
  if (process.env.CDP_POOL_INSTANCES_DIR) return resolve(process.env.CDP_POOL_INSTANCES_DIR);
  if (process.env.FIGMA_HEADLESS_INSTANCES_DIR) return resolve(process.env.FIGMA_HEADLESS_INSTANCES_DIR);
  const base = process.env.LOCALAPPDATA || process.env.TMPDIR || tmpdir();
  return join(base, 'figma-headless', 'instances');
}

export function instanceRecordPath(instanceId = 'default', rootDir = null) {
  return join(instancesRootDir(rootDir), `${sanitizeInstanceId(instanceId)}.json`);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

export function writeInstanceRecord(record, rootDir = null) {
  const id = sanitizeInstanceId(record?.instanceId || 'default');
  const dir = instancesRootDir(rootDir);
  mkdirSync(dir, { recursive: true });
  const target = instanceRecordPath(id, dir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const payload = { ...record, instanceId: id, updatedAt: new Date().toISOString() };
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  try {
    renameSync(tmp, target);
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY') {
      writeFileSync(target, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      try { unlinkSync(tmp); } catch {}
    } else {
      try { unlinkSync(tmp); } catch {}
      throw err;
    }
  }
  return payload;
}

export function removeInstanceRecord(instanceId = 'default', rootDir = null) {
  const target = instanceRecordPath(instanceId, rootDir);
  try {
    unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

export function readInstanceRecord(instanceId = 'default', rootDir = null) {
  const target = instanceRecordPath(instanceId, rootDir);
  if (!existsSync(target)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(target, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.daemonPid && !isPidAlive(parsed.daemonPid)) {
    return null;
  }
  return parsed;
}

export function listInstances({ rootDir = null } = {}) {
  const dir = instancesRootDir(rootDir);
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir).filter((f) => f.endsWith('.json'));
  const out = [];
  for (const file of entries) {
    const id = file.slice(0, -'.json'.length);
    const rec = readInstanceRecord(id, dir);
    if (rec) out.push(rec);
  }
  return out.sort((a, b) => String(a.instanceId).localeCompare(String(b.instanceId)));
}

export function findDefaultChromiumExe() {
  const envExe = process.env.CHROMIUM_EXE || process.env.CHROME_EXE || process.env.EDGE_EXE;
  if (envExe && existsSync(envExe)) return envExe;
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    const sysDriveRoot = process.env.SystemDrive ? `${process.env.SystemDrive}${sep}` : '';
    const pf86 = process.env['ProgramFiles(x86)'] || (sysDriveRoot ? join(sysDriveRoot, 'Program Files (x86)') : '');
    const pf = process.env.ProgramFiles || (sysDriveRoot ? join(sysDriveRoot, 'Program Files') : '');
    const candidates = [
      pf86 && join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      pf && join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      pf && join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      pf86 && join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && join(local, 'Chromium', 'Application', 'chrome.exe'),
    ].filter(Boolean);
    return candidates.find(existsSync) ?? null;
  }
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
    return candidates.find(existsSync) ?? null;
  }
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ];
  return candidates.find(existsSync) ?? null;
}
