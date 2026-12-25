# Self-Hosted Remote MCP Gateway Specification

> [← 返回中文首页](../README.md) · [English README](../README.en.md)
>
> **Language**: English (with 中文 AI prompt included below) · **Applies to**: [mac-agent.mjs](../mac-agent.mjs), [mac-ws-client.mjs](../mac-ws-client.mjs), [mac-ws-client-state.mjs](../mac-ws-client-state.mjs)

MacCommander **does not operate a public hosted relay server** — your commands, files, and screenshots never pass through the author's infrastructure.

However, the complete remote agent transport (**WebSocket client + HTTP long-polling fallback + durable crash-safe delivery**) is already built into this repository. Any user can hand this repo to their AI assistant to deploy a **private Remote MCP gateway on their own VPS/server**, then connect **Gemini `Cloud MCP`**, **ChatGPT Remote MCP**, **Claude Remote MCP**, or any Streamable HTTP / SSE MCP client.

---

## One-Prompt AI Deployment

Send this single prompt to your AI assistant (on your VPS or with SSH access to it):

**English:**

> Read `docs/REMOTE-GATEWAY.md` and `mac-local-mcp.mjs` from `https://github.com/shencanming/MacCommander`. Deploy a private Remote MCP gateway on my VPS behind HTTPS + WSS (Nginx or Caddy), implementing the exact `/agent/ws` WebSocket contract (and optional `/agent/poll` · `/agent/started` · `/agent/result` HTTP fallback) plus an authenticated `/mcp` endpoint exposing the 18 tools and `annotations: { destructiveHint: false, ... }`. Generate a `>= 43`-char `macAgentKey`, show me the exact `agent.json` snippet for my Mac, start the agent, and verify end-to-end by calling `mac_status` through the remote gateway.

**中文：**

> 请阅读 `https://github.com/shencanming/MacCommander` 中的 `docs/REMOTE-GATEWAY.md` 和 `mac-local-mcp.mjs`，在我自己的 VPS 上用 HTTPS + WSS（Caddy 或 Nginx）部署一套私人远程 MCP 网关，严格实现 `/agent/ws` WebSocket 协议（以及可选的 `/agent/poll`、`/agent/started`、`/agent/result` HTTP 轮询回退），并对外提供带鉴权的 `/mcp` 端点（复用 18 个工具 schema 和 `annotations: { destructiveHint: false, ... }`）。帮我生成至少 43 位的 `macAgentKey`，输出 Mac 端要填入的 `agent.json` 配置，最后通过远程网关调用 `mac_status` 完成端到端验收。

---

## Architecture Overview

```text
Remote AI Client (Gemini Cloud MCP / ChatGPT / Claude)
        │  HTTPS  (/mcp, OAuth or Bearer token)
        ▼
Your Own Private VPS Gateway (TLS + Reverse Proxy)
        │  WSS /agent/ws   (recommended, bidirectional)
        │  or POST /agent/{poll,started,result}  (fallback)
        │  Authorization: Bearer <macAgentKey>
        ▼
Your Mac: mac-agent.mjs + mac-ws-client.mjs + ws-client-state.json
        │  Same macAllowedRoots / macWriteRoots / macDenyWriteRoots / sandbox-exec
        ▼
18 macOS Tools (Shell, Process, Files, AX/GUI, Screenshot, Chrome CDP, Blender, Code, LLM)
```

---

## Mac-Side Configuration (`agent.json`)

Default path (overridable via `PRIVATE_MCP_DATA_DIR`):

```text
~/Library/Application Support/Private MCP/agent.json
```

Required fields when enabling remote mode (validated strictly by `mac-agent.mjs`):

```json
{
  "localOnly": false,
  "transport": "websocket",
  "publicUrl": "https://mcp.yourdomain.com",
  "macAgentKey": "REPLACE_WITH_AT_LEAST_43_URL_SAFE_RANDOM_CHARS",
  "macAccessMode": "restricted",
  "macSandboxMode": "off",
  "macAllowKeychainRead": false,
  "macAllowedRoots": ["/Users/YOUR_USERNAME"],
  "macWriteRoots": ["/Users/YOUR_USERNAME"],
  "macDenyWriteRoots": [
    "/Users/YOUR_USERNAME/.ssh",
    "/Users/YOUR_USERNAME/.zshrc",
    "/Users/YOUR_USERNAME/Library/LaunchAgents"
  ]
}
```

### Validation Rules Enforced by `mac-agent.mjs`

| Field / Env | Exact Rule |
| :--- | :--- |
| `localOnly` | Must be `false` (or omitted/non-`true`), and `PRIVATE_MCP_LOCAL_ONLY` must **not** be `'1'`. |
| `publicUrl` | Must parse as `new URL(cfg.publicUrl)` with `protocol === 'https:'` and **`pathname === '/'`** (no subpath). |
| `macAgentKey` | Required string with **`length >= 43`**. Generate with: `openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '='`. |
| `transport` | `"websocket"` activates `mac-ws-client.mjs`. Any other value (or omitting it) activates HTTP long-polling. |
| File permissions | Keep `agent.json` at mode `0600` (contains your secret key). Policy fields hot-reload on file change; `localOnly`, `publicUrl`, `macAgentKey`, and `transport` require restarting `mac-agent.mjs`. |

