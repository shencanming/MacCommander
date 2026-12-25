<p align="center">
  <img src="assets/logo.svg" width="128" height="128" alt="MacCommander Logo" />
</p>

<h1 align="center">MacCommander</h1>

<p align="center">
  <strong>Local-first native macOS MCP for Gemini, ChatGPT, and chat/web AI — just add one local startup command.</strong>
</p>

<p align="center">
  <img alt="macOS" src="https://img.shields.io/badge/platform-macOS-111827?style=flat&logo=apple&logoColor=white" />
  <img alt="Node 22+" src="https://img.shields.io/badge/node-22%2B-0ea5e9?style=flat&logo=nodedotjs&logoColor=white" />
  <img alt="Zero npm install" src="https://img.shields.io/badge/deps-zero%20npm%20install-6366f1?style=flat" />
  <img alt="Tests 16/16" src="https://img.shields.io/badge/tests-16%2F16%20passing-10b981?style=flat" />
  <img alt="MIT License" src="https://img.shields.io/badge/license-MIT-64748b?style=flat" />
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="assets/banner.png" width="100%" alt="MacCommander — Native macOS MCP Server Overview" />
</p>

Coding CLIs already ship with built-in shell and file tools. **MacCommander is built specifically for web & chat AI clients (Gemini, ChatGPT, Claude Desktop) that support Local MCP** — add one local startup command (`node /path/to/MacCommander/mac-local-mcp.mjs`) and give your chat assistant bounded terminal execution, atomic file operations with backups, defense-in-depth path policies, background process sessions, document conversion, browser automation, Blender control, and native macOS Accessibility desktop automation.

> [!IMPORTANT]
> **Security notice**: MacCommander runs under your signed-in macOS user account as a high-privilege local assistant — it is **not** a hardened multi-tenant container. Always configure `macAllowedRoots`, `macWriteRoots`, and `macDenyWriteRoots` in `agent.json` before connecting any AI client.

---

## One-Click Install (Hand to Your AI)

Just send this repo link to your AI assistant with one sentence:

> Install `https://github.com/shencanming/MacCommander` on my Mac and give me the exact Local MCP command to paste into Gemini / ChatGPT / Claude.

Or run this single line yourself:

```bash
git clone https://github.com/shencanming/MacCommander.git ~/MacCommander && cd ~/MacCommander && npm run setup
```

### For AI Assistants (Do Not Overcomplicate)

1. Do **NOT** run `npm install` — MacCommander has zero external npm dependencies.
2. Run the single command above (`npm run setup`). It checks macOS + Node `>= 22`, safely creates `agent.json` (`localOnly: true`) with the user's real home directory (never overwrites an existing config), runs all tests, and prints the exact ready-to-paste **Command** using the user's full `node` path.
3. Return the printed single-line **Command** directly to the user so they can paste it into **Local MCP** (or pass `--json` for structured output).

---

## Why MacCommander?

