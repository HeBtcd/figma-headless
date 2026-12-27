<img src="assets/logo.svg" alt="figma-headless" width="64" height="64">

# figma-headless

English | [简体中文](README.zh-CN.md)

Figma Desktop (`--remote-debugging-pipe`) and Chromium CDP driver (`playwright-core`) + stdio MCP server.

| Tool | Operations |
| --- | --- |
| `inspect_live` | `list_instances`, `list_sessions`, `list_tabs`, `doc_summary`, `list_children`, `export_png`, `actions_list`, `wp_find`, `wp_handles` |
| `doc_session` | `open`, `new`, `attach`, `open_tab`, `spawn_instance`, `stop_instance`, `await_writable`, `release` |
| `doc_mutate` | `act`, `drive`, `import_fig`, `drive_fig`, `select_nodes`, `clone_node`, `copy_selection`, `paste_here`, `input_*` (`expectedFileKey`) |
| `wp_call` | webpack/rspack module calls, `{$h}` handles (`expectedFileKey`) |
| `cdp_send` | CDP `method` / `params` |

Resources: `figma://artifact/{id}{?offset,limit}`.

Node.js `>= 22.11.0`:

```bash
git clone https://github.com/HeBtcd/figma-headless.git && cd figma-headless && npm ci --ignore-scripts
```

```json
{
  "mcpServers": {
    "figma-headless": { "command": "node", "args": ["/path/to/figma-headless/bin/figma-mcp"] }
  }
}
```

[MIT](LICENSE)
