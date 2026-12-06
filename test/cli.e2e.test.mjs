import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, deflateSync } from 'node:zlib';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(REPO_ROOT, 'bin', 'figma-cli');

function runCliSync(args, extraOpts = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 15000,
      ...extraOpts,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

function runPipeAsync(args, lines, timeoutMs = 25000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, 'pipe', ...args], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (d) => stdoutChunks.push(d));
    child.stderr.on('data', (d) => stderrChunks.push(d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`figma-cli pipe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({
        status: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    for (const line of lines) {
      child.stdin.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n');
    }
    child.stdin.end();
  });
}

function parseEnvelope(res, expectedStatus = 0) {
  assert.equal(res.status, expectedStatus, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function u32le(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return b;
}

function u32be(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function varuint(v) {
  const out = [];
  let n = v >>> 0;
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n !== 0) byte |= 0x80;
    out.push(byte);
  } while (n !== 0);
  return Uint8Array.from(out);
}

function varint(v) {
  const zigzag = ((v << 1) ^ (v >> 31)) >>> 0;
  return varuint(zigzag);
}

function makeWasmSection(id, payload) {
  return concatBytes([Uint8Array.of(id), varuint(payload.length), payload]);
}

function buildWasmFixture(labelText) {
  const enc = new TextEncoder();
  const expName = enc.encode('main');
  const labelBytes = enc.encode(labelText);
  const customNameStr = enc.encode('name');
  const fn0Name = enc.encode('fn_main');
  const nameFuncSub = concatBytes([Uint8Array.of(1), varuint(0), varuint(fn0Name.length), fn0Name]);
  const namePayload = concatBytes([
    varuint(customNameStr.length),
    customNameStr,
    Uint8Array.of(1),
    varuint(nameFuncSub.length),
    nameFuncSub,
  ]);

  const typePayload = Uint8Array.of(1, 0x60, 0, 0);
  const funcPayload = Uint8Array.of(1, 0);
  const memPayload = Uint8Array.of(1, 0, 1);
  const exportPayload = concatBytes([Uint8Array.of(1), varuint(expName.length), expName, Uint8Array.of(0), varuint(0)]);
  const body = Uint8Array.of(0, 0x10, 0x00, 0x0b);
  const codePayload = concatBytes([Uint8Array.of(1), varuint(body.length), body]);
  const dataPayload = concatBytes([
    Uint8Array.of(1, 0, 0x41, 0x00, 0x0b),
    varuint(labelBytes.length),
    labelBytes,
  ]);

  return concatBytes([
    Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00),
    makeWasmSection(1, typePayload),
    makeWasmSection(3, funcPayload),
    makeWasmSection(5, memPayload),
    makeWasmSection(7, exportPayload),
    makeWasmSection(10, codePayload),
    makeWasmSection(11, dataPayload),
    makeWasmSection(0, namePayload),
  ]);
}

function buildAsarFixture(files) {
  const enc = new TextEncoder();
  const tree = { files: {} };
  const blobs = [];
  let offset = 0;
  for (const [name, content] of files) {
    const bytes = enc.encode(content);
    tree.files[name] = { size: bytes.length, offset: String(offset) };
    blobs.push(bytes);
    offset += bytes.length;
  }
  const jsonBytes = enc.encode(JSON.stringify(tree));
  const paddedLen = (jsonBytes.length + 3) & ~3;
  const headerJson = new Uint8Array(paddedLen);
  headerJson.set(jsonBytes, 0);
  const pickle = concatBytes([
    u32le(4),
    u32le(paddedLen + 8),
    u32le(paddedLen + 4),
    u32le(jsonBytes.length),
    headerJson,
  ]);
  return concatBytes([pickle, ...blobs]);
}

function buildKiwiFixtures() {
  const enc = new TextEncoder();
  const schema = concatBytes([
    varuint(1),
    enc.encode('Doc\0'),
    Uint8Array.of(2),
    varuint(1),
    enc.encode('title\0'),
    varint(-6),
    Uint8Array.of(0),
    varuint(1),
  ]);
  const message = concatBytes([
    varuint(1),
    enc.encode('roundtrip\0'),
    varuint(0),
  ]);
  const c0 = deflateRawSync(schema);
  const c1 = deflateRawSync(message);
  const fig = concatBytes([
    enc.encode('fig-kiwi'),
    u32le(1),
    u32le(c0.length),
    c0,
    u32le(c1.length),
    c1,
  ]);
  return { schema, message, fig };
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function pngChunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const body = concatBytes([typeBytes, data]);
  let crc = 0xffffffff;
  for (let i = 0; i < body.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ body[i]) & 0xff] ^ (crc >>> 8);
  }
  return concatBytes([u32be(data.length), body, u32be((crc ^ 0xffffffff) >>> 0)]);
}

function buildPngRgba2x2(rgbaPixels) {
  const ihdr = concatBytes([
    u32be(2),
    u32be(2),
    Uint8Array.of(8, 6, 0, 0, 0),
  ]);
  const scanlines = Uint8Array.from([
    0, ...rgbaPixels.slice(0, 8),
    0, ...rgbaPixels.slice(8, 16),
  ]);
  const idat = deflateSync(scanlines);
  return concatBytes([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function findExecutableOnPath(names) {
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const dir of pathDirs) {
    for (const name of names) {
      const hasExtension = process.platform !== 'win32' || extensions.some((ext) => name.toLowerCase().endsWith(ext.toLowerCase()));
      const variants = hasExtension ? [name] : extensions.map((ext) => `${name}${ext.toLowerCase()}`);
      for (const variant of variants) {
        const candidate = join(dir, variant);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function findChromiumBrowser() {
  if (process.env.FIGMA_HEADLESS_BROWSER) return process.env.FIGMA_HEADLESS_BROWSER;
  const names = process.platform === 'win32'
    ? ['msedge.exe', 'chrome.exe', 'chromium.exe']
    : ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge'];
  const onPath = findExecutableOnPath(names);
  if (onPath) return onPath;

  const candidates = [];
  if (process.platform === 'win32') {
    const programRoots = [
      process.env['ProgramFiles(x86)'],
      process.env.ProgramFiles,
      process.env.ProgramW6432,
    ].filter(Boolean);
    for (const root of new Set(programRoots)) {
      candidates.push(
        join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(root, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }
  return candidates.find((p) => existsSync(p)) ?? null;
}

test('CLI help, schema, hash, and diff work end-to-end across subprocesses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fh-e2e-core-'));
  try {
    const helpRes = runCliSync(['help']);
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /figma-cli wasm parse/);

    const schemaRes = runCliSync(['schema']);
    assert.equal(schemaRes.status, 0);
    const schema = JSON.parse(schemaRes.stdout);
    assert.equal(schema.title, 'figma-cli JSONL Protocol Schema');

    const fileA = join(dir, 'a.json');
    const fileB = join(dir, 'b.json');
    writeFileSync(fileA, '{"b":2,"a":1,"ts":{"v":100}}\n');
    writeFileSync(fileB, '{"a":1,"b":2,"ts":{"v":999}}\n');

    const hashRes = parseEnvelope(runCliSync(['hash', fileA, '--canonical-json']));
    assert.equal(hashRes.ok, true);
    assert.equal(hashRes.result.mode, 'canonical_json');

    const diffRes = parseEnvelope(runCliSync(['diff', fileA, fileB, '--opaque-path', '/ts']));
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.result.equal, false);
    assert.deepEqual(diffRes.result.diffs, [{ path: '/ts', a: { v: 100 }, b: { v: 999 } }]);

    const missingRes = parseEnvelope(runCliSync(['hash', join(dir, 'missing.json')]), 1);
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.kind, 'io_error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI wasm, asar, js, kiwi, fig, and png subcommands decode and diff real binary files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fh-e2e-bin-'));
  try {
    const wasmA = join(dir, 'a.wasm');
    const wasmB = join(dir, 'b.wasm');
    const wasmBytesA = buildWasmFixture('figma_node_alpha');
    const wasmBytesB = buildWasmFixture('figma_node_beta');
    writeFileSync(wasmA, wasmBytesA);
    writeFileSync(wasmB, wasmBytesB);

    const wp = parseEnvelope(runCliSync(['wasm', 'parse', wasmA, '--details']));
    assert.equal(wp.ok, true);
    assert.equal(wp.result.counts.definedFunctions, 1);

    const ws = parseEnvelope(runCliSync(['wasm', 'symbols', wasmA, '--contains', 'fn_']));
    assert.equal(ws.ok, true);
    assert.ok(ws.result.functions.some((s) => s.debugName === 'fn_main'));

    const wstr = parseEnvelope(runCliSync(['wasm', 'strings', wasmA, '--contains', 'alpha']));
    assert.equal(wstr.ok, true);
    assert.ok(wstr.result.items.some((s) => s.text.includes('figma_node_alpha')));

    const wcalls = parseEnvelope(runCliSync(['wasm', 'calls', wasmA, '0']));
    assert.equal(wcalls.ok, true);
    assert.equal(wcalls.result.functions.length, 1);

    const wdis = parseEnvelope(runCliSync(['wasm', 'disasm', wasmA, '0']));
    assert.equal(wdis.ok, true);
    assert.ok(wdis.result.instructions.length > 0);

    const wdiff = parseEnvelope(runCliSync(['wasm', 'diff', wasmA, wasmB]));
    assert.equal(wdiff.ok, true);
    assert.equal(wdiff.result.summary.identical, false);

    const bundlePath = join(dir, 'bundle.bin');
    const carveDir = join(dir, 'carved');
    writeFileSync(bundlePath, concatBytes([Uint8Array.from([1, 2, 3, 4]), wasmBytesA, Uint8Array.from([9, 8])]));
    const wcarve = parseEnvelope(runCliSync(['wasm', 'carve', bundlePath, '--out-dir', carveDir]));
    assert.equal(wcarve.ok, true);
    assert.equal(wcarve.result.count, 1);
    assert.equal(existsSync(wcarve.result.modules[0].outPath), true);

    const asarA = join(dir, 'a.asar');
    const asarB = join(dir, 'b.asar');
    writeFileSync(asarA, buildAsarFixture([['hello.txt', 'world']]));
    writeFileSync(asarB, buildAsarFixture([['hello.txt', 'changed']]));

    const atree = parseEnvelope(runCliSync(['asar', 'tree', asarA, '--hash']));
    assert.equal(atree.ok, true);
    assert.equal(atree.result.files[0].path, 'hello.txt');

    const aread = parseEnvelope(runCliSync(['asar', 'read', asarA, 'hello.txt', '--encoding', 'utf8']));
    assert.equal(aread.ok, true);
    assert.equal(aread.result.data, 'world');

    const adiff = parseEnvelope(runCliSync(['asar', 'diff', asarA, asarB]));
    assert.equal(adiff.ok, true);
    assert.equal(adiff.result.summary.identical, false);

    const jsFile = join(dir, 'chunk.js');
    writeFileSync(
      jsFile,
      'self["webpackChunk_test"] = self["webpackChunk_test"] || [];\nself["webpackChunk_test"].push([[1], { 42: function(e, t, r) { return targetFn(7); } }]);\n',
    );
    const jchunks = parseEnvelope(runCliSync(['js', 'chunks', jsFile]));
    assert.equal(jchunks.ok, true);
    assert.equal(jchunks.result.pushes.length, 1);

    const jmod = parseEnvelope(runCliSync(['js', 'module', jsFile, '42']));
    assert.equal(jmod.ok, true);
    assert.match(jmod.result.source, /targetFn/);

    const jcalls = parseEnvelope(runCliSync(['js', 'calls', jsFile, 'targetFn']));
    assert.equal(jcalls.ok, true);
    assert.equal(jcalls.result.sites.length, 1);

    const { schema, message, fig } = buildKiwiFixtures();
    const kSchema = join(dir, 'schema.kiwi');
    const kMsg = join(dir, 'msg.kiwi');
    const figFile = join(dir, 'doc.fig');
    writeFileSync(kSchema, schema);
    writeFileSync(kMsg, message);
    writeFileSync(figFile, fig);

    const ks = parseEnvelope(runCliSync(['kiwi', 'schema', kSchema]));
    assert.equal(ks.ok, true);
    assert.equal(ks.result.definitions[0].name, 'Doc');

    const kd = parseEnvelope(runCliSync(['kiwi', 'decode', kSchema, kMsg, '--root-type', 'Doc']));
    assert.equal(kd.ok, true);
    assert.equal(kd.result.data.title, 'roundtrip');

    const fp = parseEnvelope(runCliSync(['fig', 'parse', figFile]));
    assert.equal(fp.ok, true);
    assert.equal(fp.result.chunkCount, 2);

    const fd = parseEnvelope(runCliSync(['fig', 'decode', figFile, '--root-type', 'Doc']));
    assert.equal(fd.ok, true);
    assert.equal(fd.result.data.title, 'roundtrip');

    const pngA = join(dir, 'a.png');
    const pngB = join(dir, 'b.png');
    writeFileSync(pngA, buildPngRgba2x2([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]));
    writeFileSync(pngB, buildPngRgba2x2([255, 0, 0, 255, 0, 254, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]));

    const pdStrict = parseEnvelope(runCliSync(['png', 'diff', pngA, pngB]));
    assert.equal(pdStrict.ok, true);
    assert.equal(pdStrict.result.identical, false);
    assert.equal(pdStrict.result.diffPixels, 1);
    assert.equal(pdStrict.result.maxChannelDiff, 1);

    const pdTol = parseEnvelope(runCliSync(['png', 'diff', pngA, pngB, '--max-channel-delta', '2']));
    assert.equal(pdTol.ok, true);
    assert.equal(pdTol.result.identical, true);
    assert.equal(pdTol.result.diffPixels, 0);
    assert.equal(pdTol.result.maxChannelDiff, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI pipe JSONL processes static streams and rejects live ops without browser carrier', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fh-e2e-pipe-'));
  try {
    const jsonPath = join(dir, 'sample.json');
    writeFileSync(jsonPath, '{"z":1,"a":2}\n');

    const res = await runPipeAsync([], [
      { id: 'h1', op: 'hash', path: jsonPath, canonicalJson: true },
      { id: 'l1', op: 'cdp.send', method: 'Browser.getVersion' },
      '{invalid json',
    ]);
    assert.equal(res.status, 1);
    const lines = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 3);
    assert.equal(lines[0].ok, true);
    assert.equal(lines[0].id, 'h1');
    assert.equal(lines[1].ok, false);
    assert.equal(lines[1].kind, 'no_live_carrier');
    assert.equal(lines[2].ok, false);
    assert.equal(lines[2].kind, 'parse_error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI pipe drives real headless Chromium CDP session against live HTTP server and captures PNG', async () => {
  const browserExe = findChromiumBrowser();
  assert.ok(browserExe, 'Chromium/Edge browser executable required for live CDP E2E test');

  const dir = mkdtempSync(join(tmpdir(), 'fh-e2e-cdp-'));
  const shotPath = join(dir, 'page.png');
  const server = http.createServer((req, res) => {
    if (req.url === '/data.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, marker: 'live-cdp' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body style="margin:0;background:#112233"><h1>fh-e2e</h1></body></html>');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  let child = null;
  try {
    child = spawn(
      process.execPath,
      [
        CLI_PATH,
        'pipe',
        '--executable',
        browserExe,
        '--user-data-dir',
        join(dir, 'profile'),
        '--arg',
        '--headless=new',
        '--arg',
        '--disable-gpu',
      ],
      { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );

    const pending = new Map();
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const idx = buf.indexOf('\n');
        if (idx === -1) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const waiter = pending.get(msg.id);
        if (waiter) {
          pending.delete(msg.id);
          waiter(msg);
        }
      }
    });

    const rpc = (msg) =>
      new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(() => rejectWait(new Error(`RPC timeout for ${msg.op}`)), 20000);
        pending.set(msg.id, (reply) => {
          clearTimeout(timer);
          resolveWait(reply);
        });
        child.stdin.write(JSON.stringify(msg) + '\n');
      });

    const info = await rpc({ id: 'info', op: 'instance.info' });
    assert.equal(info.ok, true);
    const ver = await rpc({ id: 'ver', op: 'cdp.send', method: 'Browser.getVersion' });
    assert.equal(ver.ok, true);
    assert.ok(ver.result.product);

    const created = await rpc({ id: 't', op: 'cdp.send', method: 'Target.createTarget', params: { url: 'about:blank' } });
    assert.equal(created.ok, true);
    const attached = await rpc({
      id: 'a',
      op: 'cdp.send',
      method: 'Target.attachToTarget',
      params: { targetId: created.result.targetId, flatten: true },
    });
    assert.equal(attached.ok, true);
    const sessionId = attached.result.sessionId;

    await rpc({ id: 'pe', op: 'cdp.send', sessionId, method: 'Page.enable' });
    await rpc({ id: 'nav', op: 'cdp.send', sessionId, method: 'Page.navigate', params: { url: baseUrl } });
    const loaded = await rpc({ id: 'wait', op: 'cdp.waitEvent', sessionId, method: 'Page.loadEventFired', includeBuffered: true, timeoutMs: 10000 });
    assert.equal(loaded.ok, true);

    const evaluated = await rpc({
      id: 'ev',
      op: 'cdp.send',
      sessionId,
      method: 'Runtime.evaluate',
      params: {
        expression: `fetch(${JSON.stringify(baseUrl + 'data.json')}).then(r => r.json()).then(d => document.title + ':' + d.marker)`,
        awaitPromise: true,
        returnByValue: true,
      },
    });
    assert.equal(evaluated.ok, true);
    assert.equal(evaluated.result.result.value, ':live-cdp');

    const shot = await rpc({
      id: 'ss',
      op: 'cdp.send',
      sessionId,
      method: 'Page.captureScreenshot',
      params: { format: 'png' },
      base64Field: 'data',
      outFile: shotPath,
    });
    assert.equal(shot.ok, true, JSON.stringify(shot));
    assert.equal(existsSync(shotPath), true);
    assert.ok(readFileSync(shotPath).length > 100);

    const selfDiff = parseEnvelope(runCliSync(['png', 'diff', shotPath, shotPath]));
    assert.equal(selfDiff.ok, true);
    assert.equal(selfDiff.result.identical, true);

    const exitPromise = new Promise((resExit) => child.once('close', resExit));
    child.stdin.end();
    const exitCode = await exitPromise;
    assert.equal(exitCode, 0);
    child = null;
  } finally {
    if (child && !child.killed) {
      child.kill();
    }
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
