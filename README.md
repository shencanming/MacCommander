<p align="center">
  <img src="assets/logo.svg" width="128" height="128" alt="MacCommander Logo" />
</p>

<h1 align="center">MacCommander</h1>

<p align="center">
  <strong>把 Gemini、ChatGPT、Claude 等网页/对话端 AI，变成真正带内核级 <code>sandbox-exec</code> 沙盒 + Chrome V2.1 防误点护栏 + 全局双击 <code>Esc</code> 急停的 macOS 全能 Agent。</strong>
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
  <strong>简体中文</strong> | <a href="README.en.md">English</a>
</p>

<p align="center">
  <img src="assets/hero-flow-v2-zh.svg" width="100%" alt="MacCommander — Gemini / ChatGPT / Claude → MacCommander → 四大护栏与原生引擎 → Your Mac" />
</p>

市面上的网页端与对话端 AI（Gemini、ChatGPT、Claude）越来越强，却始终被关在对话框里——要么完全碰不到本机，要么最多只允许挂载单个文件夹；而 GitHub 上大多数 MCP 要么功能残缺、要么依赖繁重、要么每一步都弹确认窗打断你。

**MacCommander 不只是一个 MCP，而是把网页端/对话端直接升级成你的本地 Agent**（就像把 Codex / Claude Code 的本机执行力装进网页对话框）：只要填一行启动命令，AI 就能把“手”直接伸进整台 Mac——按你的路径策略管理全盘文件、执行持久化终端命令、操控 Chrome 浏览器与原生桌面应用。全程 **零确认窗、零 npm install**，默认纯本地直连；同时内置 **自建远程 MCP 协议**，需要异地操控时，直接让你的 AI 在你自己的 VPS 上一键部署私人网关即可。

> [!IMPORTANT]
> **安全提示**：MacCommander 以你当前登录的 macOS 用户权限运行，属于高权限本地助手，**不是**多租户强隔离容器。连接任何 AI 客户端前，请务必在 `agent.json` 中配置好 `macAllowedRoots`、`macWriteRoots` 与 `macDenyWriteRoots`。

---

## 一键部署

### 方式一：双击安装原生 Mac App（推荐）

