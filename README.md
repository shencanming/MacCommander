# MacCommander

A local-first macOS Model Context Protocol (MCP) server with path policy controls, a Unix socket IPC daemon with automatic in-process fallback, per-path write locking, atomic file writes with backups, background process management, and optional browser, document, Blender, and desktop automation tools.

> **Security notice**: This is a high-privilege local assistant designed to run under your signed-in macOS user account. It is **not** a hardened multi-tenant container. Always configure `macAllowedRoots`, `macWriteRoots`, and `macDenyWriteRoots` in `agent.json` before connecting any AI client.

## Architecture

```text
MCP Client (Claude Desktop / Cursor / Gemini / etc.)
  │  stdio (JSON-RPC)
  ▼
mac-local-mcp.mjs  (daily sharded trace + closed-set errorCode)
  │  Unix socket: local-ipc.sock (with automatic in-process fallback)
  ▼
mac-agent.mjs  (policy checks, write locks, backups, tool dispatch)
```

- **Local-first**: Defaults to `localOnly: true`. No external server or cloud gateway is required.
- **Fail-safe transport**: Uses `local-ipc.sock` when a background daemon is running, and lazily falls back to in-process execution if the socket is unavailable.
- **Bounded blocking waits**: Shell `autoBackgroundMs` and process `wait` timeouts are clamped to `<= 15000ms` so tool calls stay safely beneath client timeouts.
- **Sanitized observability**: Writes daily sharded logs (`local-mcp-trace-YYYY-MM-DD.log`, 7-day retention) with a closed-set `errorCode` enum and never logs file contents, command arguments, or raw error text.

## Tool Overview

### Core (zero extra binary dependencies)

| Tool | Purpose |
| :--- | :--- |
| `mac_status` | Runtime status, permissions, policy summary, and recent logs |
| `mac_shell` | Terminal command execution with automatic background handoff |
| `mac_process` | Persistent background terminal sessions (`start`, `output`, `wait`, `input`, `terminate`, `list`) |
| `mac_list_directory` | Directory listing with optional depth and pagination |
| `mac_read_file` | UTF-8 text reading with SHA-256 and line pagination |
| `mac_write_file` | Atomic file writes with `expectedSha256` optimistic locking and automatic backups |
| `mac_files` | Search, edit, patch, copy, move, and document extraction/conversion (`TXT`/`MD`/`PDF`/`DOCX`/`XLSX`) |

### Optional Extensions (require external setup)

| Tool | Requirement / Caveat |
| :--- | :--- |
| `mac_browser` | Headless/CDP Chrome automation |
| `mac_blender` | Running Blender session connected via `private-mcp-blender-bridge.py` |
| `mac_code` | Symbol navigation/editing. Uses Python `ast` for `.py` files; non-Python languages currently use regex and brace counting, so avoid blind `replace_symbol` edits on complex JS/TS/Swift files |
| `mac_llm` | Optional offloading to an OpenAI-compatible endpoint configured in `llm-providers.json` (disabled/empty by default) |
| `mac_desktop`, `mac_screenshot`, `mac_click`, `mac_move`, `mac_key`, `mac_type`, `mac_scroll` | Native macOS desktop control requires compiling `vendor/ax-action.swift` and/or providing the optional `Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop` helper binary, plus macOS Accessibility and Screen Recording permissions |

## Requirements

- macOS
- Node.js `>= 22.0.0` (tested on Node `24.16.0`)
- Python 3 (for `mac-document-helper.py` and `private-mcp-blender-bridge.py`)

## Quick Start

1. Copy the example configuration to your data directory (`~/Library/Application Support/Private MCP` by default, or override via `PRIVATE_MCP_DATA_DIR`):

```bash
mkdir -p "$HOME/Library/Application Support/Private MCP"
cp agent.example.json "$HOME/Library/Application Support/Private MCP/agent.json"
```

2. Edit `agent.json` and replace `YOUR_USERNAME` with your macOS username. Keep `localOnly: true` unless you explicitly configure a remote gateway.

3. Run the test suite:

```bash
npm test
```

4. Register the server with your MCP client (example):

```json
{
  "mcpServers": {
    "maccommander": {
      "command": "node",
      "args": ["/path/to/MacCommander/mac-local-mcp.mjs"]
    }
  }
}
```

## Optional Background Daemon (`LaunchAgent`)

See `examples/local.private-mcp.agent.plist.example` to run `mac-agent.mjs` as a persistent per-user agent serving `local-ipc.sock`. Replace `YOUR_USERNAME` and the `node` path before loading with `launchctl`.

## Optional: Native macOS Desktop Automation

`mac_status` works out of the box without any helper binary and reports `desktopHelperAvailable` / `axActionAvailable` alongside runtime metadata.

To enable background Accessibility actions (`vendor/ax-action`), compile `vendor/ax-action.swift`:

```bash
swiftc -O -framework Foundation -framework ApplicationServices -framework AppKit vendor/ax-action.swift -o vendor/ax-action
```

GUI tools (`mac_screenshot`, `mac_desktop`, `mac_click`, `mac_move`, `mac_key`, `mac_type`, `mac_scroll`) additionally require installing the optional `Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop` helper binary into your data directory and granting macOS **Accessibility** and **Screen Recording** permissions. If the binary is absent, these tools return a clear setup error instead of a raw `ENOENT` failure.

## Optional Integrations

- **Command rewriting (`rtk`)**: Disabled by default. Set `PRIVATE_MCP_ENABLE_RTK=1` to opt in to automatic `rtk rewrite` in `mac_shell` (pass `raw: true` to bypass per call).
- **Remote transport (`mac-ws-client*.mjs` / HTTP polling)**: Disabled by default (`localOnly: true` in `agent.json`). The WebSocket client (`mac-ws-client.mjs` / `mac-ws-client-state.mjs`) and HTTP polling loop remain available for users who explicitly configure a remote HTTPS gateway.

## License

MIT.

`vendor/ws/` bundles [`ws`](https://github.com/websockets/ws) `8.22.0` under the MIT License (see `vendor/ws/LICENSE`).
