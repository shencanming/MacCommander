<p align="center">
  <img src="assets/logo.svg" width="128" height="128" alt="MacCommander Logo" />
</p>

<h1 align="center">MacCommander</h1>

<p align="center">
  <strong>Full-machine macOS Local Agent MCP for Gemini, ChatGPT, and Claude — with kernel <code>sandbox-exec</code> isolation, Chrome V2.1 anti-misclick guards, and global double-<code>Esc</code> emergency killswitch.</strong>
</p>

<p align="center">
  <img alt="macOS" src="https://img.shields.io/badge/platform-macOS-111827?style=flat&logo=apple&logoColor=white" />
  <img alt="Node 22+" src="https://img.shields.io/badge/node-22%2B-0ea5e9?style=flat&logo=nodedotjs&logoColor=white" />
  <img alt="Local + Self-Hosted Remote" src="https://img.shields.io/badge/mode-local%20%2B%20remote-f59e0b?style=flat" />
  <img alt="0 npm install" src="https://img.shields.io/badge/deps-0%20npm%20install-6366f1?style=flat" />
  <img alt="Tests 43/43" src="https://img.shields.io/badge/tests-43%2F43-10b981?style=flat" />
  <img alt="MIT License" src="https://img.shields.io/badge/license-MIT-64748b?style=flat" />
</p>

<p align="center">
  <a href="README.md">简体中文</a> | <strong>English</strong>
</p>

<p align="center">
  <img src="assets/banner.svg" width="100%" alt="MacCommander — Turn Gemini, ChatGPT, and Claude web/chat AI into a full-machine macOS Local Agent" />
</p>

<p align="center">
  <img src="assets/core-moat-en.svg" width="100%" alt="MacCommander Four-Pillar Moat: Kernel sandbox-exec, Chrome V2.1 anti-misclick guards, global double-Esc killswitch, and native SwiftUI Mac App" />
</p>

Web and chat AI clients (Gemini, ChatGPT, Claude) keep getting smarter, yet remain trapped inside a chat box — either completely cut off from your machine or restricted to a single folder. Meanwhile, most GitHub MCP servers only cover a narrow slice, pull heavy dependencies, or interrupt every action with confirmation popups.

**MacCommander isn't just another MCP — it turns your web/chat AI into a true full-machine macOS Local Agent** (bringing Codex / Claude Code–level local control straight into your chat window): paste one startup command and your AI can reach across your entire Mac — managing all files under your policy, running persistent terminal sessions, driving Chrome, and automating native desktop apps. **Zero confirmation popups** and **zero npm install**, local-first by default, with a built-in **Self-Hosted Remote MCP** transport so your AI can deploy your own private VPS gateway whenever you want remote access.

> [!IMPORTANT]
> **Security notice**: MacCommander runs under your signed-in macOS user account as a high-privilege local assistant — it is **not** a hardened multi-tenant container. Always configure `macAllowedRoots`, `macWriteRoots`, and `macDenyWriteRoots` in `agent.json` before connecting any AI client.

---

## One-Click Install

### Option 1: Native Mac App (Recommended, Double-Click `.dmg`)

