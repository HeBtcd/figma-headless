import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIVE_OPS, STATIC_OPS } from '../core/protocol.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = resolve(HERE, '../../contracts/figma-cli.schema.json');
const PKG_PATH = resolve(HERE, '../../package.json');

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
export const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export const SERVER_INSTRUCTIONS = [
  'figma-headless exposes 100% of its offline binary, desktop Figma automation, headless Chromium pool, webpack handle call, and CDP control surface across 6 orthogonal tools.',
  '1) Offline analysis (.fig/kiwi/wasm/asar/js/png.diff/hash/diff) uses inspect_static: lock-free and never requires any browser/Figma process.',
  '2) Live observation uses inspect_live (read-only), including multi-instance & multi-tab discovery (list_instances, list_sessions, list_tabs).',
  '3) Manage Desktop + Chromium Web instances and multi-tab sessions via doc_session (open, new, attach, open_tab, spawn_instance, stop_instance, await_writable); always pass expectedFileKey on doc_mutate / wp_call so operations route cleanly and never hit the wrong tab.',
  '4) Large responses and full action catalogs return summaries plus resource_link URIs; page through them with resources/read.',
].join('\n');

export const LIVE_READ_OPS = Object.freeze([
  'instance.info',
  'list_instances',
  'list_sessions',
  'list_tabs',
  'doc_summary',
  'list_children',
  'count_children',
  'count_by_type',
  'export_png',
  'actions_list',
  'action_is_enabled',
  'wp_find',
  'wp_handles',
  'cdp.fetchLog',
  'cdp.wsLog',
]);

export const DOC_SESSION_OPS = Object.freeze([
  'open',
  'new',
  'attach',
  'open_tab',
  'spawn_instance',
  'list_instances',
  'stop_instance',
  'await_writable',
  'status',
  'release',
]);

export const DOC_MUTATE_OPS = Object.freeze([
  'act',
  'drive',
  'import_fig',
  'drive_fig',
  'select_nodes',
  'select_all',
  'duplicate_in_place',
  'copy_selection',
  'paste_here',
  'clone_node',
  'copy_keyboard',
  'paste_keyboard',
  'input_key',
  'input_type',
  'input_hover',
  'input_click',
  'input_drag',
  'input_click_text',
]);

export const CDP_CONTROL_OPS = Object.freeze(
  LIVE_OPS.filter((op) => op !== 'instance.info' && op !== 'cdp.fetchLog' && op !== 'cdp.wsLog'),
);

export const STATIC_ALL_OPS = Object.freeze([...STATIC_OPS, 'actions.build_table']);

const sourceSchema = {
  type: 'object',
  description: 'Input artifact source (path, base64, text, or json value depending on op).',
  properties: {
    path: { type: 'string' },
    base64: { type: 'string' },
    text: { type: 'string' },
    value: {},
  },
  additionalProperties: false,
};

