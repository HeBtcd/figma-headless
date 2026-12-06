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
- `./cdp-pool` (`src/cdp-pool/index.mjs`): `playwright-core` multi-instance daemon/pipe session API and `openPipeWsBridge`
- `./runtime-paths` (`tools/runtime-paths.mjs`): `loadHeadlessRuntime`
- `.` (`tools/verbs.mjs`): `openDoc`, `newDoc`, `bootApi`, `awaitWritable`, `setupActions`, `selectPageExpression`, `fireActionExpression`