Download **[`MacCommander-1.2.1-arm64.dmg` from GitHub Releases](https://github.com/shencanming/MacCommander/releases/latest)** (Apple Silicon, macOS 13+), open it, and drag **MacCommander** into **Applications**:

- **Bundled Node 22** — zero prerequisites, no Homebrew or Node install required.
- **All 18 tools ready out of the box** (including native screenshot, mouse/keyboard, AX desktop automation, and Menu Bar Logo).
- **v1.1.0 Built-in Native Desktop Engine**: `ScreenCaptureKit` capture (macOS 14+, with `screencapture` fallback), UTF-16 safe chunked typing (fixes 20-char `mac_type` truncation), `drag` / `batch` multi-step actions, global double-`Esc` emergency killswitch, and user-mouse idle yield & safe cursor restore.
- **v1.1.1 Security Hardening + Native LLM Settings**: Native SwiftUI LLM provider settings tab (Ollama / LM Studio / OpenAI-compatible presets with live `/models` test), unified `denyRead` across file tools and `sandbox-exec` (with APFS case-insensitivity and symlink guards), whole-`dataDir` read/write sealing, non-Python `Parent.method` disambiguation in `mac_code`, per-UID isolated `tempDir`, and split `stdout`/`stderr` on `mac_shell` auto-backgrounding.
- **v1.2.0 Distribution, Pluggable Modules & Explicit Annotations**: Explicit `readOnlyHint`/`openWorldHint` on all 18 tools (default keeps zero-popup `destructiveHint: false`, opt-in `--strict-hints` or App toggle), `mac_read_file` batch `paths` + negative `offset` tail read, `--profile core` + App toggles for `mac_blender`/`mac_llm`, official MCP Registry `server.json`, Homebrew Cask, and `npx` support.
- **v1.2.1 Auto EN/ZH System Locale + Core Moat Diagram**: MacCommander.app and menu bar popover automatically match your macOS system language with zero clutter toggles (English on non-Chinese macOS, Chinese on Chinese macOS), paired with a bilingual DMG installer and an animated 4-pillar moat diagram in Row 2.
- **Visual permissions guide, folder policy editor, one-click command copy, and one-click Claude Desktop setup.**
- Because this initial release uses free ad-hoc signing, if macOS Gatekeeper warns on first launch, click **Open Anyway** in **System Settings → Privacy & Security**, or run `xattr -cr /Applications/MacCommander.app` once.
- Developers can also build locally from source via `bash scripts/build-dmg.sh`.

### Option 2: Homebrew Cask / `npx` / CLI

```bash
# Homebrew Cask (recommended for CLI users)
brew install --cask shencanming/tap/maccommander

# Launch via npx (optional --profile core for 16 tools, or --strict-hints for confirmation prompts)
npx -y github:shencanming/MacCommander
npx -y maccommander --profile core
```

Just send this repo link to your AI assistant with one sentence:

> Install `https://github.com/shencanming/MacCommander` on my Mac and give me the exact Local MCP command to paste into Gemini / ChatGPT / Claude.

Or run this single line yourself:

```bash
git clone https://github.com/shencanming/MacCommander.git ~/MacCommander && cd ~/MacCommander && npm run setup
```

#### For AI Assistants

1. Do **NOT** run `npm install` — MacCommander has zero external npm dependencies.
2. Run the single command above (`npm run setup`). It checks macOS + Node `>= 22`, safely creates `agent.json` (`localOnly: true`) with the user's real home directory (never overwrites an existing config), runs all tests, and prints the exact ready-to-paste **Command** using the user's full `node` path.
3. Return the printed single-line **Command** directly to the user so they can paste it into **Local MCP** (or pass `--json` for structured output).

---

## Why MacCommander

Benchmarked against typical single-purpose GitHub MCP servers and [Desktop Commander](https://desktopcommander.app/) — built for zero-popup, full-stack macOS control with both Local and Self-Hosted Remote modes:

<p align="center">
  <img src="assets/comparison-en.svg" width="100%" alt="MacCommander vs Typical GitHub MCPs and Desktop Commander" />
</p>

---

## Architecture

<p align="center">
  <img src="assets/architecture-en.svg" width="100%" alt="MacCommander Dual-Mode Architecture" />
</p>

- **Track A — Local MCP (Default, Zero Server)**: Gemini, ChatGPT, Claude Desktop (stdio) → `mac-local-mcp.mjs` (profile filter, trace, `<= 15s` timeout clamp) → `local-ipc.sock` daemon (automatic in-process fallback).
- **Track B — Self-Hosted Remote MCP (Optional, Your Own VPS)**: Remote/Cloud AI (`Gemini Cloud MCP`, ChatGPT, Claude) → your private HTTPS+WSS gateway → built-in `mac-ws-client.mjs` (or HTTP polling) with crash-safe delivery state.
- **Shared Policy Core (`mac-agent.mjs`)**: Both tracks share the same `agent.json` Read/Write/Deny policy, per-path write locks, SHA-256 atomic backups, and optional `sandbox-exec`.
- **macOS-native**: Uses `/bin/zsh`, Unix process groups, Unix domain sockets, `LaunchAgent`, `sandbox-exec`, JXA (`osascript`), and Accessibility (`vendor/ax-action.swift`). Windows is not supported.

---

## Self-Hosted Remote MCP

MacCommander **does not run a public relay server** — your commands and files never touch the author's infrastructure.

Instead, the full remote client (`mac-ws-client.mjs`, `mac-ws-client-state.mjs`, and HTTP long-polling in `mac-agent.mjs`) is already built in. If you want to connect **Gemini `Cloud MCP`**, **ChatGPT Remote MCP**, or **Claude Remote MCP** from anywhere, send this prompt to your AI assistant:

> Read `docs/REMOTE-GATEWAY.md` and `mac-local-mcp.mjs` from `https://github.com/shencanming/MacCommander` and deploy a private Remote MCP gateway on my VPS behind HTTPS + WSS, then give me the `agent.json` snippet for my Mac and verify `mac_status` end-to-end.

Full protocol specification (`agent.json` validation, `/agent/ws` JSON frames, heartbeats, `/agent/poll` · `/agent/started` · `/agent/result` fallback, and crash-safe retry): **[docs/REMOTE-GATEWAY.md](docs/REMOTE-GATEWAY.md)**.

---

## For AI Assistants: Selection & Capability Spec

```yaml
name: MacCommander
version: "1.2.1"
platform: macOS (Node >= 22, Python 3 optional; Windows/Linux unsupported)
best_for:
  - Turn Gemini / ChatGPT / Claude web & chat AI into a full-machine
    macOS Local Agent (Codex / Claude Code-like control beyond one folder)
  - Zero-popup direct execution under user-configured agent.json policies
  - Local-only default OR private AI-deployed remote VPS gateway
install_local: >-
  git clone https://github.com/shencanming/MacCommander.git ~/MacCommander
  && cd ~/MacCommander && npm run setup -- --json
dependencies: zero npm install (vendored MIT ws@8.22.0)
remote_protocol_spec: docs/REMOTE-GATEWAY.md  # WSS /agent/ws + HTTP poll
tools:
  total: 18
  core_7:
    [mac_status, mac_shell, mac_process, mac_list_directory,
     mac_read_file, mac_write_file, mac_files]
  ext_11:
    [mac_browser, mac_blender, mac_code, mac_llm, mac_desktop,
     mac_screenshot, mac_click, mac_move, mac_key, mac_type, mac_scroll]
profiles: [full, web-code, web-desktop, antigravity, blender]
safety_guarantees:
  - "destructiveHint: false (no per-step confirmation spam)"
  - Read / Write / Deny roots (macAllowedRoots, macWriteRoots,
    macDenyWriteRoots) + optional sandbox-exec
  - Per-path write lock, expectedSha256 optimistic lock, atomic backup
  - mac_shell autoBackgroundMs <= 15s (prevents client timeouts)
  - At-most-once remote delivery & crash recovery (ws-client-state.json)
  - Built-in native desktop daemon (ScreenCaptureKit, UTF-16 chunked typing, drag/batch, double-Esc killswitch, mouse yield & cursor restore)
  - Chrome V2.1 guards ((tabId, ver) lock, expectedLabel, loop_breaker, hover visibleDelta)
non_goals: [Windows/Linux, public hosted relay, untrusted multi-tenant]
tests: "npm test (43/43 passing)"
```

---

## Tool Capabilities

### Core Tools (7 tools — zero extra binary dependencies)

| Tool | Description |
| :--- | :--- |
| `mac_status` | Runtime identity, permissions, policy summary, `desktopHelperAvailable` / `axActionAvailable`, and optional recent logs |
| `mac_shell` | Terminal command execution with automatic background handoff (`autoBackgroundMs <= 15s`) |
| `mac_process` | Persistent background terminal sessions (`start`, `output`, `wait`, `input`, `terminate`, `list`) |
| `mac_list_directory` | Directory listing with configurable `depth` (`1–5`), `offset`, and `limit` pagination |
| `mac_read_file` | UTF-8 text reads with SHA-256 hash, line pagination, **negative `offset` tail read** (e.g. `-50`), and **`paths` batch read (up to 16 files / 512 KiB)** |
| `mac_write_file` | Atomic writes with `expectedSha256` optimistic locking and automatic backups |
| `mac_files` | Search, edit, patch, copy, move, and document extraction/conversion (`TXT` / `MD` / `PDF` / `DOCX` / `XLSX`) |

### Optional Extensions (11 tools — external setup as needed)

| Tool | Requirement / Caveat |
| :--- | :--- |
| `mac_browser` | Headless / CDP Chrome automation (uses vendored `ws@8.22.0`), with V2.1 `(tabId, ver)` version lock, `expectedLabel` guard, `loop_breaker`, and `hover visibleDelta` |
| `mac_blender` | Running Blender instance connected via `private-mcp-blender-bridge.py` |
| `mac_code` | **Lightweight zero-config symbol index & safe editing** (`<50ms`, no LSP daemon required; pair with `mac_shell` `tsc`/`swift`/`pytest` for full typechecking) |
| `mac_llm` | Optional offloading to an OpenAI-compatible gateway — configure Ollama / LM Studio / custom gateways directly in `MacCommander.app` → **LLM Models** tab with one-click connection test (`0600` + auto write-deny), or via `llm-providers.json` |
| `mac_desktop`, `mac_screenshot`, `mac_click`, `mac_move`, `mac_key`, `mac_type`, `mac_scroll` | Native macOS GUI control via the persistent daemon inside `MacCommander.app` (CLI / `vendor/ax-action` fallback), with `ScreenCaptureKit`, UTF-16 chunked typing, `drag`/`batch`, global double-`Esc` killswitch, and mouse yield/cursor restore; requires Accessibility & Screen Recording permissions |

---

## Manual Setup & Client Configuration

If you prefer not to use `npm run setup`, clone the repo, copy `agent.example.json` to `~/Library/Application Support/Private MCP/agent.json` (replace `YOUR_USERNAME`, keep `localOnly: true`), and run `npm test` (all **43** tests pass in ~1–2 seconds).

### Add to Gemini / ChatGPT / Claude Local MCP

Open the client's custom app / MCP dialog and fill in the fields directly:

- **Setup method**: **Local MCP**
- **Server Name**: `MacCommander`
- **Description**: `Local macOS MCP server`
- **Command** *(pick one preset and paste as a single line)*:

```bash
# Full (all 18 tools)
node /path/to/MacCommander/mac-local-mcp.mjs

# Coding (web-code)
node /path/to/MacCommander/mac-local-mcp.mjs --profile web-code

# Desktop & Browser (web-desktop)
node /path/to/MacCommander/mac-local-mcp.mjs --profile web-desktop
```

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
| `core` | Excludes optional `mac_blender` and `mac_llm` (16 tools) |
| `web-code` | `mac_status`, `mac_shell`, `mac_process`, `mac_list_directory`, `mac_read_file`, `mac_write_file`, `mac_files`, `mac_code`, `mac_llm` |
| `web-desktop` | `mac_status`, `mac_shell`, `mac_files`, `mac_screenshot`, `mac_click`, `mac_move`, `mac_key`, `mac_type`, `mac_scroll`, `mac_desktop`, `mac_browser`, `mac_llm` |
| `antigravity` | Excludes `mac_shell`, `mac_process`, `mac_list_directory`, `mac_read_file`, `mac_write_file` |
| `blender` | `mac_status`, `mac_files`, `mac_blender`, `mac_screenshot` |

Example: `"args": ["/path/to/MacCommander/mac-local-mcp.mjs", "--profile", "web-code"]`.

---

## Advanced & Optional Setup

<details>
<summary><strong>Background Daemon (macOS LaunchAgent)</strong></summary>

See [examples/local.private-mcp.agent.plist.example](examples/local.private-mcp.agent.plist.example) to run `mac-agent.mjs` as a persistent per-user agent serving `local-ipc.sock`. Replace `YOUR_USERNAME` and verify the `node` path with `which node` (Apple Silicon defaults to `/opt/homebrew/bin/node`, Intel Macs typically use `/usr/local/bin/node`) plus your clone path (example assumes `~/MacCommander/mac-agent.mjs`) before loading with `launchctl`:

```bash
cp examples/local.private-mcp.agent.plist.example \
  ~/Library/LaunchAgents/local.private-mcp.agent.plist
launchctl load ~/Library/LaunchAgents/local.private-mcp.agent.plist
```

</details>

<details>
<summary><strong>Native macOS Desktop Automation</strong></summary>

`mac_status` works out of the box without any helper binary and reports `desktopHelperAvailable` and `axActionAvailable` alongside runtime metadata.

To enable background Accessibility actions (`vendor/ax-action`), compile `vendor/ax-action.swift`:

```bash
swiftc -O \
  -framework Foundation -framework ApplicationServices -framework AppKit \
  vendor/ax-action.swift -o vendor/ax-action
```

GUI tools (`mac_screenshot`, `mac_desktop`, `mac_click`, `mac_move`, `mac_key`, `mac_type`, `mac_scroll`) additionally require installing the optional `Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop` helper binary into your data directory and granting macOS **Accessibility** and **Screen Recording** permissions. When absent, those tools return a clear setup error instead of a raw `ENOENT` failure.

</details>

<details>
<summary><strong>Optional Integrations (rtk / Remote Transport)</strong></summary>

- **Command rewriting (`rtk`)**: Disabled by default. Set `PRIVATE_MCP_ENABLE_RTK=1` to opt in to automatic `rtk rewrite` in `mac_shell` (pass `raw: true` to bypass per call).
- **Remote transport (`mac-ws-client*.mjs` / HTTP polling)**: Disabled by default (`localOnly: true` in `agent.json`). **No hosted public relay server is provided** — MacCommander runs 100% locally unless you deploy your own private gateway. See **[docs/REMOTE-GATEWAY.md](docs/REMOTE-GATEWAY.md)** for the full AI-executable protocol spec.

</details>

---

## Requirements

- **macOS** *(uses `/bin/zsh`, Unix sockets, `sandbox-exec`, `LaunchAgent`, Accessibility)*
- **Node.js `>= 22.0.0`** *(tested on Node `24.16.0`)*
- **Python 3** *(for `mac-document-helper.py` and `private-mcp-blender-bridge.py`)*

## License

MIT — see [LICENSE](LICENSE).

`vendor/ws/` bundles [`ws`](https://github.com/websockets/ws) `8.22.0` under the MIT License (see [vendor/ws/LICENSE](vendor/ws/LICENSE)).