export const MCP_TOOLS = Object.freeze([
  {
    name: 'inspect_static',
    description:
      'Lock-free offline inspector for .fig, Kiwi schemas, WASM, ASAR, JS chunks, PNG diffs, structural JSON diffs, SHA-256 hashing, and actions-table generation.',
    annotations: {
      title: 'Inspect Static Artifacts',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: STATIC_ALL_OPS },
        source: {
          oneOf: [{ type: 'string', description: 'Shortcut for { path }.' }, sourceSchema],
        },
        sourceB: {
          oneOf: [{ type: 'string', description: 'Shortcut for { path }.' }, sourceSchema],
        },
        opts: {
          type: 'object',
          description: 'Op-specific options (see figma://schema/{op} or error feedback).',
          additionalProperties: true,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_live',
    description:
      'Read-only inspection of daemon instances, attached multi-tab sessions, tabs, document summary/children, PNG export, action catalog/enabled state, webpack reads, and CDP/WS logs.',
    annotations: {
      title: 'Inspect Live Session',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: LIVE_READ_OPS },
        instanceId: {
          type: 'string',
          description: 'Optional target instance ID in the pool (defaults to active instance).',
        },
        target: {
          type: 'string',
          description: 'Optional Figma URL, fileKey, targetId, or CDP sessionId.',
        },
        query: {
          type: 'object',
          description: 'Op-specific query filters (nodeId, scale, type, action, substr, search, limit, cursor).',
          additionalProperties: true,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'doc_session',
    description:
      'Manage single-seat Figma Desktop and parallel headless Chromium pool instances & multi-tab sessions: open/create/attach tab, spawn/list/stop pool instances, await writable Plugin API, or release.',
    annotations: {
      title: 'Manage Figma Session & Pool',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: DOC_SESSION_OPS },
        instanceId: { type: 'string', description: 'Pool instance identifier (defaults to "default").' },
        engine: { type: 'string', enum: ['figma-desktop', 'chromium'] },
        doc: { type: 'string', description: 'Figma fileKey or URL (or http(s) URL for chromium instances).' },
        kind: { type: 'string', enum: ['design', 'file', 'board'] },
        waitMs: { type: 'integer', minimum: 1 },
        exe: { type: 'string' },
        port: { type: 'integer', minimum: 0 },
        userDataDir: { type: 'string' },
        profileSource: { type: 'string' },
        cookiesPath: { type: 'string' },
        headless: { oneOf: [{ type: 'boolean' }, { type: 'string', enum: ['new', 'none'] }] },
        takeOver: { type: 'boolean' },
        forcePipe: { type: 'boolean' },
        idempotencyKey: { type: 'string', minLength: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'doc_mutate',
    description:
      'Execute fenced Figma Desktop / Web document mutations: registered actions, Plugin API scripts, .fig drag-drop import/drive, node clone/copy/paste/select, and CDP mouse/key input.',
    annotations: {
      title: 'Mutate Figma Document',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['op', 'expectedFileKey'],
      properties: {
        op: { type: 'string', enum: DOC_MUTATE_OPS },
        instanceId: { type: 'string', description: 'Optional pool instance ID.' },
        expectedFileKey: {
          type: 'string',
          minLength: 1,
          description: 'Target Figma fileKey (or URL) verified against live active target before execution.',
        },
        idempotencyKey: { type: 'string', minLength: 1 },
        fenceEpoch: { type: 'integer', minimum: 0 },
        params: { type: 'object', additionalProperties: true },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wp_call',
    description:
      'Invoke internal Figma webpack/rspack module functions and persistent {$h} object handle chains within the bound page session.',
    annotations: {
      title: 'Call Webpack Modules',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['expectedFileKey', 'calls'],
      properties: {
        instanceId: { type: 'string', description: 'Optional pool instance ID.' },
        expectedFileKey: { type: 'string', minLength: 1 },
        idempotencyKey: { type: 'string', minLength: 1 },
        fenceEpoch: { type: 'integer', minimum: 0 },
        calls: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['path'],
            properties: {
              module: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
              msource: {
                type: 'object',
                required: ['source'],
                properties: {
                  source: { type: 'string', minLength: 1 },
                  pick: { type: 'integer', minimum: 0 },
                },
                additionalProperties: false,
              },
              onHandle: { type: 'string', minLength: 1 },
              path: { type: 'string', minLength: 1 },
              args: { type: 'array' },
              thisArg: {},
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cdp_control',
    description:
      'Low-level browser CDP commands, event waits, Fetch request interception/recording/replay, and WebSocket capture.',
    annotations: {
      title: 'Control Browser CDP',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: CDP_CONTROL_OPS },
        instanceId: { type: 'string', description: 'Optional pool instance ID.' },
        sessionId: { type: 'string' },
        method: { type: 'string' },
        params: { type: 'object', additionalProperties: true },
        rules: { type: 'array', items: { type: 'object', additionalProperties: true } },
        patterns: { type: 'array', items: { type: 'object', additionalProperties: true } },
        outDir: { type: 'string' },
        manifestPath: { type: 'string' },
        blobsDir: { type: 'string' },
        outFile: { type: 'string' },
        base64Field: { type: 'string' },
        timeoutMs: { type: 'integer', minimum: 1 },
        maxLog: { type: 'integer', minimum: 1 },
        maxEntries: { type: 'integer', minimum: 1 },
        maxBodyBytes: { type: 'integer', minimum: 1 },
        maxFrames: { type: 'integer', minimum: 1 },
        includePayloadBase64: { type: 'boolean' },
        includeBuffered: { type: 'boolean' },
        fenceEpoch: { type: 'integer', minimum: 0 },
        idempotencyKey: { type: 'string', minLength: 1 },
      },
      additionalProperties: false,
    },
  },
]);

export const MCP_RESOURCES = Object.freeze([
  {
    uri: 'figma://actions',
    name: 'actions',
    title: 'Registered Figma Editor Actions',
    description: 'Paginated view of Figma Desktop registered internal actions.',
    mimeType: 'application/json',
  },
]);

export const MCP_RESOURCE_TEMPLATES = Object.freeze([
  {
    uriTemplate: 'figma://actions{?query,cursor,limit}',
    name: 'actions-search',
    title: 'Search Registered Actions',
    description: 'Filter and paginate Figma registered actions by substring and cursor.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'figma://artifact/{id}{?offset,limit}',
    name: 'artifact-slice',
    title: 'Paged Large Artifact',
    description: 'Read a paged slice of an offloaded large JSON or text artifact.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'figma://schema/{op}',
    name: 'cli-op-schema',
    title: 'Underlying CLI Op Schema',
    description: 'Exact sliced parameter schema for any underlying figma-cli op.',
    mimeType: 'application/json',
  },
]);

let cachedSchemaDoc = null;
let cachedPkgVersion = null;

export function getPackageVersion() {
  if (cachedPkgVersion) return cachedPkgVersion;
  const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8'));
  cachedPkgVersion = String(pkg.version || '0.1.0');
  return cachedPkgVersion;
}

export function loadCliSchema() {
  if (!cachedSchemaDoc) {
    cachedSchemaDoc = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
  }
  return cachedSchemaDoc;
}

export function sliceCliOpSchema(op) {
  const schema = loadCliSchema();
  const defs = schema.$defs || {};
  const matches = [];
  for (const [defName, defVal] of Object.entries(defs)) {
    const opProp = defVal?.properties?.op;
    if (opProp?.const === op) {
      matches.push({ defName, ...defVal });
    }
  }
  if (matches.length === 0) return null;
  return { op, variants: matches };
}
