import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FIGMA_API_BOOTSTRAP,
  FIGMA_API_READY,
  connectInstance,
  ensureInstance,
  listInstances,
  openFigma,
  openPipe,
  stopInstance,
} from '../../tools/cdp-pipe.mjs';
import { canonicalJson } from '../core/canonical.mjs';
import { createDispatcher } from '../core/dispatch.mjs';
import { createRealPorts } from '../cli/main.mjs';
import { selectPageExpression } from '../../tools/action-api.mjs';
import { activateSurface, evalFacts, evalOrThrow, retargetOrThrow, useActivation } from '../../tools/activation.mjs';
import { CALL_API_SETUP, CALL_API_READY, callsExpression, findExpression, handlesExpression } from '../../tools/call-api.mjs';
import * as clipTools from '../../tools/clip.mjs';
import { documentTabs, fileKeyOf, findDocumentTab } from '../../tools/document-tab.mjs';
import { sanitizeLockKey, withFigmaLock } from '../../tools/figma-lock.mjs';
import { importFig } from '../../tools/import-fig.mjs';
import * as inputTools from '../../tools/input.mjs';
import { awaitWritable, bootApi, findFigmaExe, setupActions } from '../../tools/verbs.mjs';
import { extractFileKey } from './parse.mjs';
import { sliceCliOpSchema } from './spec.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const DEFAULT_ACTIONS_PATH = join(REPO_ROOT, 'actions.json');
const DEFAULT_INLINE_LIMIT = 16384;
const MAX_ARTIFACTS = 64;
const MAX_IDEMPOTENCY = 128;

function sha(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function makeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function buildActionsTableFromFile(inPath, outPath) {
  const { value } = JSON.parse(readFileSync(inPath, 'utf8'));
  const build = (/Figma\/([\d.]+)/.exec(value?.figma?.userAgent || '') || [])[1] ?? null;
  const actions = {};
  for (const a of value.actions || []) {
    actions[a.id] = {
      handler: a.handler,
      team: a.team,
      isEdit: a.isEdit,
      fullscreen: a.fullscreen,
      codeName: a.codeName,
      editorTypes: a.allowedEditorTypes,
      topLevelModes: a.allowedTopLevelModes,
    };
  }
  const doc = {
    about: 'Generated from probe-actions output by figma-headless.',
    figma: build,
    count: value.count,
    actions,
  };
  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true });
    writeFileSync(resolve(outPath), JSON.stringify(doc, null, 1) + '\n');
  }
  const jsCount = (value.actions || []).filter((a) => a.handler === 'js').length;
  return { figma: build, count: value.count, jsCount, nativeCount: (value.count || 0) - jsCount, outPath: outPath ? resolve(outPath) : null, doc };
}

function readLocalActionsIndex(actionsPath = DEFAULT_ACTIONS_PATH) {
  if (!existsSync(actionsPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(actionsPath, 'utf8'));
    if (!raw || typeof raw.actions !== 'object') return null;
    return Object.entries(raw.actions).map(([id, meta]) => ({ id, ...meta }));
  } catch {
    return null;
  }
}

export function createArtifactStore({ maxEntries = MAX_ARTIFACTS } = {}) {
  const items = new Map();
  let seq = 0;

  function put(value, { label = 'artifact', mimeType = 'application/json' } = {}) {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    const id = `art-${++seq}-${sha(text)}`;
    const lines = text.split('\n');
    if (items.size >= maxEntries) {
      const oldest = items.keys().next().value;
      if (oldest !== undefined) items.delete(oldest);
    }
    items.set(id, { id, label, mimeType, text, lines, byteLength: Buffer.byteLength(text, 'utf8') });
    return items.get(id);
  }

  function readSlice(id, { offset = 0, limit = 200 } = {}) {
    const entry = items.get(id);
    if (!entry) return null;
    const start = Math.max(0, Math.min(offset, entry.lines.length));
    const slice = entry.lines.slice(start, start + limit);
    const nextOffset = start + slice.length < entry.lines.length ? start + slice.length : null;
    return {
      uri: `figma://artifact/${id}`,
      mimeType: entry.mimeType,
      id,
      totalBytes: entry.byteLength,
      totalLines: entry.lines.length,
      offset: start,
      returnedLines: slice.length,
      nextCursor: nextOffset !== null ? String(nextOffset) : null,
      text: slice.join('\n'),
    };
  }

  return { put, readSlice };
}

export function projectToolResult(payload, { op, store, inlineLimitChars = DEFAULT_INLINE_LIMIT, imagePngBase64 = null, summary = null } = {}) {
  const content = [];
  if (imagePngBase64) {
    content.push({ type: 'image', data: imagePngBase64, mimeType: 'image/png' });
  }
  const serialized = JSON.stringify(payload);
  if (serialized.length <= inlineLimitChars) {
    content.push({ type: 'text', text: serialized });
    return { content, structuredContent: payload, isError: false };
  }
  const stored = store.put(payload, { label: op || 'result' });
  const compact = {
    ...(summary || {}),
    op,
    offloaded: true,
    totalBytes: stored.byteLength,
    totalLines: stored.lines.length,
    artifactUri: `figma://artifact/${stored.id}`,
    hint: 'Full payload exceeded inline limit; read slices via resources/read on resource_link.',
  };
  content.push({ type: 'text', text: JSON.stringify(compact) });
  content.push({
    type: 'resource_link',
    uri: `figma://artifact/${stored.id}`,
    name: `${op || 'result'}.json`,
    description: `Full result (${stored.lines.length} lines, ${stored.byteLength} bytes)`,
    mimeType: 'application/json',
  });
  return { content, structuredContent: compact, isError: false };
}

function createTabScopedPipe(pipe, tab) {
  if (!tab?.targetId) return pipe;
  const route = { targetId: tab.targetId, ...(tab.fileKey ? { fileKey: tab.fileKey } : {}) };
  return {
    ...pipe,
    evaluate(expr, timeoutMs = 60000) {
      return pipe.evaluate(expr, { timeoutMs, ...route });
    },
    cdp(method, params = {}, timeoutMs = 10000) {
      return pipe.cdp(method, params, { timeoutMs, ...route });
    },
    screenshot() {
      return pipe.screenshot ? pipe.screenshot(route) : pipe.cdp('Page.captureScreenshot', { format: 'png' }, { timeoutMs: 20000, ...route });
    },
    fileKey() {
      return pipe.fileKey?.(route) ?? tab.fileKey ?? null;
    },
    targetUrl() {
      return pipe.targetUrl?.(route) ?? tab.url ?? null;
    },
  };
}

