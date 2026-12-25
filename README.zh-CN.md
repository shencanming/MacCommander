<p align="center">
  <img src="assets/logo.svg" width="128" height="128" alt="MacCommander Logo" />
</p>

<h1 align="center">MacCommander</h1>

<p align="center">
  <strong>专为 Gemini、ChatGPT 等网页/对话端 AI 打造的 macOS 本地 MCP — 直接填一行本地启动命令，安全操控你的 Mac。</strong>
</p>

<p align="center">
  <img alt="macOS" src="https://img.shields.io/badge/platform-macOS-111827?style=flat&logo=apple&logoColor=white" />
  <img alt="Node 22+" src="https://img.shields.io/badge/node-22%2B-0ea5e9?style=flat&logo=nodedotjs&logoColor=white" />
  <img alt="Zero npm install" src="https://img.shields.io/badge/deps-zero%20npm%20install-6366f1?style=flat" />
  <img alt="Tests 16/16" src="https://img.shields.io/badge/tests-16%2F16%20passing-10b981?style=flat" />
  <img alt="MIT License" src="https://img.shields.io/badge/license-MIT-64748b?style=flat" />
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <img src="assets/banner.svg" width="100%" alt="MacCommander — 在 Gemini、ChatGPT 和 Claude 中操控你的 Mac" />
</p>

命令行编程工具（CLI）本身已经自带一堆终端和文件工具。**MacCommander 专门为支持 Local MCP 的网页/对话端 AI（Gemini、ChatGPT、Claude Desktop 等）打造**——只需填一行本地启动命令（`node /path/to/MacCommander/mac-local-mcp.mjs`），就能在你预先设定的 `agent.json` 策略（支持 `restricted` / `full` 模式）内获得**零确认窗直连、全栈一站式的 macOS 接管体验**，告别反复弹确认和手动复制敲终端。

> [!IMPORTANT]
> **安全提示**：MacCommander 以你当前登录的 macOS 用户权限运行，属于高权限本地助手，**不是**多租户强隔离容器。连接任何 AI 客户端前，请务必在 `agent.json` 中配置好 `macAllowedRoots`、`macWriteRoots` 与 `macDenyWriteRoots`。

---

## 一键部署（直接丢给你的 AI 助手）

把仓库地址发给你的 AI 助手，附上这一句话就行：

> 帮我在 Mac 上一键安装 `https://github.com/shencanming/MacCommander`，并把可以直接粘贴到 Gemini / ChatGPT / Claude「本地 MCP」里的启动命令给我。

或者自己直接复制执行这一行：

```bash
git clone https://github.com/shencanming/MacCommander.git ~/MacCommander && cd ~/MacCommander && npm run setup
```

### 给 AI 助手的执行规范（别搞复杂）

1. **不要**运行 `npm install`——本项目零外部 npm 依赖，克隆即可用。
2. 直接执行上面的 `git clone ... && npm run setup`——它会自动校验 macOS 与 Node `>= 22`、生成带真实用户目录的 `agent.json`（默认 `localOnly: true`，绝不覆盖已有配置）、跑完自检测试，并输出带完整 `node` 路径的启动命令。
3. 直接把输出的 **单行命令** 交回给用户，让用户粘贴进「本地 MCP」对话框即可（需要结构化输出可加 `--json`）。

---

## 为什么做 MacCommander？（对比市面普通 MCP）

