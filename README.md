# figma-headless

Headless Figma Desktop and Chromium CDP automation driver, multi-tab CDP pool, deterministic CLI (`figma-cli`), and MCP server (`figma-mcp`).

## Requirements

- Node.js `>=22.11.0`

## Install & Test

```sh
npm ci --ignore-scripts
npm test
```

## CLI & MCP

- `figma-cli`: deterministic offline format inspection (`figma-format`) and live CDP/pipe automation.
- `figma-mcp`: JSON-RPC 2.0 MCP server exposing `inspect_static`, `inspect_live`, `doc_session`, `doc_mutate`, `wp_call`, and `cdp_control`.

## Exports

- `.` (`./tools/verbs.mjs`): `openDoc`, `newDoc`, `bootApi`, `awaitWritable`, `setupActions`, `findFigmaExe`, `sleep`.
- `./mcp` (`./src/mcp/server.mjs`): `createMcpHandler`, `runMcpStdio`.
- `./runtime-paths` (`./tools/runtime-paths.mjs`): `HEADLESS_ROOT`, `resolveRuntimeFile`, `loadHeadlessRuntime`.
- `./tools/*` (`./tools/*`): direct Figma CDP, lock, input, clip, action, and webpack call utilities.
- `./playwright` (`./src/cdp-pool/playwright.mjs`): `launchPlaywrightChromium`, `connectSignedElectron`, `connectPlaywright` (`playwright-core` over loopback `--remote-debugging-pipe` bridge).
- `./pipe-ws-bridge` (`./src/cdp-pool/pipe-ws-bridge.mjs`): `openPipeWsBridge` (fd3/fd4 CDP pipe to `127.0.0.1` HTTP+WS bridge for commercially signed Electron binaries).
- `./cdp-pool`, `./cdp-pool/cdp`, `./cdp-pool/transport`, `./cdp-pool/daemon`: embedded CDP multi-instance pool, transport, and HTTP daemon.