export function createMcpRuntime(ports = {}) {
  const inlineLimitChars = ports.inlineLimitChars ?? DEFAULT_INLINE_LIMIT;
  const artifacts = createArtifactStore();
  const staticPorts = ports.staticPorts ?? createRealPorts(null);
  const staticDispatcher = createDispatcher(staticPorts);
  const acquireLock = ports.acquireLock ?? ((fn, opts) => withFigmaLock(fn, opts));
  const openDesktop = ports.openFigma ?? openFigma;
  const ensurePoolInstance = ports.ensureInstance ?? ensureInstance;
  const connectPoolInstance = ports.connectInstance ?? connectInstance;
  const stopPoolInstance = ports.stopInstance ?? stopInstance;
  const listPoolInstances = ports.listInstances ?? listInstances;
  const actionsFilePath = ports.actionsPath ?? DEFAULT_ACTIONS_PATH;

  const instances = new Map();
  let defaultInstanceId = 'default';
  let livePort = ports.livePort ?? null;
  let liveDispatcher = livePort ? createDispatcher(createRealPorts(livePort)) : null;
  const idempotency = new Map();

  function getOrCreateInstance(instanceId = 'default', engine = 'figma-desktop') {
    const id = sanitizeLockKey(instanceId || defaultInstanceId);
    let ctx = instances.get(id);
    if (!ctx) {
      ctx = {
        instanceId: id,
        engine,
        pipe: null,
        spawned: false,
        fenceEpoch: 0,
        lastAcceptedFence: -1,
        queue: Promise.resolve(),
        tabs: new Map(),
        activeTabKey: null,
        revokedReasons: new Map(),
      };
      instances.set(id, ctx);
    }
    return ctx;
  }

  function resolveInstance(explicitInstanceId = null, expectedFileKey = null) {
    if (explicitInstanceId) {
      const id = sanitizeLockKey(explicitInstanceId);
      return getOrCreateInstance(id);
    }
    if (expectedFileKey) {
      for (const ctx of instances.values()) {
        if (ctx.tabs.has(expectedFileKey)) return ctx;
        const pipeKey = ctx.pipe?.fileKey?.() ?? null;
        if (pipeKey === expectedFileKey) return ctx;
      }
    }
    return getOrCreateInstance(defaultInstanceId);
  }

  function upsertTab(ctx, { key, targetId = null, fileKey = null, url = null, stage = 'Attached' }) {
    const tabKey = key || fileKey || targetId || '__active__';
    const prev = ctx.tabs.get(tabKey) || {};
    const next = {
      key: tabKey,
      targetId: targetId ?? prev.targetId ?? null,
      fileKey: fileKey ?? prev.fileKey ?? null,
      url: url ?? prev.url ?? null,
      stage,
      token: stage === 'Attached' ? null : (prev.token ?? null),
      actionsBridge: stage === 'Attached' ? null : (prev.actionsBridge ?? null),
    };
    ctx.tabs.set(tabKey, next);
    ctx.activeTabKey = tabKey;
    return next;
  }

  if (ports.initialPipe) {
    const ctx = getOrCreateInstance(ports.initialInstanceId || 'default', ports.initialPipe.engine?.() || 'figma-desktop');
    ctx.pipe = ports.initialPipe;
    const key = ports.initialFileKey ?? ports.initialPipe.fileKey?.() ?? '__initial__';
    upsertTab(ctx, {
      key,
      fileKey: ports.initialFileKey ?? ports.initialPipe.fileKey?.() ?? null,
      url: ports.initialPipe.targetUrl?.() ?? null,
      stage: ports.initialWritable ? 'Writable' : 'Attached',
    });
  }

  function activeTabOf(ctx) {
    if (!ctx.activeTabKey) return null;
    return ctx.tabs.get(ctx.activeTabKey) ?? null;
  }

  function invalidateHandle(ctx, reason) {
    ctx.revokedReasons.set(ctx.fenceEpoch, reason);
    ctx.fenceEpoch += 1;
    for (const tab of ctx.tabs.values()) {
      tab.token = null;
      tab.actionsBridge = null;
      tab.stage = ctx.pipe && (ctx.pipe.connected?.() ?? true) ? 'Attached' : 'Detached';
    }
  }

  function clearPipeSession(ctx, reason) {
    ctx.revokedReasons.set(ctx.fenceEpoch, reason);
    ctx.fenceEpoch += 1;
    ctx.pipe = null;
    ctx.tabs.clear();
    ctx.activeTabKey = null;
  }

  function serializeInstance(ctx, fn) {
    const next = ctx.queue.then(fn, fn);
    ctx.queue = next.catch(() => {});
    return next;
  }

  function withFenceGuard(ctx, cmdFenceEpoch, fn) {
    return acquireLock(
      async (lockMeta) => {
        const externalEpoch = lockMeta?.fenceEpoch;
        if (typeof externalEpoch === 'number' && externalEpoch > ctx.fenceEpoch) {
          ctx.fenceEpoch = externalEpoch;
        }
        if (cmdFenceEpoch !== null && cmdFenceEpoch !== undefined && cmdFenceEpoch !== ctx.fenceEpoch) {
          throw makeError(
            'STALE_FENCE_EPOCH',
            `Stale fenceEpoch ${cmdFenceEpoch}; current live fenceEpoch for "${ctx.instanceId}" is ${ctx.fenceEpoch}`,
            { currentFenceEpoch: ctx.fenceEpoch, instanceId: ctx.instanceId, reason: ctx.revokedReasons.get(cmdFenceEpoch) ?? 'preempted_or_reset' },
          );
        }
        if (typeof externalEpoch === 'number' && externalEpoch < ctx.lastAcceptedFence) {
          throw makeError(
            'STALE_FENCE_EPOCH',
            `Lock lease epoch ${externalEpoch} is older than last accepted epoch ${ctx.lastAcceptedFence}`,
            { lastAcceptedFence: ctx.lastAcceptedFence, externalEpoch, instanceId: ctx.instanceId },
          );
        }
        const runningEpoch = ctx.fenceEpoch;
        if (runningEpoch > ctx.lastAcceptedFence) ctx.lastAcceptedFence = runningEpoch;
        return fn(runningEpoch);
      },
      { label: `figma-mcp:${ctx.instanceId}`, instanceId: ctx.instanceId },
    );
  }

  async function ensureLivePipeConnected(ctx) {
    if (!ctx.pipe) {
      throw makeError('NOT_ATTACHED', `No active session on instance "${ctx.instanceId}". Call doc_session(op="open"|"attach"|"spawn_instance") first.`, {
        instanceId: ctx.instanceId,
      });
    }
    if (typeof ctx.pipe.connected === 'function' && !ctx.pipe.connected()) {
      clearPipeSession(ctx, 'pipe_disconnected');
      throw makeError('TRANSPORT_LOST', `CDP pipe disconnected for instance "${ctx.instanceId}". Re-open or attach with doc_session.`, {
        instanceId: ctx.instanceId,
      });
    }
    return ctx.pipe;
  }

  async function verifyTargetMatch(ctx, expectedFileKey) {
    const pipe = await ensureLivePipeConnected(ctx);
    let tab = expectedFileKey ? (ctx.tabs.get(expectedFileKey) ?? null) : activeTabOf(ctx);

    if ((!tab || !tab.targetId) && typeof pipe.listSessions === 'function') {
      const sessInfo = await Promise.resolve().then(() => pipe.listSessions()).catch(() => null);
      const hit = expectedFileKey
        ? sessInfo?.sessions?.find((s) => s.fileKey === expectedFileKey)
        : (sessInfo?.sessions?.find((s) => s.targetId === sessInfo.activeTargetId) ?? sessInfo?.sessions?.[0]);
      if (hit) {
        tab = upsertTab(ctx, {
          key: expectedFileKey || hit.fileKey || hit.targetId,
          targetId: hit.targetId,
          fileKey: hit.fileKey ?? expectedFileKey,
          url: hit.url,
          stage: tab?.stage ?? 'Attached',
        });
      }
    }

    const routeOpts = tab?.targetId ? { targetId: tab.targetId, fileKey: expectedFileKey } : null;
    let actualKey = pipe.fileKey?.(routeOpts) ?? tab?.fileKey ?? null;
    const url = pipe.targetUrl?.(routeOpts) ?? tab?.url ?? null;
    if (!actualKey && url) actualKey = extractFileKey(url)?.key ?? null;

    if (expectedFileKey && actualKey && actualKey !== expectedFileKey) {
      invalidateHandle(ctx, 'target_drift');
      throw makeError(
        'TARGET_DRIFT',
        `Active tab on "${ctx.instanceId}" is "${actualKey}", expected "${expectedFileKey}". Re-attach before mutating.`,
        { instanceId: ctx.instanceId, expectedFileKey, actualFileKey: actualKey, url, currentFenceEpoch: ctx.fenceEpoch },
      );
    }
    if (!actualKey) {
      throw makeError('NO_TARGET_KEY', 'Cannot determine active document fileKey; re-attach with doc_session.');
    }
    if (!tab) {
      tab = upsertTab(ctx, { key: actualKey, fileKey: actualKey, url, stage: 'Attached' });
    }
    return { pipe, tab, scopedPipe: createTabScopedPipe(pipe, tab), actualKey };
  }

  async function ensureWritableReady(ctx, expectedFileKey) {
    const { pipe, tab, scopedPipe, actualKey } = await verifyTargetMatch(ctx, expectedFileKey);
    if (tab.stage !== 'Writable') {
      throw makeError(
        'NOT_WRITABLE',
        `Session for "${actualKey}" on "${ctx.instanceId}" is in stage "${tab.stage}", not "Writable". Run doc_session(op="await_writable") or open/attach first.`,
        { stage: tab.stage, fileKey: actualKey, instanceId: ctx.instanceId, currentFenceEpoch: ctx.fenceEpoch },
      );
    }
    const readyFacts = await evalFacts(scopedPipe, FIGMA_API_READY, 10000);
    if (readyFacts.error || readyFacts.result?.value !== true) {
      tab.stage = 'Attached';
      tab.token = null;
      tab.actionsBridge = null;
      ctx.fenceEpoch += 1;
      throw makeError(
        'API_NOT_READY',
        'Plugin API is not ready on target tab. Run doc_session(op="await_writable") before mutating.',
        { details: readyFacts.error ?? readyFacts.result?.value ?? null, currentFenceEpoch: ctx.fenceEpoch },
      );
    }
    return { pipe, tab, scopedPipe, actualKey };
  }

  async function ensureActivationToken(ctx, tab, scopedPipe, expectedFileKey) {
    await verifyTargetMatch(ctx, expectedFileKey);
    if (!tab.token) {
      const minted = await activateSurface(scopedPipe, tab.targetId ?? expectedFileKey, { surface: 'document' });
      if (minted.error) {
        throw makeError('ACTIVATION_FAILED', `Surface activation failed: ${minted.error.kind}`, {
          evidence: minted.error.evidence,
        });
      }
      tab.token = minted;
      return tab.token;
    }
    const used = await useActivation(tab.token);
    if (used.error) {
      tab.token = null;
      throw makeError('ACTIVATION_FAILED', `Surface revalidation failed: ${used.error.kind}`, {
        evidence: used.error.evidence,
      });
    }
    tab.token = used.token;
    return tab.token;
  }

  async function ensureActionsBridge(tab, scopedPipe) {
    if (tab.actionsBridge) return tab.actionsBridge;
    const setup = await setupActions(scopedPipe);
    if (setup.error) {
      throw makeError('ACTION_SETUP_FAILED', `Failed to initialize action bridge: ${setup.error.kind}`, {
        evidence: setup.error.evidence,
      });
    }
    tab.actionsBridge = setup;
    return tab.actionsBridge;
  }

  function runWithIdempotency(toolName, idempotencyKey, payloadForHash, fn) {
    if (!idempotencyKey) return fn();
    const cacheKey = `${toolName}:${idempotencyKey}`;
    const fingerprint = sha(canonicalJson(payloadForHash));
    const hit = idempotency.get(cacheKey);
    if (hit) {
      if (hit.fingerprint !== fingerprint) {
        throw makeError(
          'IDEMPOTENCY_CONFLICT',
          `idempotencyKey "${idempotencyKey}" already used with different arguments`,
        );
      }
      return Promise.resolve({
        ...hit.result,
        _meta: { ...(hit.result._meta || {}), replayed: true },
      });
    }
    return fn().then((res) => {
      if (idempotency.size >= MAX_IDEMPOTENCY) {
        const oldest = idempotency.keys().next().value;
        if (oldest !== undefined) idempotency.delete(oldest);
      }
      idempotency.set(cacheKey, { fingerprint, result: res });
      return res;
    });
  }

  async function runStatic(cmd) {
    if (cmd.op === 'actions.build_table') {
      const built = buildActionsTableFromFile(cmd.inPath, cmd.outPath ?? null);
      return projectToolResult(built, {
        op: cmd.op,
        store: artifacts,
        inlineLimitChars,
        summary: { figma: built.figma, count: built.count, outPath: built.outPath },
      });
    }

    let req = cmd.cliRequest;
    let managedOutDir = null;
    if (req.op === 'wasm.carve' && req.outDir === undefined) {
      managedOutDir = join(tmpdir(), 'figma-headless-mcp-carve', sha(`${req.path}:${Date.now()}`));
      req = { ...req, outDir: managedOutDir };
    }

    const resp = await staticDispatcher.dispatch(req);
    if (!resp.ok) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              op: cmd.op,
              kind: resp.kind,
              error: resp.error,
              opSchema: sliceCliOpSchema(cmd.op),
            }),
          },
        ],
      };
    }

    const payload = managedOutDir ? { ...resp.result, managedSandbox: true } : resp.result;
    return projectToolResult(payload, {
      op: cmd.op,
      store: artifacts,
      inlineLimitChars,
      summary: payload && typeof payload === 'object' ? { count: payload.count, byteLength: payload.byteLength } : null,
    });
  }

  async function runInspectLive(cmd) {
    if (cmd.op === 'list_instances') {
      const pool = listPoolInstances();
      const attached = [...instances.values()].map((c) => ({
        instanceId: c.instanceId,
        engine: c.engine,
        connected: Boolean(c.pipe && (c.pipe.connected?.() ?? true)),
        fenceEpoch: c.fenceEpoch,
        tabs: [...c.tabs.values()].map((t) => ({ key: t.key, targetId: t.targetId, fileKey: t.fileKey, stage: t.stage })),
      }));
      return projectToolResult({ pool, attached }, { op: 'list_instances', store: artifacts, inlineLimitChars });
    }

    const ctx = resolveInstance(cmd.instanceId, cmd.targetKey);
    return serializeInstance(ctx, async () => {
      if (cmd.op === 'cdp.fetchLog' || cmd.op === 'cdp.wsLog') {
        if (!liveDispatcher) {
          throw makeError('NO_LIVE_CARRIER', `Op "${cmd.op}" requires a live CDP carrier session`);
        }
        const resp = await liveDispatcher.dispatch(cmd.cliRequest);
        if (!resp.ok) throw makeError(resp.kind || 'CDP_ERROR', resp.error?.message || 'CDP log failed', resp.error);
        return projectToolResult(resp.result, { op: cmd.op, store: artifacts, inlineLimitChars });
      }

      if (cmd.op === 'actions_list') {
        const search = typeof cmd.query.search === 'string' ? cmd.query.search : '';
        const offset = Number.isInteger(cmd.query.offset) ? cmd.query.offset : Number(cmd.query.cursor || 0) || 0;
        const limit = Number.isInteger(cmd.query.limit) ? cmd.query.limit : 100;
        let names = null;
        if (ctx.pipe) {
          const tab = activeTabOf(ctx);
          const scopedPipe = createTabScopedPipe(ctx.pipe, tab);
          const setup = await ensureActionsBridge(tab ?? upsertTab(ctx, { key: '__active__' }), scopedPipe);
          const r = await setup.names();
          if (!r.error) names = (r.result?.value || []).map((id) => ({ id }));
        }
        if (!names) names = readLocalActionsIndex(actionsFilePath) || [];
        const filtered = search ? names.filter((x) => x.id.toLowerCase().includes(search.toLowerCase())) : names;
        const slice = filtered.slice(offset, offset + limit);
        const nextCursor = offset + slice.length < filtered.length ? String(offset + slice.length) : null;
        return projectToolResult(
          { total: filtered.length, offset, nextCursor, items: slice },
          { op: cmd.op, store: artifacts, inlineLimitChars },
        );
      }

      if (cmd.op === 'instance.info' && liveDispatcher) {
        const resp = await liveDispatcher.dispatch({ op: 'instance.info' });
        if (resp.ok) return projectToolResult(resp.result, { op: cmd.op, store: artifacts, inlineLimitChars });
      }

      const pipe = await ensureLivePipeConnected(ctx);
      if (cmd.op === 'instance.info') {
        const curTab = activeTabOf(ctx);
        return projectToolResult(
          {
            instanceId: ctx.instanceId,
            engine: pipe.engine?.() ?? ctx.engine,
            stage: curTab?.stage ?? 'Attached',
            fenceEpoch: ctx.fenceEpoch,
            fileKey: pipe.fileKey?.() ?? curTab?.fileKey ?? null,
            targetUrl: pipe.targetUrl?.() ?? curTab?.url ?? null,
            mode: pipe.mode?.() ?? 'pipe',
            pid: pipe.pid?.() ?? null,
            connected: pipe.connected?.() ?? true,
          },
          { op: cmd.op, store: artifacts, inlineLimitChars },
        );
      }

      if (cmd.op === 'list_sessions') {
        const remote = typeof pipe.listSessions === 'function'
          ? await Promise.resolve().then(() => pipe.listSessions())
          : { activeTargetId: activeTabOf(ctx)?.targetId ?? null, sessions: [...ctx.tabs.values()] };
        return projectToolResult({ instanceId: ctx.instanceId, ...remote }, { op: 'list_sessions', store: artifacts, inlineLimitChars });
      }

      if (cmd.op === 'list_tabs') {
        const tabs = await documentTabs(pipe);
        return projectToolResult({ instanceId: ctx.instanceId, count: tabs.length, tabs }, { op: cmd.op, store: artifacts, inlineLimitChars });
      }

      const wantKey = cmd.targetKey ?? activeTabOf(ctx)?.fileKey ?? null;
      const { scopedPipe, actualKey, tab } = await ensureWritableReady(ctx, wantKey);

      if (cmd.op === 'doc_summary') {
        const val = await evalOrThrow(
          scopedPipe,
          `(()=>{const f=window.__figmaPluginApi;const p=f.currentPage;return{file:f.root.name,fileKey:${JSON.stringify(actualKey)},page:{id:p.id,name:p.name},pages:f.root.children.map(x=>({id:x.id,name:x.name})),selection:p.selection.map(n=>({id:n.id,type:n.type,name:n.name}))}})()`,
          15000,
        );
        return projectToolResult(val, { op: cmd.op, store: artifacts, inlineLimitChars });
      }

      if (cmd.op === 'list_children') {
        const r = await clipTools.listChildren(scopedPipe);
        if (r.error) throw makeError(r.error.kind, JSON.stringify(r.error));
        return projectToolResult({ children: r.result.value }, { op: cmd.op, store: artifacts, inlineLimitChars });
      }

      if (cmd.op === 'count_children') {
        const r = await clipTools.countChildren(scopedPipe);
        if (r.error) throw makeError(r.error.kind, JSON.stringify(r.error));
        return projectToolResult({ count: r.result.value }, { op: cmd.op, store: artifacts, inlineLimitChars });
      }

      if (cmd.op === 'count_by_type') {
        const r = await clipTools.countByType(scopedPipe, cmd.query.type);
        if (r.error) throw makeError(r.error.kind, JSON.stringify(r.error));
        return projectToolResult({ type: cmd.query.type, count: r.result.value }, { op: cmd.op, store: artifacts, inlineLimitChars });
      }

      if (cmd.op === 'export_png') {
        const nodeId = cmd.query.nodeId ?? null;
        const scale = cmd.query.scale ?? 1;
        const val = await evalOrThrow(
          scopedPipe,
          `(async()=>{const f=window.__figmaPluginApi;const sel=${JSON.stringify(nodeId)};const nodes=sel?[await f.getNodeByIdAsync(sel)].filter(Boolean):f.currentPage.children;const renders=[];for(const n of nodes){const png=await n.exportAsync({format:"PNG",constraint:{type:"SCALE",value:${scale}}});renders.push({id:n.id,name:n.name,type:n.type,w:n.width,h:n.height,png_b64:f.base64Encode(png)})}return{file:f.root.name,page:f.currentPage.name,renders}})()`,
          60000,
        );
        const firstPng = val.renders?.[0]?.png_b64 ?? null;
        const stripped = { ...val, renders: (val.renders || []).map(({ png_b64, ...rest }) => rest) };
        return projectToolResult(stripped, { op: cmd.op, store: artifacts, inlineLimitChars, imagePngBase64: firstPng });
      }

      if (cmd.op === 'action_is_enabled') {
        const actions = await ensureActionsBridge(tab, scopedPipe);
        const r = await actions.isEnabled(cmd.query.action);
        if (r.error) throw makeError(r.error.kind, JSON.stringify(r.error));
        return projectToolResult({ action: cmd.query.action, enabled: r.result.value }, { op: cmd.op, store: artifacts, inlineLimitChars });
      }

      if (cmd.op === 'wp_find' || cmd.op === 'wp_handles') {
        await evalOrThrow(scopedPipe, CALL_API_SETUP, 30000);
        const ready = await evalOrThrow(scopedPipe, CALL_API_READY, 10000);
        if (!ready) throw makeError('CALL_API_NOT_READY', 'window.__callCli failed to initialize');
        const expr = cmd.op === 'wp_find' ? findExpression(cmd.query.substr) : handlesExpression();
        const val = await evalOrThrow(scopedPipe, expr, 30000);
        return projectToolResult(val, { op: cmd.op, store: artifacts, inlineLimitChars });
      }

      throw makeError('UNSUPPORTED_OP', `Unsupported inspect_live op: ${cmd.op}`);
    });
  }

  async function runDocSession(cmd) {
    if (cmd.op === 'list_instances') {
      return projectToolResult({ pool: listPoolInstances() }, { op: 'list_instances', store: artifacts, inlineLimitChars });
    }

    const ctx = getOrCreateInstance(cmd.instanceId || defaultInstanceId, cmd.engine || 'figma-desktop');
    if (cmd.engine) ctx.engine = cmd.engine;
    if (cmd.instanceId) defaultInstanceId = ctx.instanceId;

    return serializeInstance(ctx, () =>
      withFenceGuard(ctx, null, async (runningEpoch) => {
        if (cmd.op === 'status') {
          const cur = activeTabOf(ctx);
          return projectToolResult(
            {
              instanceId: ctx.instanceId,
              engine: ctx.engine,
              stage: cur?.stage ?? 'Detached',
              fenceEpoch: runningEpoch,
              fileKey: ctx.pipe?.fileKey?.() ?? cur?.fileKey ?? null,
              targetUrl: ctx.pipe?.targetUrl?.() ?? cur?.url ?? null,
              connected: ctx.pipe ? (ctx.pipe.connected?.() ?? true) : false,
              tabs: [...ctx.tabs.values()].map((t) => ({ key: t.key, targetId: t.targetId, fileKey: t.fileKey, stage: t.stage })),
            },
            { op: 'status', store: artifacts, inlineLimitChars },
          );
        }

        if (cmd.op === 'stop_instance' || cmd.op === 'release') {
          if (ctx.pipe && typeof ctx.pipe.close === 'function') {
            await ctx.pipe.close().catch(() => {});
          }
          const stopped = cmd.op === 'stop_instance' || ctx.spawned
            ? await stopPoolInstance({ instanceId: ctx.instanceId, ...(cmd.port ? { port: cmd.port } : {}) })
            : { mode: 'detached', instanceId: ctx.instanceId };
          clearPipeSession(ctx, `explicit_${cmd.op}`);
          ctx.spawned = false;
          return projectToolResult({ ...stopped, stage: 'Detached', fenceEpoch: ctx.fenceEpoch }, { op: cmd.op, store: artifacts, inlineLimitChars });
        }

        return runWithIdempotency('doc_session', cmd.idempotencyKey, cmd, async () => {
          if (cmd.op === 'spawn_instance') {
            const effEngine = cmd.engine || 'chromium';
            const started = await ensurePoolInstance({
              instanceId: ctx.instanceId,
              engine: effEngine,
              exe: cmd.exe,
              url: cmd.url || (cmd.fileKey ? `https://www.figma.com/${cmd.kind}/${cmd.fileKey}` : null),
              port: cmd.port ?? 0,
              userDataDir: cmd.userDataDir,
              profileSource: cmd.profileSource,
              cookiesPath: cmd.cookiesPath,
              headless: cmd.headless,
              takeOver: cmd.takeOver,
            });
            const pipe = await connectPoolInstance({ host: started.host, port: started.port, instanceId: started.instanceId });
            if (ctx.pipe && ctx.pipe !== pipe && typeof ctx.pipe.close === 'function') {
              await ctx.pipe.close().catch(() => {});
            }
            ctx.engine = effEngine;
            ctx.pipe = pipe;
            ctx.spawned = true;
            invalidateHandle(ctx, 'spawn_instance');

            const fKey = pipe.fileKey?.() ?? cmd.fileKey ?? null;
            const tUrl = pipe.targetUrl?.() ?? cmd.url ?? null;
            let tab = null;
            if (fKey || tUrl) {
              const sess = typeof pipe.listSessions === 'function' ? await pipe.listSessions().catch(() => null) : null;
              tab = upsertTab(ctx, {
                key: fKey || sess?.activeTargetId || '__active__',
                targetId: sess?.activeTargetId ?? null,
                fileKey: fKey,
                url: tUrl,
                stage: 'Attached',
              });
            }
            return projectToolResult(
              { ...started, stage: tab?.stage ?? 'Attached', fenceEpoch: ctx.fenceEpoch, fileKey: fKey, targetUrl: tUrl },
              { op: 'spawn_instance', store: artifacts, inlineLimitChars },
            );
          }

          if (cmd.op === 'open_tab') {
            const pipe = await ensureLivePipeConnected(ctx);
            const openUrl = cmd.url || `https://www.figma.com/${cmd.kind}/${cmd.fileKey}`;
            const opened = typeof pipe.openTab === 'function'
              ? await pipe.openTab(openUrl, { activate: true })
              : await (async () => {
                  const cr = await pipe.browser('Target.createTarget', { url: openUrl }, 12000);
                  if (!cr?.ok) return cr;
                  return await pipe.retarget(cr.result.targetId);
                })();
            if (!opened?.ok) throw makeError('OPEN_TAB_FAILED', `Failed to open tab: ${JSON.stringify(opened)}`);
            const fKey = opened.fileKey ?? cmd.fileKey ?? fileKeyOf(opened.url);
            const tab = upsertTab(ctx, {
              key: fKey || opened.targetId,
              targetId: opened.targetId,
              fileKey: fKey,
              url: opened.url,
              stage: 'Attached',
            });
            const scoped = createTabScopedPipe(pipe, tab);
            if (fKey || ctx.engine === 'figma-desktop') {
              const wr = await awaitWritable(scoped, { maxSec: Math.ceil(cmd.waitMs / 1000), gapMs: 1000 });
              if (wr.probe?.result?.value === 'ok') tab.stage = 'Writable';
            }
            return projectToolResult(
              { instanceId: ctx.instanceId, targetId: tab.targetId, fileKey: tab.fileKey, stage: tab.stage, fenceEpoch: ctx.fenceEpoch },
              { op: 'open_tab', store: artifacts, inlineLimitChars },
            );
          }

          if (cmd.op === 'open' || cmd.op === 'new') {
            const effEngine = cmd.engine || ctx.engine || 'figma-desktop';
            const exe = cmd.exe ?? (effEngine === 'figma-desktop' ? findFigmaExe() : null);
            if (effEngine === 'figma-desktop' && !exe) throw makeError('NO_FIGMA_EXE', 'Figma.exe not found; pass exe explicitly');
            const targetUrl = cmd.op === 'new' ? null : (cmd.url ?? `figma://${cmd.kind}/${cmd.fileKey}`);
            const pipe = await openDesktop({
              instanceId: ctx.instanceId,
              engine: effEngine,
              exe,
              url: targetUrl,
              userDataDir: cmd.userDataDir,
              profileSource: cmd.profileSource,
              cookiesPath: cmd.cookiesPath,
              headless: cmd.headless,
              ...(cmd.port !== null && cmd.port !== undefined ? { port: cmd.port } : {}),
              takeOver: cmd.takeOver,
              forcePipe: cmd.forcePipe,
            });
            if (ctx.pipe && ctx.pipe !== pipe && typeof ctx.pipe.close === 'function') {
              await ctx.pipe.close().catch(() => {});
            }
            ctx.engine = effEngine;
            ctx.pipe = pipe;
            invalidateHandle(ctx, `session_${cmd.op}`);

            let attachedTabId = null;
            if (cmd.op === 'open' && cmd.fileKey) {
              const deadline = Date.now() + cmd.waitMs;
              let found = null;
              while (!found && Date.now() < deadline) {
                found = await findDocumentTab(pipe, cmd.fileKey);
                if (!found) await new Promise((r) => setTimeout(r, 1000));
              }
              if (!found) throw makeError('TAB_NOT_FOUND', `Document tab for ${cmd.fileKey} did not appear within ${cmd.waitMs}ms`);
              await retargetOrThrow(pipe, found.targetId);
              attachedTabId = found.targetId;
            } else if (cmd.op === 'new') {
              await bootApi(pipe, { tries: 20, gapMs: 1000 });
            }

            const fKey = pipe.fileKey?.() ?? cmd.fileKey ?? fileKeyOf(pipe.targetUrl?.());
            const tUrl = pipe.targetUrl?.() ?? null;
            const tab = upsertTab(ctx, {
              key: fKey || attachedTabId || '__active__',
              targetId: attachedTabId,
              fileKey: fKey,
              url: tUrl,
              stage: 'Attached',
            });
            const scoped = createTabScopedPipe(pipe, tab);
            const wr = await awaitWritable(scoped, { maxSec: Math.ceil(cmd.waitMs / 1000), gapMs: 1500 });
            if (wr.probe?.result?.value === 'ok') tab.stage = 'Writable';

            return projectToolResult(
              {
                instanceId: ctx.instanceId,
                engine: effEngine,
                stage: tab.stage,
                fenceEpoch: ctx.fenceEpoch,
                fileKey: tab.fileKey,
                targetUrl: tab.url,
                writableProbe: wr.probe?.result?.value ?? wr.probe?.error ?? null,
              },
              { op: cmd.op, store: artifacts, inlineLimitChars },
            );
          }

          if (cmd.op === 'attach') {
            const effEngine = cmd.engine || ctx.engine || 'figma-desktop';
            const exe = cmd.exe ?? (effEngine === 'figma-desktop' ? findFigmaExe() : null);
            const pipe = ctx.pipe ?? await openDesktop({
              instanceId: ctx.instanceId,
              engine: effEngine,
              exe,
              url: cmd.url ?? (cmd.fileKey ? `figma://${cmd.kind}/${cmd.fileKey}` : null),
              ...(cmd.port !== null && cmd.port !== undefined ? { port: cmd.port } : {}),
              attachOnly: !exe && effEngine === 'figma-desktop',
              takeOver: cmd.takeOver,
              forcePipe: cmd.forcePipe,
            });
            if (ctx.pipe && ctx.pipe !== pipe && typeof ctx.pipe.close === 'function') {
              await ctx.pipe.close().catch(() => {});
            }
            ctx.engine = effEngine;
            ctx.pipe = pipe;

            let targetId = null;
            if (cmd.fileKey) {
              const found = await findDocumentTab(pipe, cmd.fileKey);
              if (!found) throw makeError('TAB_NOT_FOUND', `No open Figma tab matching fileKey "${cmd.fileKey}"`);
              targetId = found.targetId;
              if (typeof pipe.attachTab === 'function') await pipe.attachTab(targetId, { activate: true });
              else await retargetOrThrow(pipe, targetId);
            } else {
              const tabs = await documentTabs(pipe);
              if (tabs[0]) {
                targetId = tabs[0].targetId;
                if (typeof pipe.attachTab === 'function') await pipe.attachTab(targetId, { activate: true });
                else await retargetOrThrow(pipe, targetId);
              }
            }

            const fKey = cmd.fileKey ?? pipe.fileKey?.({ targetId }) ?? fileKeyOf(pipe.targetUrl?.({ targetId }));
            const tUrl = pipe.targetUrl?.({ targetId }) ?? null;
            const tab = upsertTab(ctx, {
              key: fKey || targetId || '__active__',
              targetId,
              fileKey: fKey,
              url: tUrl,
              stage: 'Attached',
            });
            const scoped = createTabScopedPipe(pipe, tab);
            const wr = await awaitWritable(scoped, { maxSec: Math.ceil(cmd.waitMs / 1000), gapMs: 1000 });
            if (wr.probe?.result?.value === 'ok') tab.stage = 'Writable';

            return projectToolResult(
              { instanceId: ctx.instanceId, targetId: tab.targetId, stage: tab.stage, fenceEpoch: ctx.fenceEpoch, fileKey: tab.fileKey, targetUrl: tab.url },
              { op: 'attach', store: artifacts, inlineLimitChars },
            );
          }

          if (cmd.op === 'await_writable') {
            const { tab, scopedPipe } = await verifyTargetMatch(ctx, cmd.fileKey ?? activeTabOf(ctx)?.fileKey ?? null);
            const wr = await awaitWritable(scopedPipe, { maxSec: Math.ceil(cmd.waitMs / 1000), gapMs: 1000 });
            if (wr.probe?.result?.value !== 'ok') {
              tab.stage = 'Attached';
              throw makeError('NOT_WRITABLE', 'Timed out waiting for writable Figma Plugin API', { probe: wr.probe });
            }
            tab.stage = 'Writable';
            return projectToolResult(
              { instanceId: ctx.instanceId, stage: tab.stage, fenceEpoch: ctx.fenceEpoch, fileKey: tab.fileKey, elapsedSec: wr.elapsedSec },
              { op: 'await_writable', store: artifacts, inlineLimitChars },
            );
          }

          throw makeError('UNSUPPORTED_OP', `Unsupported doc_session op: ${cmd.op}`);
        });
      }),
    );
  }

  async function runDocMutate(cmd) {
    const ctx = resolveInstance(cmd.instanceId, cmd.expectedFileKey === 'import' ? null : cmd.expectedFileKey);
    return serializeInstance(ctx, () =>
      withFenceGuard(ctx, cmd.fenceEpoch, () =>
        runWithIdempotency('doc_mutate', cmd.idempotencyKey, cmd, async () => {
          const p = cmd.params;

          if (cmd.op === 'import_fig' || cmd.op === 'drive_fig') {
            const pipe = await ensureLivePipeConnected(ctx);
            const imported = await importFig(pipe, p.figPath, {
              into: p.into ?? null,
              timeoutMs: p.timeoutMs ?? 180000,
            });
            if (imported.error) {
              throw makeError('IMPORT_FIG_FAILED', `${imported.error.kind}`, imported.error.evidence);
            }
            invalidateHandle(ctx, 'import_fig_retargeted');
            const tab = upsertTab(ctx, {
              key: imported.fileKey,
              fileKey: imported.fileKey,
              url: imported.url,
              stage: 'Attached',
            });
            const scoped = createTabScopedPipe(pipe, tab);
            const wr = await awaitWritable(scoped, { maxSec: Math.ceil((p.timeoutMs ?? 180000) / 1000), gapMs: 1500 });
            tab.stage = wr.probe?.result?.value === 'ok' ? 'Writable' : 'Attached';
            if (cmd.op === 'import_fig') {
              return projectToolResult({ instanceId: ctx.instanceId, ...imported, stage: tab.stage, fenceEpoch: ctx.fenceEpoch }, { op: cmd.op, store: artifacts, inlineLimitChars });
            }
            const jobSrc = p.jobFile ? readFileSync(resolve(p.jobFile), 'utf8') : p.script;
            const expr = jobSrc
              ? `(async()=>{${jobSrc};return typeof __rtJob==='function'?await __rtJob(window.__figmaPluginApi):null})()`
              : `(async()=>{const f=window.__figmaPluginApi;await f.loadAllPagesAsync();const out=[];for(const n of f.currentPage.children){const png=await n.exportAsync({format:"PNG",constraint:{type:"SCALE",value:1}});out.push({id:n.id,name:n.name,png_b64:f.base64Encode(png)})}return{file:f.root.name,renders:out}})()`;
            const val = await evalOrThrow(scoped, expr, p.timeoutMs ?? 120000);
            const firstPng = val?.renders?.[0]?.png_b64 ?? null;
            return projectToolResult(
              { instanceId: ctx.instanceId, imported, value: val?.renders ? { ...val, renders: val.renders.map(({ png_b64, ...r }) => r) } : val, fenceEpoch: ctx.fenceEpoch },
              { op: cmd.op, store: artifacts, inlineLimitChars, imagePngBase64: firstPng },
            );
          }

          const { scopedPipe, tab, actualKey } = await ensureWritableReady(ctx, cmd.expectedFileKey);

          if (cmd.op === 'drive') {
            const jobCode = p.jobFile ? readFileSync(resolve(p.jobFile), 'utf8') : p.script;
            const payloadPrefix = p.payload !== undefined ? `window.__rtPayload = ${JSON.stringify(p.payload)};\n` : '';
            const expr = jobCode.includes('__rtJob')
              ? `${payloadPrefix}${jobCode}\n;__rtJob(window.__figmaPluginApi)`
              : `(async function(figma){${payloadPrefix}${jobCode}})(window.__figmaPluginApi)`;
            const val = await evalOrThrow(scopedPipe, expr, p.timeoutMs ?? 60000);
            return projectToolResult({ instanceId: ctx.instanceId, fileKey: actualKey, fenceEpoch: ctx.fenceEpoch, value: val }, { op: 'drive', store: artifacts, inlineLimitChars });
          }

          if (cmd.op === 'act') {
            if (p.page) {
              const pageRes = await evalOrThrow(scopedPipe, selectPageExpression(p.page), 15000);
              if (pageRes && pageRes.found === false) {
                throw makeError('PAGE_NOT_FOUND', `Page "${p.page}" not found`, pageRes);
              }
            }
            const actions = await ensureActionsBridge(tab, scopedPipe);
            const plan = p.actions
              ? p.actions.map((e) => (typeof e === 'string' ? { action: e, args: null } : { action: e.action, args: e.args ?? null }))
              : [{ action: p.action, args: p.args ?? null }];
            const results = [];
            for (const step of plan) {
              const r = await actions.fire(step.action, step.args, p.settleMs ?? 700);
              if (r.error) throw makeError('ACTION_FAILED', `${step.action}: ${JSON.stringify(r.error)}`);
              results.push({ action: step.action, ...(r.result?.value ?? {}) });
            }
            let shotB64 = null;
            if (p.screenshot) {
              const shot = await scopedPipe.cdp('Page.captureScreenshot', { format: 'png' }, 15000);
              if (shot?.ok && shot.result?.data) shotB64 = shot.result.data;
            }
            return projectToolResult(
              { instanceId: ctx.instanceId, fileKey: actualKey, fenceEpoch: ctx.fenceEpoch, results },
              { op: 'act', store: artifacts, inlineLimitChars, imagePngBase64: shotB64 },
            );
          }

          if (cmd.op === 'select_nodes') {
            const r = await clipTools.selectNodes(scopedPipe, p.ids, p);
            if (r.error) throw makeError(r.error.kind, JSON.stringify(r.error));
            return projectToolResult(r.result.value, { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'select_all') {
            const r = await clipTools.selectAllChildren(scopedPipe, p);
            if (r.error) throw makeError(r.error.kind, JSON.stringify(r.error));
            return projectToolResult(r.result.value, { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'duplicate_in_place') {
            const actions = await ensureActionsBridge(tab, scopedPipe);
            return projectToolResult(await clipTools.duplicateInPlace(scopedPipe, actions, p), { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'copy_selection') {
            const actions = await ensureActionsBridge(tab, scopedPipe);
            return projectToolResult(await clipTools.copySelection(scopedPipe, actions, p), { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'paste_here') {
            const actions = await ensureActionsBridge(tab, scopedPipe);
            return projectToolResult(await clipTools.pasteHere(scopedPipe, actions, p), { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'clone_node') {
            const r = await clipTools.cloneNode(scopedPipe, p.id);
            if (r.error) throw makeError(r.error.kind, JSON.stringify(r.error));
            return projectToolResult(r.result.value, { op: cmd.op, store: artifacts, inlineLimitChars });
          }

          const token = await ensureActivationToken(ctx, tab, scopedPipe, cmd.expectedFileKey);
          if (cmd.op === 'copy_keyboard') {
            return projectToolResult(await clipTools.copySelectionKeyboard(token, p), { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'paste_keyboard') {
            return projectToolResult(await clipTools.pasteKeyboard(token, p), { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'input_key') {
            const res = await inputTools.key(token, p.spec ?? p);
            if (res.error) throw makeError(res.error.kind, JSON.stringify(res.error));
            return projectToolResult(res, { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'input_type') {
            const res = await inputTools.type(token, p.text);
            if (res.error) throw makeError(res.error.kind, JSON.stringify(res.error));
            return projectToolResult(res, { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'input_hover') {
            const res = await inputTools.hover(token, p.x, p.y, p);
            if (res.error) throw makeError(res.error.kind, JSON.stringify(res.error));
            return projectToolResult(res, { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'input_click') {
            const res = await inputTools.click(token, p.x, p.y, p);
            if (res.error) throw makeError(res.error.kind, JSON.stringify(res.error));
            return projectToolResult(res, { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'input_drag') {
            const res = await inputTools.drag(token, p.x1, p.y1, p.x2, p.y2, p);
            if (res.error) throw makeError(res.error.kind, JSON.stringify(res.error));
            return projectToolResult(res, { op: cmd.op, store: artifacts, inlineLimitChars });
          }
          if (cmd.op === 'input_click_text') {
            const res = await inputTools.clickText(token, p.text, p);
            if (res.error) throw makeError(res.error.kind, JSON.stringify(res.error));
            return projectToolResult(res, { op: cmd.op, store: artifacts, inlineLimitChars });
          }

          throw makeError('UNSUPPORTED_OP', `Unsupported doc_mutate op: ${cmd.op}`);
        }),
      ),
    );
  }

  async function runWpCall(cmd) {
    const ctx = resolveInstance(cmd.instanceId, cmd.expectedFileKey);
    return serializeInstance(ctx, () =>
      withFenceGuard(ctx, cmd.fenceEpoch, () =>
        runWithIdempotency('wp_call', cmd.idempotencyKey, cmd, async () => {
          const { scopedPipe, actualKey } = await ensureWritableReady(ctx, cmd.expectedFileKey);
          await evalOrThrow(scopedPipe, CALL_API_SETUP, 30000);
          const ready = await evalOrThrow(scopedPipe, CALL_API_READY, 10000);
          if (!ready) throw makeError('CALL_API_NOT_READY', 'window.__callCli failed to initialize');
          const out = await evalOrThrow(scopedPipe, callsExpression(cmd.specs), 30000);
          return projectToolResult({ instanceId: ctx.instanceId, fileKey: actualKey, fenceEpoch: ctx.fenceEpoch, results: out }, { op: 'wp_call', store: artifacts, inlineLimitChars });
        }),
      ),
    );
  }

  async function runCdpControl(cmd) {
    const ctx = resolveInstance(cmd.instanceId, null);
    return serializeInstance(ctx, () =>
      withFenceGuard(ctx, cmd.fenceEpoch, () =>
        runWithIdempotency('cdp_control', cmd.idempotencyKey, cmd, async () => {
          if (liveDispatcher && (!cmd.instanceId || cmd.instanceId === 'default')) {
            const resp = await liveDispatcher.dispatch(cmd.cliRequest);
            if (!resp.ok) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      ok: false,
                      op: cmd.op,
                      kind: resp.kind,
                      error: resp.error,
                      opSchema: sliceCliOpSchema(cmd.op),
                    }),
                  },
                ],
              };
            }
            return projectToolResult(resp.result ?? resp.event ?? resp, {
              op: cmd.op,
              store: artifacts,
              inlineLimitChars,
            });
          }

          const pipe = await ensureLivePipeConnected(ctx);
          if (cmd.op === 'cdp.send') {
            const r = await pipe.cdp(cmd.cliRequest.method, cmd.cliRequest.params || {}, cmd.cliRequest.timeoutMs ?? 10000);
            if (!r || !r.ok) {
              throw makeError('CDP_ERROR', r?.error?.message || r?.reason || 'CDP call failed', r ?? {});
            }
            return projectToolResult(r.result ?? {}, { op: 'cdp.send', store: artifacts, inlineLimitChars });
          }

          throw makeError(
            'NO_LIVE_CARRIER',
            `CDP op "${cmd.op}" requires a raw CDP carrier (events/fetch/ws stream).`,
          );
        }),
      ),
    );
  }

  async function executeTool(cmd) {
    if (cmd.tool === 'inspect_static') return runStatic(cmd);
    if (cmd.tool === 'inspect_live') return runInspectLive(cmd);
    if (cmd.tool === 'doc_session') return runDocSession(cmd);
    if (cmd.tool === 'doc_mutate') return runDocMutate(cmd);
    if (cmd.tool === 'wp_call') return runWpCall(cmd);
    if (cmd.tool === 'cdp_control') return runCdpControl(cmd);
    throw makeError('UNKNOWN_TOOL', `Unsupported tool: ${String(cmd.tool)}`);
  }

  async function readResource(uriString) {
    let parsed;
    try {
      parsed = new URL(uriString);
    } catch {
      throw makeError('INVALID_RESOURCE_URI', `Invalid resource URI: ${uriString}`);
    }
    if (parsed.protocol !== 'figma:') {
      throw makeError('UNKNOWN_RESOURCE', `Unsupported URI scheme: ${uriString}`);
    }

    if (parsed.hostname === 'schema') {
      const op = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
      const def = sliceCliOpSchema(op);
      if (!def) throw makeError('RESOURCE_NOT_FOUND', `No CLI schema found for op: ${op}`);
      return {
        contents: [{ uri: uriString, mimeType: 'application/json', text: JSON.stringify(def, null, 2) }],
      };
    }

    if (parsed.hostname === 'artifact') {
      const id = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
      const offset = Number(parsed.searchParams.get('offset') ?? 0) || 0;
      const limit = Number(parsed.searchParams.get('limit') ?? 200) || 200;
      const slice = artifacts.readSlice(id, { offset, limit });
      if (!slice) throw makeError('RESOURCE_NOT_FOUND', `Artifact not found or evicted: ${id}`);
      return {
        contents: [{ uri: uriString, mimeType: slice.mimeType, text: JSON.stringify(slice) }],
      };
    }

    if (parsed.hostname === 'actions') {
      const q = parsed.searchParams.get('query') ?? '';
      const cursor = Number(parsed.searchParams.get('cursor') ?? 0) || 0;
      const limit = Math.min(500, Math.max(1, Number(parsed.searchParams.get('limit') ?? 100) || 100));
      const all = readLocalActionsIndex(actionsFilePath) || [];
      const filtered = q ? all.filter((a) => a.id.toLowerCase().includes(q.toLowerCase())) : all;
      const slice = filtered.slice(cursor, cursor + limit);
      const nextCursor = cursor + slice.length < filtered.length ? String(cursor + slice.length) : null;
      return {
        contents: [
          {
            uri: uriString,
            mimeType: 'application/json',
            text: JSON.stringify({ total: filtered.length, cursor, nextCursor, items: slice }),
          },
        ],
      };
    }

    throw makeError('RESOURCE_NOT_FOUND', `Unknown figma resource: ${uriString}`);
  }

  function injectTestHooks() {
    return {
      getState: (instanceId = defaultInstanceId) => {
        const ctx = instances.get(instanceId);
        if (!ctx) return { stage: 'Detached', fenceEpoch: 0, activeFileKey: null };
        const t = activeTabOf(ctx);
        return {
          instanceId: ctx.instanceId,
          stage: t?.stage ?? 'Detached',
          fenceEpoch: ctx.fenceEpoch,
          activeFileKey: t?.fileKey ?? null,
          tabCount: ctx.tabs.size,
        };
      },
      advanceFenceExternally: (reason = 'external_preempt', instanceId = defaultInstanceId) => {
        invalidateHandle(getOrCreateInstance(instanceId), reason);
      },
      switchTargetExternally: (newFileKey, instanceId = defaultInstanceId) => {
        const ctx = getOrCreateInstance(instanceId);
        const t = activeTabOf(ctx);
        if (t) t.fileKey = newFileKey;
      },
      disconnectPipeExternally: (instanceId = defaultInstanceId) => {
        clearPipeSession(getOrCreateInstance(instanceId), 'external_disconnect');
      },
      putArtifact: (value, meta) => artifacts.put(value, meta),
    };
  }

  return Object.freeze({
    executeTool,
    readResource,
    dispose: async () => {
      if (livePort && typeof livePort.dispose === 'function') await livePort.dispose().catch(() => {});
      for (const ctx of instances.values()) {
        if (ctx.pipe && typeof ctx.pipe.close === 'function') await ctx.pipe.close().catch(() => {});
        if (ctx.spawned) await stopPoolInstance({ instanceId: ctx.instanceId }).catch(() => {});
        clearPipeSession(ctx, 'disposed');
      }
    },
    ...(ports.enableTestHooks ? { _test: injectTestHooks() } : {}),
  });
}

export { openPipe };