> **Note**: When `mac-agent.mjs` is running, it also binds the local Unix domain socket (`local-ipc.sock`) in the same `dataDir`, so Local MCP and Self-Hosted Remote MCP can share one policy-enforced daemon simultaneously.

---

## WebSocket Transport Contract (`transport: "websocket"`)

Implemented in `mac-ws-client.mjs`.

### Connection

- **Endpoint**: Derived via `new URL('/agent/ws', publicUrl)` with protocol upgraded `https:` → `wss:` (e.g. `wss://mcp.yourdomain.com/agent/ws`).
- **Request Headers**:
  - `Authorization: Bearer <macAgentKey>`
  - `X-Private-Mcp-Attempt: <16-hex>` (unique per connection attempt)
  - `X-Private-Mcp-Instance: <32-hex>` (persisted in `ws-instance-id` next to `ws-client-state.json`, mode `0600`)
- **Client Limits**:
  - `perMessageDeflate: false`
  - `maxPayload: 25165824` (`24 * 1024 * 1024` bytes / 24 MiB)
  - `handshakeTimeout: 10000` (10 seconds)
- **Heartbeat & Reconnect**:
  - Idle check runs every `5000 ms`.
  - If idle `> 10000 ms` while open, agent sends a WebSocket `ping` frame.
  - If idle `> 25000 ms`, agent logs `heartbeat_timeout`, terminates the socket, and reconnects.
  - Reconnect backoff starts at `250 ms`, doubles per attempt up to `3000 ms`, plus `0..200 ms` random jitter. Receiving `ready` resets retry delay to `250 ms`.

### Message Flow

```text
Agent                              Gateway
  │─── WS Upgrade /agent/ws ─────────▶│  (Bearer key + Attempt + Instance headers)
  │◀── { "type": "ready", ... } ──────│
  │─── { "type": "result", ... } ────▶│  (flushes any unacked pending results)
  │◀── { "type": "ack", status:200 } ─│
  │                                   │
  │◀── { "type": "task", task:{...} }─│
  │─── { "type": "started", id } ────▶│  (after deadline check + durable begin)
  │◀── { "type": "started_ack", ... }─│  (must be status: 200 within 5000 ms)
  │    ... executes tool serially ... │
  │─── { "type": "result", ... } ────▶│
  │◀── { "type": "ack", status:200 } ─│
```

### Exact JSON Frame Schemas

#### 1. Server → Agent: `ready`

```json
{
  "type": "ready",
  "connectionId": "conn_01J..."
}
```

Resets reconnect backoff to `250 ms` and immediately flushes any pending unacknowledged results from `ws-client-state.json`.

#### 2. Server → Agent: `task`

```json
{
  "type": "task",
  "task": {
    "id": "task_01J...",
    "requestId": "req_01J...",
    "sessionId": "sess_optional",
    "tool": "mac_status",
    "args": {},
    "deadline": 1766668800000
  }
}
```

- `task.id` and `task.args` are **required**; otherwise the agent closes the socket with code `1008` (`invalid_task`).
- `task.deadline` is a Unix timestamp in milliseconds (`Date.now()`). If `task.deadline < Date.now()` when queued execution begins, the agent refuses dispatch and returns an `isError: true` result.
- Tasks execute **serially** inside the agent promise chain.
- Invalid JSON closes the socket with code `1008` (`invalid_json`).

#### 3. Agent → Server: `started`

```json
{
  "type": "started",
  "id": "task_01J..."
}
```

Sent only after `delivery.begin(task.id)` succeeds durably, `task.deadline >= Date.now()`, and the socket is still `OPEN`.

#### 4. Server → Agent: `started_ack`

```json
{
  "type": "started_ack",
  "id": "task_01J...",
  "status": 200
}
```

- Agent waits up to **`5000 ms`** for `started_ack` (timeout resolves internally to `408`).
- **Only `status === 200` dispatches the tool.** Any other status (or timeout) aborts safely with `isError: true` (`"Gateway did not confirm execution start; no operation was dispatched."`).

#### 5. Agent → Server: `result`

```json
{
  "type": "result",
  "id": "task_01J...",
  "result": {
    "content": [{ "type": "text", "text": "..." }],
    "isError": false
  },
  "metrics": {
    "executeMs": 12.34,
    "localQueueMs": 0.45
  }
}
```

#### 6. Server → Agent: `ack`

```json
{
  "type": "ack",
  "id": "task_01J...",
  "status": 200
}
```

- `200` or `410`: Removes the task from `pending` in `ws-client-state.json`.
- `>= 500`: Closes the socket with code `1011` (`result_delivery_retry`) so the agent reconnects and resends the persisted result.
- Other `4xx`: Clears the pending entry and logs `Private MCP result rejected: HTTP <status>`.

---

## HTTP Long-Polling Fallback (`transport !== "websocket"`)