Inspired by [Desktop Commander](https://desktopcommander.app/), engineered specifically for macOS reliability:

| Capability | What MacCommander guarantees |
| :--- | :--- |
| **Bounded Blocking Waits (`<= 15s`)** | `mac_shell` (`autoBackgroundMs`) and `mac_process` (`wait`) clamp blocking waits to `<= 15000ms` and automatically hand off long-running commands to background sessions so clients never hit hard timeouts. |
| **Atomic Writes & Backups** | Per-path write locking, staging file + atomic rename, optional `expectedSha256` optimistic locking, and automatic backups (pruned past `100` files or `14` days). |
| **Defense-in-Depth Policy** | Explicit `macAllowedRoots`, `macWriteRoots`, `macDenyWriteRoots`, command deny patterns (`macCommandDenyPatterns`), and optional macOS `sandbox-exec` isolation. |
| **Fail-Safe Local IPC Daemon** | Prefers a persistent Unix socket (`local-ipc.sock`) served via `LaunchAgent`, with automatic lazy in-process fallback when no daemon is running. |
| **Zero `npm install` Setup** | Pure Node.js (`>= 22.0.0`) with MIT-licensed `ws@8.22.0` vendored in `vendor/ws/`. Clone, configure, and run. |
| **Sanitized Observability** | Daily sharded logs (`local-mcp-trace-YYYY-MM-DD.log`, 7-day retention) with a closed-set `errorCode` enum — never logs file contents, command arguments, or secrets. |

---

## Architecture

```mermaid
flowchart LR
  Client["Gemini / ChatGPT / Claude"] --> Entry["mac-local-mcp.mjs"]
  Entry -->|"IPC"| Sock["local-ipc.sock"]
  Entry -.->|"Fallback"| Agent["mac-agent.mjs"]
  Sock --> Agent
  Agent --> Core["Core (7 tools)"]
  Agent --> Ext["Extensions (11 tools)"]
```

- **AI Client**: Gemini, ChatGPT, Claude Desktop, or any web/chat client with Local MCP (stdio) support.
- **Entry (`mac-local-mcp.mjs`)**: Tool profile filtering, daily sanitized trace logs, and bounded IPC timeout coordination.
- **Agent (`mac-agent.mjs`)**: Path policy enforcement, per-path write locking, optional `sandbox-exec`, and tool dispatch.
- **Local-first by default**: Ships with `localOnly: true` — no cloud relay or external server required.
- **macOS-native**: Uses `/bin/zsh`, Unix process groups, Unix domain sockets, `LaunchAgent`, `sandbox-exec`, JXA (`osascript`), and Accessibility (`vendor/ax-action.swift`). Windows is not supported.

---

## Tool Capabilities

### Core Tools (7 tools — zero extra binary dependencies)

| Tool | Description |
| :--- | :--- |
| `mac_status` | Runtime identity, permissions, policy summary, `desktopHelperAvailable` / `axActionAvailable`, and optional recent logs |
| `mac_shell` | Terminal command execution with automatic background handoff (`autoBackgroundMs <= 15s`) |
| `mac_process` | Persistent background terminal sessions (`start`, `output`, `wait`, `input`, `terminate`, `list`) |
| `mac_list_directory` | Directory listing with configurable `depth` (`1–5`), `offset`, and `limit` pagination |
| `mac_read_file` | UTF-8 text reads with SHA-256 hash and line-range pagination |
| `mac_write_file` | Atomic writes with `expectedSha256` optimistic locking and automatic backups |
| `mac_files` | Search, edit, patch, copy, move, and document extraction/conversion (`TXT` / `MD` / `PDF` / `DOCX` / `XLSX`) |

### Optional Extensions (11 tools — external setup as needed)

| Tool | Requirement / Caveat |
| :--- | :--- |
| `mac_browser` | Headless / CDP Chrome automation (uses vendored `ws@8.22.0`) |
| `mac_blender` | Running Blender instance connected via `private-mcp-blender-bridge.py` |
| `mac_code` | Symbol navigation & editing (uses Python `ast` for `.py`; regex/brace matching for other languages — review complex edits) |
| `mac_llm` | Optional offloading to an OpenAI-compatible gateway configured in `llm-providers.json` (disabled by default) |
| `mac_desktop`, `mac_screenshot`, `mac_click`, `mac_move`, `mac_key`, `mac_type`, `mac_scroll` | Native macOS GUI control via `vendor/ax-action` and/or optional `Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop`, plus macOS Accessibility & Screen Recording permissions |

---

## Manual Setup & Client Configuration

If you prefer not to use `npm run setup`, clone the repo, copy `agent.example.json` to `~/Library/Application Support/Private MCP/agent.json` (replace `YOUR_USERNAME`, keep `localOnly: true`), and run `npm test` (all **16** tests pass in ~1 second).

### Add to Gemini / ChatGPT / Claude Local MCP

Open the client's custom app / MCP dialog and fill in the fields directly:

- **Setup method**: **Local MCP**
- **Server Name**: `MacCommander`
- **Description**: `Local macOS MCP server`
- **Command** *(pick one preset and paste as a single line)*:

| Preset | Command (paste directly) |
| :--- | :--- |
| **Full (all 18 tools)** | `node /path/to/MacCommander/mac-local-mcp.mjs` |
| **Web Coding (`web-code`)** | `node /path/to/MacCommander/mac-local-mcp.mjs --profile web-code` |
| **Web Desktop & Browser (`web-desktop`)** | `node /path/to/MacCommander/mac-local-mcp.mjs --profile web-desktop` |

> **Tip**: If the client cannot find `node` in `PATH`, replace `node` with the full path returned by `which node` (for example `/opt/homebrew/bin/node`).

Or, for JSON-based clients (`claude_desktop_config.json`, etc.):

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

#### Tool Profiles & Filtering

Keep chat context lean by exposing only the tools you need via `--profile` or `--exclude`:

| Profile | Included / Excluded Tools |
| :--- | :--- |
| `full` *(default)* | All 18 tools |
| `web-code` | `mac_status`, `mac_shell`, `mac_process`, `mac_list_directory`, `mac_read_file`, `mac_write_file`, `mac_files`, `mac_code`, `mac_llm` |
| `web-desktop` | `mac_status`, `mac_shell`, `mac_files`, `mac_screenshot`, `mac_click`, `mac_move`, `mac_key`, `mac_type`, `mac_scroll`, `mac_desktop`, `mac_browser`, `mac_llm` |
| `antigravity` | Excludes `mac_shell`, `mac_process`, `mac_list_directory`, `mac_read_file`, `mac_write_file` |
| `blender` | `mac_status`, `mac_files`, `mac_blender`, `mac_screenshot` |

Example: `"args": ["/path/to/MacCommander/mac-local-mcp.mjs", "--profile", "web-code"]`.

---

## Advanced & Optional Setup

<details>
<summary><strong>Background Daemon (macOS LaunchAgent)</strong></summary>

See [examples/local.private-mcp.agent.plist.example](examples/local.private-mcp.agent.plist.example) to run `mac-agent.mjs` as a persistent per-user agent serving `local-ipc.sock`. Replace `YOUR_USERNAME` and the `node` binary path before loading with `launchctl`:

```bash
cp examples/local.private-mcp.agent.plist.example ~/Library/LaunchAgents/local.private-mcp.agent.plist
launchctl load ~/Library/LaunchAgents/local.private-mcp.agent.plist
```

</details>

<details>
<summary><strong>Native macOS Desktop Automation</strong></summary>

`mac_status` works out of the box without any helper binary and reports `desktopHelperAvailable` and `axActionAvailable` alongside runtime metadata.

To enable background Accessibility actions (`vendor/ax-action`), compile `vendor/ax-action.swift`:

```bash
swiftc -O -framework Foundation -framework ApplicationServices -framework AppKit vendor/ax-action.swift -o vendor/ax-action
```

GUI tools (`mac_screenshot`, `mac_desktop`, `mac_click`, `mac_move`, `mac_key`, `mac_type`, `mac_scroll`) additionally require installing the optional `Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop` helper binary into your data directory and granting macOS **Accessibility** and **Screen Recording** permissions. When absent, those tools return a clear setup error instead of a raw `ENOENT` failure.

</details>

<details>
<summary><strong>Optional Integrations (rtk / Remote Transport)</strong></summary>

- **Command rewriting (`rtk`)**: Disabled by default. Set `PRIVATE_MCP_ENABLE_RTK=1` to opt in to automatic `rtk rewrite` in `mac_shell` (pass `raw: true` to bypass per call).
- **Remote transport (`mac-ws-client*.mjs` / HTTP polling)**: Disabled by default (`localOnly: true` in `agent.json`). **No hosted public relay server is provided** — MacCommander runs 100% locally. The optional WebSocket client (`mac-ws-client.mjs` / `mac-ws-client-state.mjs`) and HTTP polling loop are only for users who bring their own self-hosted HTTPS gateway.

</details>

---

## Requirements

- **macOS** *(uses `/bin/zsh`, Unix sockets, `sandbox-exec`, `LaunchAgent`, Accessibility)*
- **Node.js `>= 22.0.0`** *(tested on Node `24.16.0`)*
- **Python 3** *(for `mac-document-helper.py` and `private-mcp-blender-bridge.py`)*

## License

MIT — see [LICENSE](LICENSE).

`vendor/ws/` bundles [`ws`](https://github.com/websockets/ws) `8.22.0` under the MIT License (see [vendor/ws/LICENSE](vendor/ws/LICENSE)).
