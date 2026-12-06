# figma-headless

Playwright-backed Node.js ESM driver and MCP server (`figma-mcp`) for automating Figma Desktop (`--remote-debugging-pipe` over `pipe-ws-bridge`) and headless Chromium instances.

## Requirements

- Node.js `>=22.11.0`

## Install & Test

```sh
npm ci --ignore-scripts
npm test
```

## Entry Points

- `bin/figma-mcp`: MCP stdio server (`inspect_live`, `doc_session`, `doc_mutate`, `wp_call`, `cdp_send`)
- `.` (`tools/verbs.mjs`): `openDoc`, `newDoc`, `bootApi`, `awaitWritable`, `setupActions`, `selectPageExpression`, `fireActionExpression`
- `./mcp` (`src/mcp/server.mjs`): `createMcpHandler`, `runMcpStdio`
- `./cdp-pool` (`src/cdp-pool/index.mjs`): `playwright-core` multi-instance daemon/pipe session API, `openPipeWsBridge`, `encodeFrame`, `decodeFrames`
- `./cdp-pool/daemon` (`src/cdp-pool/daemon.mjs`): background CDP bridge daemon entrypoint
- `./playwright` (`src/cdp-pool/playwright.mjs`): `launchPlaywrightChromium`, `connectSignedElectron`
- `./pipe-ws-bridge` (`src/cdp-pool/pipe-ws-bridge.mjs`): `openPipeWsBridge`, `killProcessTree`
- `./runtime-paths` (`tools/runtime-paths.mjs`): `loadHeadlessRuntime`, `resolveRuntimeFile`, `HEADLESS_ROOT`
- `./tools/*` (`tools/*`): `activation.mjs`, `act.mjs`, `call.mjs`, `call-api.mjs`, `cdp-pipe.mjs`, `clip.mjs`, `document-tab.mjs`, `drive.mjs`, `figma-lock.mjs`, `import-fig.mjs`, `input.mjs`
