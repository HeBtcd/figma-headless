import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_PATH = resolve(HERE, '../../package.json');

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
export const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export const SERVER_INSTRUCTIONS = [
  'figma-headless exposes live desktop Figma automation, headless Chromium pool management, webpack handle calls, and raw CDP send across 5 orthogonal tools.',
  '1) Live observation uses inspect_live (read-only), including multi-instance and multi-tab discovery (list_instances, list_sessions, list_tabs).',
  '2) Manage Desktop + Chromium Web instances and multi-tab sessions via doc_session (open, new, attach, open_tab, spawn_instance, stop_instance, await_writable); always pass expectedFileKey on doc_mutate / wp_call so operations route cleanly.',
  '3) Large responses return summaries plus resource_link URIs; page through them with resources/read.',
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

export const MCP_TOOLS = Object.freeze([
  {
    name: 'inspect_live',
    description:
      'Read-only inspection of daemon instances, attached multi-tab sessions, tabs, document summary/children, PNG export, live action catalog/enabled state, and webpack module reads.',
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
        port: { type: 'integer', minimum: 0, maximum: 65535 },
        userDataDir: { type: 'string', minLength: 1 },
        profileSource: { type: 'string', minLength: 1 },
        cookiesPath: { type: 'string', minLength: 1 },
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
          description: 'Target Figma fileKey (or URL) verified against live active target before execution (or "import" for import_fig/drive_fig).',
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
    name: 'cdp_send',
    description: 'Send a raw CDP command on the active session (with optional sessionId or base64 outFile extraction).',
    annotations: {
      title: 'Send CDP Command',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      required: ['method'],
      properties: {
        instanceId: { type: 'string', description: 'Optional pool instance ID.' },
        sessionId: { type: 'string', minLength: 1 },
        method: { type: 'string', minLength: 1 },
        params: { type: 'object', additionalProperties: true },
        outFile: { type: 'string', minLength: 1 },
        base64Field: { type: 'string', minLength: 1 },
        timeoutMs: { type: 'integer', minimum: 1 },
        fenceEpoch: { type: 'integer', minimum: 0 },
        idempotencyKey: { type: 'string', minLength: 1 },
      },
      additionalProperties: false,
    },
  },
]);

export const MCP_RESOURCES = Object.freeze([]);

export const MCP_RESOURCE_TEMPLATES = Object.freeze([
  {
    uriTemplate: 'figma://artifact/{id}{?offset,limit}',
    name: 'artifact-slice',
    title: 'Paged Large Artifact',
    description: 'Read a paged slice of an offloaded large JSON or text artifact.',
    mimeType: 'application/json',
  },
]);

let cachedPkgVersion = null;

export function getPackageVersion() {
  if (cachedPkgVersion) return cachedPkgVersion;
  const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8'));
  cachedPkgVersion = String(pkg.version || '0.3.0');
  return cachedPkgVersion;
}