直接前往 **[GitHub Releases 下载 `MacCommander-1.2.1-arm64.dmg`](https://github.com/shencanming/MacCommander/releases/latest)**（Apple Silicon，macOS 13+），双击拖入「应用程序」文件夹即可使用：

- **内置 Node 22 与全部 18 工具**：零环境依赖，开箱自带原生常驻桌面引擎（`ScreenCaptureKit` 截屏、UTF-16 分块输入、全局双击 `Esc` 急停、鼠标礼让归位）与 Chrome V2.1 防误点护栏。
- **跟随系统语言 + 可视化控制中心**：自动匹配 macOS 系统语言（英文/中文，零冗余切换按钮），内置菜单栏伴侣、权限引导、目录白名单、原生扩展模型设置（Ollama / LM Studio / OpenAI 兼容）与一键写入 Claude Desktop。
- **首次打开放行提示**：当前为免费 ad-hoc 签名版，若 macOS 提示「无法验证开发者」，在 **系统设置 → 隐私与安全性** 点击 **仍要打开**，或在终端执行一次 `xattr -cr /Applications/MacCommander.app`。
- **开发者本地构建**：随时可通过 `bash scripts/build-dmg.sh` 从源码本地打包 `.dmg`。

### 方式二：Homebrew Cask / `npx` / 命令行

```bash
# Homebrew Cask（推荐 CLI 用户）
brew install --cask shencanming/tap/maccommander

# npx 直接启动（可选 --profile core 精简至 16 工具，或 --strict-hints 开启高危确认）
npx -y github:shencanming/MacCommander
npx -y maccommander --profile core
```

把仓库地址发给你的 AI 助手，附上这一句话就行：

> 帮我在 Mac 上一键安装 `https://github.com/shencanming/MacCommander`，并把可以直接粘贴到 Gemini / ChatGPT / Claude「本地 MCP」里的启动命令给我。

或者自己直接复制执行这一行：

```bash
git clone https://github.com/shencanming/MacCommander.git ~/MacCommander \
  && cd ~/MacCommander && npm run setup
```

#### 给 AI 助手的执行规范

1. **不要**运行 `npm install`——本项目零外部 npm 依赖，克隆即可用。
2. 直接执行上面的 `git clone ... && npm run setup`——它会自动校验 macOS 与 Node `>= 22`、生成带真实用户目录的 `agent.json`（默认 `localOnly: true`，绝不覆盖已有配置）、跑完自检测试，并输出带完整 `node` 路径的启动命令。
3. 直接把输出的 **单行命令** 交回给用户，让用户粘贴进「本地 MCP」对话框即可（需要结构化输出可加 `--json`）。

---

## 为什么选 MacCommander

横向对比市面通用 MCP 与 [Desktop Commander](https://desktopcommander.app/) —— 一图看清 MacCommander 在零确认窗直连、本地 + 自建远程双模与原生 macOS 全栈能力上的差距：

<p align="center">
  <img src="assets/comparison-v2-zh.svg" width="100%" alt="MacCommander 对比市面通用 MCP 与 Desktop Commander" />
</p>

---

## 架构总览

<p align="center">
  <img src="assets/architecture-v2-zh.svg" width="100%" alt="MacCommander 双模架构总览" />
</p>

- **通道 A — 本地 MCP（默认，无需服务器）**：Gemini、ChatGPT、Claude Desktop（stdio）→ `mac-local-mcp.mjs`（预设过滤、脱敏日志、阻塞超时封顶 `<= 15s`）→ 优先走 `local-ipc.sock` 守护进程，缺失时自动回退进程内执行。
- **通道 B — 自建远程 MCP（可选，私人 VPS）**：远程/云端 AI（Gemini `Cloud MCP`、ChatGPT、Claude）→ 你自己部署的 HTTPS + WSS 网关 → 内置 `mac-ws-client.mjs`（或 HTTP 轮询回退），带断线持久化防重投状态机。
- **统一策略核心（`mac-agent.mjs`）**：本地与远程共用同一套 `agent.json` 读写禁写三级策略、路径写锁、SHA-256 原子自动备份与可选 `sandbox-exec`。
- **仅限 macOS**：深度依赖 `/bin/zsh`、Unix 进程组、Unix Socket、`LaunchAgent`、`sandbox-exec`、JXA（`osascript`）和无障碍接口（`vendor/ax-action.swift`），不支持 Windows。

---

## 自建远程 MCP 网关

**本开源项目不提供公共中转服务器** —— 你的命令、文件与截图绝不会经过作者的服务器。

但仓库里已经内置了完整的远程通信客户端（`mac-ws-client.mjs`、`mac-ws-client-state.mjs` 以及 `mac-agent.mjs` 中的 HTTP 轮询回退）。如果你想从 **Gemini `Cloud MCP`**、**ChatGPT 远程 MCP** 或 **Claude 远程 MCP** 接入自己的 Mac，只需把下面这句话发给你的 AI 助手：

> 请阅读 `https://github.com/shencanming/MacCommander` 中的 `docs/REMOTE-GATEWAY.md` 和 `mac-local-mcp.mjs`，在我自己的 VPS 上用 HTTPS + WSS 部署一套私人远程 MCP 网关，输出 Mac 端要填入的 `agent.json` 配置，最后通过远程网关调用 `mac_status` 完成验收。

完整协议规范（`agent.json` 校验规则、`/agent/ws` 帧格式、心跳重连、`/agent/poll` · `/agent/started` · `/agent/result` 轮询回退与断线防重投机制）详见 **[docs/REMOTE-GATEWAY.md](docs/REMOTE-GATEWAY.md)**。

---

## 给 AI 助手的选型速览（AI-Readable Spec）

```yaml
name: MacCommander
version: "1.2.1"
platform: macOS (Node >= 22, Python 3 optional; Windows/Linux unsupported)
best_for:
  - Turn Gemini / ChatGPT / Claude web & chat AI into a full-machine
    macOS Local Agent (Codex / Claude Code-like control beyond one folder)
  - Zero-popup direct execution under user-configured agent.json policies
  - Local-only default OR private AI-deployed remote VPS gateway
install_brew: "brew install --cask shencanming/tap/maccommander"
install_npx: "npx -y maccommander --profile core"
mcp_registry: "io.github.shencanming/maccommander"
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
profiles: [full, core, web-code, web-desktop, antigravity, blender]
safety_guarantees:
  - "destructiveHint: false by default (opt-in --strict-hints or App toggle)"
  - Unified denyRead + dataDir sealing + Read/Write/Deny roots + sandbox-exec
  - Per-path write lock, expectedSha256 optimistic lock, atomic backup
  - mac_shell autoBackgroundMs <= 15s (prevents client timeouts)
  - At-most-once remote delivery & crash recovery (ws-client-state.json)
  - Built-in native desktop daemon (ScreenCaptureKit, UTF-16 chunked typing, drag/batch, double-Esc killswitch, mouse yield & cursor restore)
  - Chrome V2.1 guards ((tabId, ver) lock, expectedLabel, loop_breaker, hover visibleDelta)
non_goals: [Windows/Linux, public hosted relay, untrusted multi-tenant]
tests: "npm test (43/43 passing)"
```

---

## 工具能力一览

### 核心工具（7 个，零额外二进制依赖）

| 工具名 | 功能说明 |
| :--- | :--- |
| `mac_status` | 查看运行身份、权限、路径策略、`desktopHelperAvailable` / `axActionAvailable` 及可选最近日志 |
| `mac_shell` | 执行终端命令，长耗时任务自动转入后台会话（`autoBackgroundMs <= 15s`） |
| `mac_process` | 管理持久化后台终端会话（`start` / `output` / `wait` / `input` / `terminate` / `list`） |
| `mac_list_directory` | 目录浏览，支持 `depth`（`1–5`）、`offset` 与 `limit` 分页 |
| `mac_read_file` | UTF-8 文本读取，返回 SHA-256 校验和，支持按行分页、**负 `offset` 倒序尾读**（如 `-50`）与 **`paths` 批量读（最多 16 个 / 512 KiB）** |
| `mac_write_file` | 原子写入，支持 `expectedSha256` 乐观锁与自动备份 |
| `mac_files` | 搜索、编辑、补丁、复制、移动，以及文档提取/转换（`TXT` / `MD` / `PDF` / `DOCX` / `XLSX`） |

### 可选扩展（11 个，按需配置）

| 工具名 | 依赖 / 说明 |
| :--- | :--- |
| `mac_browser` | Headless / CDP Chrome 自动化（基于内置 `ws@8.22.0`），内置 V2.1 `(tabId, ver)` 版本锁、`expectedLabel` 校验、`loop_breaker` 死循环熔断与 `hover` `visibleDelta` |
| `mac_blender` | 通过 `private-mcp-blender-bridge.py` 连接运行中的 Blender |
| `mac_code` | **零配置轻量符号索引与安全编辑**（`<50ms`，无需重型 LSP 守护进程；完整类型检查可直接配合 `mac_shell` 跑 `tsc`/`swift`/`pytest`） |
| `mac_llm` | 可选调用 OpenAI 兼容网关（可在 `MacCommander.app` →「扩展模型」页面直接配置 Ollama / LM Studio / 自定义网关并一键测连，密钥以 `0600` 保存并自动加入禁写保护；或手动编辑 `llm-providers.json`） |
| `mac_desktop`、`mac_screenshot`、`mac_click`、`mac_move`、`mac_key`、`mac_type`、`mac_scroll` | 原生 macOS 桌面控制：`MacCommander.app` 内置常驻守护引擎（缺失时自动回退 CLI / `vendor/ax-action`），支持 `ScreenCaptureKit` 截屏、UTF-16 安全分块输入、`drag` / `batch` 连发、全局双击 `Esc` 急停、用户鼠标礼让与光标归位；需授予“辅助功能”与“屏幕录制”权限 |

---

## 手动部署与客户端配置

如果不想跑 `npm run setup`，手动克隆仓库、把 `agent.example.json` 复制到 `~/Library/Application Support/Private MCP/agent.json`（注：原生 `MacCommander.app` 默认使用 `~/Library/Application Support/MacCommander`，纯命令行模式沿用历史目录名 `Private MCP`；把 `YOUR_USERNAME` 换成你的用户名，保持 `localOnly: true`），再执行 `npm test`（**43/43** 测试约 1–2 秒跑完）。

### 添加到 Gemini / ChatGPT / Claude 本地 MCP

打开客户端的「设置自定义的关联应用」对话框，按以下字段直接填写：

- **选择设置方法**：`本地 MCP`
- **服务器名称**：`MacCommander`
- **说明**：`macOS 本地控制 MCP 服务`
- **命令**（任选一个预设，复制整行直接粘贴）：

```bash
# 完整版（全部 18 个工具）
node /path/to/MacCommander/mac-local-mcp.mjs

# 写代码（web-code）
node /path/to/MacCommander/mac-local-mcp.mjs --profile web-code

# 控桌面与浏览器（web-desktop）
node /path/to/MacCommander/mac-local-mcp.mjs --profile web-desktop
```

> **小提示**：如果客户端提示找不到 `node`，把开头的 `node` 换成终端 `which node` 输出的完整路径（例如 `/opt/homebrew/bin/node`）。

如果是使用 JSON 配置文件的客户端（如 Claude Desktop 的 `claude_desktop_config.json`）：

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

#### 按场景精简工具（`--profile` / `--exclude`）

可以通过参数只暴露当前对话需要的工具，节省上下文：

| Profile | 包含 / 排除范围 |
| :--- | :--- |
| `full` *(默认)* | 全部 18 个工具 |
| `core` | 排除可选扩展 `mac_blender`、`mac_llm`（16 个核心与桌面工具） |
| `web-code` | `mac_status`、`mac_shell`、`mac_process`、`mac_list_directory`、`mac_read_file`、`mac_write_file`、`mac_files`、`mac_code`、`mac_llm` |
| `web-desktop` | `mac_status`、`mac_shell`、`mac_files`、`mac_screenshot`、`mac_click`、`mac_move`、`mac_key`、`mac_type`、`mac_scroll`、`mac_desktop`、`mac_browser`、`mac_llm` |
| `antigravity` | 排除 `mac_shell`、`mac_process`、`mac_list_directory`、`mac_read_file`、`mac_write_file` |
| `blender` | `mac_status`、`mac_files`、`mac_blender`、`mac_screenshot` |

示例：`"args": ["/path/to/MacCommander/mac-local-mcp.mjs", "--profile", "web-code"]`。

---

## 进阶与可选配置

<details>
<summary><strong>后台常驻守护进程（macOS LaunchAgent）</strong></summary>

参考 [examples/local.private-mcp.agent.plist.example](examples/local.private-mcp.agent.plist.example)，可将 `mac-agent.mjs` 注册为用户级常驻服务来监听 `local-ipc.sock`。加载前请替换其中的 `YOUR_USERNAME`，并按 `which node` 核对 `node` 路径（Apple Silicon 默认为 `/opt/homebrew/bin/node`，Intel Mac 通常为 `/usr/local/bin/node`）与仓库克隆路径（默认示例为 `~/MacCommander/mac-agent.mjs`）：

```bash
cp examples/local.private-mcp.agent.plist.example \
  ~/Library/LaunchAgents/local.private-mcp.agent.plist
launchctl load ~/Library/LaunchAgents/local.private-mcp.agent.plist
```

</details>

<details>
<summary><strong>原生 macOS 桌面自动化（ax-action 编译说明）</strong></summary>

`mac_status` 无需任何额外辅助程序即可开箱运行，并会返回 `desktopHelperAvailable` 与 `axActionAvailable` 状态。

如需启用后台无障碍操作（`vendor/ax-action`），可执行：

```bash
swiftc -O \
  -framework Foundation -framework ApplicationServices -framework AppKit \
  vendor/ax-action.swift -o vendor/ax-action
```

GUI 工具（`mac_screenshot`、`mac_desktop`、`mac_click`、`mac_move`、`mac_key`、`mac_type`、`mac_scroll`）还需在数据目录安装可选的 `Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop` 并授予 macOS **辅助功能**与**屏幕录制**权限。缺失时这些工具会返回清晰的安装引导提示，而不是原始 `ENOENT` 报错。

</details>

<details>
<summary><strong>其他可选集成（rtk / 远程传输）</strong></summary>

- **命令精简改写（`rtk`）**：默认关闭。设置环境变量 `PRIVATE_MCP_ENABLE_RTK=1` 后才会在 `mac_shell` 中启用 `rtk rewrite`（单次调用传 `raw: true` 可跳过）。
- **远程传输（`mac-ws-client*.mjs` / HTTP 轮询）**：默认关闭（`agent.json` 中 `localOnly: true`）。**本开源项目不提供公共中转服务器**，默认 100% 纯本地运行；如需接入你自己的私人 HTTPS 网关，请直接参考 **[docs/REMOTE-GATEWAY.md](docs/REMOTE-GATEWAY.md)**。

</details>

<details>
<summary><strong>版本更新亮点（v1.1.0 – v1.2.1）</strong></summary>

- **v1.2.1**：MacCommander.app 与菜单栏伴侣自动跟随 macOS 系统语言（中/英，零冗余切换开关）；DMG 安装背景升级中英双语；首页重绘 4 层全向下动态主图。
- **v1.2.0**：上线 npmjs（`maccommander`）、官方 MCP Registry（`io.github.shencanming/maccommander`）与 Homebrew Cask；补全 18 工具精确标注（默认零确认窗，支持 `--strict-hints`）；`mac_read_file` 支持 `paths` 批量读与负 `offset` 倒序尾读；新增 `--profile core` 与 App 内 `mac_blender`/`mac_llm` 开关。
- **v1.1.1**：新增「扩展模型（LLM）」原生设置页（Ollama / LM Studio / OpenAI 兼容预设与测连拉模）；统一共享 `denyRead`（含 APFS 大小写与符号链接防御）、`dataDir` 整目录读写封锁、`mac_code` 非 Python `Parent.method` 消歧、UID 隔离 `tempDir` 与后台首包 `stdout`/`stderr` 分离。
- **v1.1.0**：`MacCommander.app` 内置常驻桌面引擎（`ScreenCaptureKit` 截屏、UTF-16 分块输入、`drag`/`batch` 连发、全局双击 `Esc` 急停、鼠标礼让归位）与 Chrome V2.1 `(tabId, ver)` 锁、`expectedLabel`、`loop_breaker`、`hover visibleDelta`。

完整记录见 [GitHub Releases](https://github.com/shencanming/MacCommander/releases)。

</details>

---

## 环境要求

- **macOS** *（依赖 `/bin/zsh`、Unix Socket、`sandbox-exec`、`LaunchAgent` 与无障碍接口）*
- **Node.js `>= 22.0.0`** *（已在 Node `24.16.0` 验证通过）*
- **Python 3** *（用于 `mac-document-helper.py` 与 `private-mcp-blender-bridge.py`）*

## 开源协议

MIT — 详见 [LICENSE](LICENSE)。

`vendor/ws/` 内置了 MIT 协议的 [`ws`](https://github.com/websockets/ws) `8.22.0`（详见 [vendor/ws/LICENSE](vendor/ws/LICENSE)）。