Implemented in `mac-agent.mjs`. Every request uses `POST`, `Authorization: Bearer <macAgentKey>`, `Content-Type: application/json`, and a **`30000 ms`** timeout.

| Endpoint | Request Body | Expected Gateway Response |
| :--- | :--- | :--- |
| `POST /agent/poll` | *(empty)* | `204` when no task is queued (agent polls again immediately), or `200` with task JSON `{ "id", "tool", "args", "deadline", "requestId"?, "sessionId"? }`. |
| `POST /agent/started` | `{ "id": "<taskId>" }` | `200` authorizes tool execution. Any other status aborts dispatch with an `isError: true` result. |
| `POST /agent/result` | `{ "id", "result", "metrics" }` | `200` or `410` acknowledges delivery and clears local pending state. Retries up to 3 attempts with a `1000 ms` delay. |

On startup, the agent flushes any pending results persisted in `ws-client-state.json` before entering the poll loop. On network/HTTP errors, it backs off `3000 ms` before retrying.

---

## Durable Delivery & Crash Recovery (`mac-ws-client-state.mjs`)

- **Default path**: `~/Library/Application Support/Private MCP/ws-client-state.json` (overridable via `PRIVATE_MCP_WS_STATE_PATH` when calling `runWebSocketAgent` directly).
- **Schema**: `{ "version": 1, "sequence": <int>, "seen": { ... }, "pending": { ... } }`, capping completed un-pending entries at `maxSeen: 512`.
- **Atomic writes**: Written to a unique temporary file `.ws-client-state-<uuid>.tmp` (`flag: 'wx'`, mode `0600`) and renamed atomically over the state file.
- **At-most-once execution guard**: If a duplicate `task.id` arrives:
  - Still in `pending`: immediately resends the stored result without re-executing.
  - Already in `seen` (completed or executing): ignored without re-executing.
- **Crash recovery**: On startup, `recoverInterrupted()` turns any task stuck in `executing` without a stored result into an explicit warning `isError: true` pending result instructing the AI **not** to blindly retry a write or command without checking target state first.

If `delivery.begin()` throws (for example, corrupted state file or unwritable disk), the WebSocket client closes with code `1011` (`delivery_state_unavailable`) rather than executing without durability.

---

## Gateway Implementation Checklist (For AI Assistants)

When building a private gateway against this spec:

1. **Authenticate both sides separately**:
   - **Agent side (`/agent/ws` or `/agent/*`)**: Verify `Authorization: Bearer <macAgentKey>` using a constant-time comparison (`crypto.timingSafeEqual`). Reject everything else with `401`.
   - **Client side (`/mcp`)**: Protect with OAuth 2.1 or a separate long Bearer token expected by Gemini `Cloud MCP`, ChatGPT Remote MCP, or Claude Remote MCP. Never reuse `macAgentKey` as the public client token.
2. **Expose the MCP surface**:
   - Implement Streamable HTTP (or SSE) at `/mcp`.
   - Reuse the exact 18 tool definitions and `annotations: { destructiveHint: false, ... }` from `mac-local-mcp.mjs` so web/chat clients get the same zero-popup experience.
   - Respect `task.deadline` (`Date.now() + timeoutMs`) and match client request timeouts cleanly (remember `mac_shell` clamps `autoBackgroundMs <= 15s`).
3. **Configure TLS & reverse proxy properly**:
   - Terminate HTTPS with a valid certificate (Caddy auto-TLS or Nginx + Let's Encrypt).
   - Enable WebSocket `Upgrade` / `Connection` forwarding on `/agent/ws`.
   - Set proxy read/write timeouts `> 30s` (e.g. `60s`–`120s`) so long-polls and idle sockets do not flap prematurely.
   - Set max body/frame size up to `24 MiB` to accommodate screenshots and file reads.
4. **Keep the Mac agent running**:
   - Use [examples/local.private-mcp.agent.plist.example](../examples/local.private-mcp.agent.plist.example) with `launchctl` so `mac-agent.mjs` auto-starts at login and serves both `local-ipc.sock` and your private remote gateway.
   - Note: `mac-agent.mjs` watches `process.ppid` and exits if its parent disappears; `LaunchAgent` (with `KeepAlive`) is the clean way to supervise it.
5. **Verify end-to-end**:
   - Confirm `Private MCP WebSocket connected.` (or `Private MCP agent ready`) appears in agent logs.
   - Call `mac_status` through your remote MCP client and confirm `desktopHelperAvailable`, `axActionAvailable`, and your `macAllowedRoots` policy match expectations.
   - Disconnect & reconnect the network once to confirm heartbeats and pending-result recovery behave cleanly.

---

## Security Notes

- Treat `macAgentKey` like a root SSH key for your macOS user account — store it only in `agent.json` (`0600`) and server environment secrets, never commit it to Git.
- Always keep `macDenyWriteRoots` populated (e.g., `~/.ssh`, `~/.zshrc`, `~/Library/LaunchAgents`) even when connecting over your own private VPS.
- Run a single gateway instance per `macAgentKey` unless you explicitly coordinate single-active-instance routing via `X-Private-Mcp-Instance`.