最初受 [Desktop Commander](https://desktopcommander.app/) 启发，针对网页/对话端 AI 操控 macOS 时的真实痛点从底层重做——不是又一个简陋的 shell/file 套壳：

| 常见痛点 | 市面普通本地 MCP | MacCommander（macOS 原生版） |
| :--- | :--- | :--- |
| **反复弹确认窗 & 手动复制敲终端** | 每次操作弹窗确认，或者让用户不停在网页和终端之间来回复制命令 | **零确认窗直连、全栈一站式接管**：工具默认声明 `destructiveHint: false`，在你预先设定的 `agent.json` 策略（支持 `restricted` / `full` 权限模式）内直接以本机用户权限一气呵成跑完，不用反复点确认、也不用碰终端 |
| **跑长命令直接卡超时** | 一直同步阻塞，直到对话客户端超时断连丢结果 | 阻塞等待统一封顶 `<= 15s`（`autoBackgroundMs` / `wait`），超时自动转入 `mac_process` 后台会话续跑 |
| **改坏文件 / 并发写冲突** | 直接覆盖写入，没有校验和，也没有备份回滚 | 按路径串行写锁 + 临时文件原子重命名 + `expectedSha256` 乐观锁 + 写前自动备份（超过 `100` 份 / `14` 天自动清理） |
| **权限太粗、容易误操作** | 无限制执行命令，或只有一层简单目录判断 | `macAllowedRoots` / `macWriteRoots` / `macDenyWriteRoots`（默认保护 `.ssh` / `.zshrc` / `LaunchAgents`）+ 危险命令拦截 + 可选 macOS `sandbox-exec` |
| **宿主沙箱拦住桌面与浏览器** | 只能困在客户端子进程里，易被 TCC/沙箱限制 | 优先走 `LaunchAgent` 托管的 Unix Socket 守护进程（`local-ipc.sock`），未启动时自动惰性回退到进程内执行 |
| **能力分散，要装五六个 MCP** | 往往只有终端 + 读写文件，文档/浏览器/GUI/3D 全得另装 | **一套 18 个工具全包**：终端、文件、PDF/DOCX/XLSX 文档、Chrome CDP、macOS 原生无障碍后台控制、Blender、代码符号、可选本地 LLM，并内置 `web-code` / `web-desktop` 预设 |
| **安装折腾 / 依赖云端中转** | 需要 `npm install` / `npx` 拉包，或登录第三方云端中转 | **零 `npm install`**（纯 Node `>= 22`，内置 MIT `ws@8.22.0`）、**100% 纯本地**（`localOnly: true`），附带专为 AI 助手设计的 `npm run setup` 一键脚本 |
| **排障日志泄露隐私** | 原始 stdout/stderr、文件内容、命令参数全往日志里 dump | 按日分片 `local-mcp-trace-YYYY-MM-DD.log`（保留 7 天）+ 闭集 `errorCode` 枚举，属性测试确保零密钥泄露 |

---

## 架构总览

<p align="center">
  <img src="assets/architecture-zh.svg" width="100%" alt="MacCommander 架构总览" />
</p>

- **AI 客户端**：Gemini、ChatGPT、Claude Desktop 等支持本地 MCP（stdio）的网页/对话端客户端。
- **入口层（`mac-local-mcp.mjs`）**：工具集过滤、按日脱敏日志与有界 IPC 超时协调。
- **执行层（`mac-agent.mjs`）**：路径权限校验、按路径写锁、可选 `sandbox-exec` 与工具调度。
- **默认纯本地**：`localOnly: true`，不需要云端中转或外部服务器。
- **仅限 macOS**：深度依赖 `/bin/zsh`、Unix 进程组、Unix Socket、`LaunchAgent`、`sandbox-exec`、JXA（`osascript`）和无障碍接口（`vendor/ax-action.swift`），不支持 Windows。

---

## 工具能力一览

### 核心工具（7 个，零额外二进制依赖）

| 工具名 | 功能说明 |
| :--- | :--- |
| `mac_status` | 查看运行身份、权限、路径策略、`desktopHelperAvailable` / `axActionAvailable` 及可选最近日志 |
| `mac_shell` | 执行终端命令，长耗时任务自动转入后台会话（`autoBackgroundMs <= 15s`） |
| `mac_process` | 管理持久化后台终端会话（`start` / `output` / `wait` / `input` / `terminate` / `list`） |
| `mac_list_directory` | 目录浏览，支持 `depth`（`1–5`）、`offset` 与 `limit` 分页 |
| `mac_read_file` | UTF-8 文本读取，返回 SHA-256 校验和并支持按行分页 |
| `mac_write_file` | 原子写入，支持 `expectedSha256` 乐观锁与自动备份 |
| `mac_files` | 搜索、编辑、补丁、复制、移动，以及文档提取/转换（`TXT` / `MD` / `PDF` / `DOCX` / `XLSX`） |

### 可选扩展（11 个，按需配置）

| 工具名 | 依赖 / 说明 |
| :--- | :--- |
| `mac_browser` | Headless / CDP Chrome 自动化（基于内置 `ws@8.22.0`） |
| `mac_blender` | 通过 `private-mcp-blender-bridge.py` 连接运行中的 Blender |
| `mac_code` | 代码符号导航与编辑（`.py` 使用 Python `ast`；其他语言采用正则与括号匹配，复杂 JS/TS/Swift 建议配合复核） |
| `mac_llm` | 可选调用 `llm-providers.json` 配置的 OpenAI 兼容网关（默认关闭/为空） |
| `mac_desktop`、`mac_screenshot`、`mac_click`、`mac_move`、`mac_key`、`mac_type`、`mac_scroll` | 原生 macOS 桌面控制，需编译 `vendor/ax-action` 和/或提供可选 `Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop`，并授予“辅助功能”与“屏幕录制”权限 |

---

## 手动部署与客户端配置

如果不想跑 `npm run setup`，手动克隆仓库、把 `agent.example.json` 复制到 `~/Library/Application Support/Private MCP/agent.json`（把 `YOUR_USERNAME` 换成你的用户名，保持 `localOnly: true`），再执行 `npm test`（**16/16** 测试约 1 秒跑完）。

### 添加到 Gemini / ChatGPT / Claude 本地 MCP

打开客户端的「设置自定义的关联应用」对话框，按以下字段直接填写：

- **选择设置方法**：`本地 MCP`
- **服务器名称**：`MacCommander`
- **说明**：`macOS 本地控制 MCP 服务`
- **命令**（任选一个预设，整行直接复制粘贴）：

| 预设场景 | 命令（整行直接复制粘贴） |
| :--- | :--- |
| **完整版（全部 18 个工具）** | `node /path/to/MacCommander/mac-local-mcp.mjs` |
| **网页写代码（`web-code`）** | `node /path/to/MacCommander/mac-local-mcp.mjs --profile web-code` |
| **网页控桌面与浏览器（`web-desktop`）** | `node /path/to/MacCommander/mac-local-mcp.mjs --profile web-desktop` |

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
| `web-code` | `mac_status`、`mac_shell`、`mac_process`、`mac_list_directory`、`mac_read_file`、`mac_write_file`、`mac_files`、`mac_code`、`mac_llm` |
| `web-desktop` | `mac_status`、`mac_shell`、`mac_files`、`mac_screenshot`、`mac_click`、`mac_move`、`mac_key`、`mac_type`、`mac_scroll`、`mac_desktop`、`mac_browser`、`mac_llm` |
| `antigravity` | 排除 `mac_shell`、`mac_process`、`mac_list_directory`、`mac_read_file`、`mac_write_file` |
| `blender` | `mac_status`、`mac_files`、`mac_blender`、`mac_screenshot` |

示例：`"args": ["/path/to/MacCommander/mac-local-mcp.mjs", "--profile", "web-code"]`。

---

## 进阶与可选配置

<details>
<summary><strong>后台常驻守护进程（macOS LaunchAgent）</strong></summary>

参考 [examples/local.private-mcp.agent.plist.example](examples/local.private-mcp.agent.plist.example)，可将 `mac-agent.mjs` 注册为用户级常驻服务来监听 `local-ipc.sock`。加载前请替换其中的 `YOUR_USERNAME` 和 `node` 路径：

```bash
cp examples/local.private-mcp.agent.plist.example ~/Library/LaunchAgents/local.private-mcp.agent.plist
launchctl load ~/Library/LaunchAgents/local.private-mcp.agent.plist
```

</details>

<details>
<summary><strong>原生 macOS 桌面自动化（ax-action 编译说明）</strong></summary>

`mac_status` 无需任何额外辅助程序即可开箱运行，并会返回 `desktopHelperAvailable` 与 `axActionAvailable` 状态。

如需启用后台无障碍操作（`vendor/ax-action`），可执行：

```bash
swiftc -O -framework Foundation -framework ApplicationServices -framework AppKit vendor/ax-action.swift -o vendor/ax-action
```

GUI 工具（`mac_screenshot`、`mac_desktop`、`mac_click`、`mac_move`、`mac_key`、`mac_type`、`mac_scroll`）还需在数据目录安装可选的 `Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop` 并授予 macOS **辅助功能**与**屏幕录制**权限。缺失时这些工具会返回清晰的安装引导提示，而不是原始 `ENOENT` 报错。

</details>

<details>
<summary><strong>其他可选集成（rtk / 远程传输）</strong></summary>

- **命令精简改写（`rtk`）**：默认关闭。设置环境变量 `PRIVATE_MCP_ENABLE_RTK=1` 后才会在 `mac_shell` 中启用 `rtk rewrite`（单次调用传 `raw: true` 可跳过）。
- **远程传输（`mac-ws-client*.mjs` / HTTP 轮询）**：默认关闭（`agent.json` 中 `localOnly: true`）。**本开源项目不提供公共中转服务器**，默认 100% 纯本地运行；可选的 WebSocket 客户端与 HTTP 轮询分支仅用于接入你自己自建的 HTTPS 网关。

</details>

---

## 环境要求

- **macOS** *（依赖 `/bin/zsh`、Unix Socket、`sandbox-exec`、`LaunchAgent` 与无障碍接口）*
- **Node.js `>= 22.0.0`** *（已在 Node `24.16.0` 验证通过）*
- **Python 3** *（用于 `mac-document-helper.py` 与 `private-mcp-blender-bridge.py`）*

## 开源协议

MIT — 详见 [LICENSE](LICENSE)。

`vendor/ws/` 内置了 MIT 协议的 [`ws`](https://github.com/websockets/ws) `8.22.0`（详见 [vendor/ws/LICENSE](vendor/ws/LICENSE)）。
