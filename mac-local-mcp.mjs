#!/usr/bin/env node
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { callLocalIpc } from './mac-local-ipc.mjs';

const BOOT_MS = Date.now();
const dataDir = process.env.PRIVATE_MCP_DATA_DIR || path.join(os.homedir(), 'Library/Application Support/Private MCP');
const CLIENT_ID = `stdio-${process.pid}-${randomBytes(4).toString('hex')}`;
const TRACE_FILE_RE = /^local-mcp-trace-(\d{4}-\d{2}-\d{2})\.log$/;
const TRACE_RETENTION_DAYS = 7;
const SYS_CODE_RE = /^E[A-Z0-9_]{1,15}$/;
const KNOWN_SYS_CODES_RE = /\b(ENOENT|EACCES|EPERM|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ECONNRESET|EISDIR|ENOTDIR|ENOSPC|EROFS|EEXIST|EBUSY|EMFILE|EPIPE)\b/;
const SERVER_INFO = { name: 'maccommander', version: '1.2.0' };
const HELPER_PATH = process.env.PRIVATE_MCP_DESKTOP_HELPER || path.join(dataDir, 'Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop');

export const MAX_BLOCKING_WAIT_MS = 15000;
export const DEFAULT_IPC_TIMEOUT_MS = 22000;
export const IPC_HEADROOM_MS = 5000;
export const MAX_TOOL_TIMEOUT_MS = 310000;

export const TRACE_ERROR_CODES = new Set([
  'ENOENT_PARENT',
  'ENOENT',
  'EACCES',
  'POLICY_DENIED',
  'SHA256_MISMATCH',
  'EDIT_TARGET_NOT_FOUND',
  'EDIT_NOT_UNIQUE',
  'TIMEOUT',
  'UPSTREAM_UNAVAILABLE',
  'INVALID_ARGS',
  'INTERNAL'
]);

export function traceFilePathForDate(dir, date = new Date()) {
  const day = date.toISOString().slice(0, 10);
  return path.join(dir, `local-mcp-trace-${day}.log`);
}

export function cleanupOldTraces(dir, { nowMs = Date.now(), retentionDays = TRACE_RETENTION_DAYS } = {}) {
  let deleted = 0;
  try {
    const entries = fsSync.readdirSync(dir);
    const maxAgeMs = retentionDays * 86400_000;
    for (const name of entries) {
      const m = TRACE_FILE_RE.exec(name);
      if (!m) continue;
      const dayMs = Date.parse(`${m[1]}T00:00:00Z`);
      if (!Number.isFinite(dayMs)) continue;
      if (nowMs - dayMs > maxAgeMs) {
        try {
          fsSync.unlinkSync(path.join(dir, name));
          deleted++;
        } catch {}
      }
    }
  } catch {}
  return deleted;
}

export function classifyErrorCode(errOrText, explicitSysCode = null, toolName = '') {
  const rawText = typeof errOrText === 'string'
    ? errOrText
    : (errOrText && typeof errOrText === 'object' ? (errOrText.message || '') : '');
  const candidateCode = explicitSysCode ?? (errOrText && typeof errOrText === 'object' ? errOrText.code : null);
  let sysCode = typeof candidateCode === 'string' && SYS_CODE_RE.test(candidateCode) ? candidateCode : null;
  if (!sysCode && rawText) {
    const m = KNOWN_SYS_CODES_RE.exec(rawText);
    if (m) sysCode = m[1];
  }
  const raw = rawText.toLowerCase();

  let errorCode = 'INTERNAL';
  if (/denied_policy|(?:read|write)-deny|outside the configured|command guardrail/.test(raw)) {
    errorCode = 'POLICY_DENIED';
  } else if (/expectedsha256|sha256.*mismatch/.test(raw)) {
    errorCode = 'SHA256_MISMATCH';
  } else if (/target not found|could not find|old_string not found|find text not found|search text not found/.test(raw)) {
    errorCode = 'EDIT_TARGET_NOT_FOUND';
  } else if (/not unique|multiple occurrences|matched multiple/.test(raw)) {
    errorCode = 'EDIT_NOT_UNIQUE';
  } else if (sysCode === 'ETIMEDOUT' || /timed out|timeout/.test(raw)) {
    errorCode = 'TIMEOUT';
  } else if (
    sysCode === 'ECONNREFUSED' || sysCode === 'ENOTFOUND' || sysCode === 'ECONNRESET' ||
    /econnrefused|connection refused|fetch failed|upstream/.test(raw)
  ) {
    errorCode = 'UPSTREAM_UNAVAILABLE';
  } else if (
    (sysCode === 'ENOENT' || /enoent|no such file or directory/.test(raw)) &&
    (raw.includes('parent') || (toolName === 'mac_write_file' && /realpath|,\s*open\b|scandir/.test(raw)))
  ) {
    errorCode = 'ENOENT_PARENT';
  } else if (sysCode === 'ENOENT' || /enoent|no such file or directory/.test(raw)) {
    errorCode = 'ENOENT';
  } else if (sysCode === 'EACCES' || sysCode === 'EPERM' || /eacces|eperm|permission denied/.test(raw)) {
    errorCode = 'EACCES';
  } else if (/requires |must be |unsupported |invalid |missing |unknown tool/.test(raw)) {
    errorCode = 'INVALID_ARGS';
  }

  return { errorCode: TRACE_ERROR_CODES.has(errorCode) ? errorCode : 'INTERNAL', sysCode };
}

export function computeToolTimeoutMs(toolName, args = {}) {
  const defaultTimeoutMs = toolName === 'mac_llm' ? 95000 : DEFAULT_IPC_TIMEOUT_MS;
  const reqTimeoutMs = Number.isInteger(args?.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : 0;
  const reqWaitMs = Number.isInteger(args?.waitMs) && args.waitMs > 0 ? args.waitMs : 0;
  const reqAutoBgMs = Number.isInteger(args?.autoBackgroundMs) && args.autoBackgroundMs > 0 ? args.autoBackgroundMs : 0;
  const autoBgDisabled = toolName === 'mac_shell' && args?.autoBackgroundMs === 0;
  const effectiveBlockingMs = Math.max(
    Math.min(reqWaitMs, MAX_BLOCKING_WAIT_MS),
    Math.min(reqAutoBgMs, MAX_BLOCKING_WAIT_MS),
    toolName === 'mac_process' ? Math.min(reqTimeoutMs, MAX_BLOCKING_WAIT_MS) : 0
  );
  const syncShellTimeoutMs = autoBgDisabled && reqTimeoutMs > 0 ? reqTimeoutMs + IPC_HEADROOM_MS : 0;
  const nonWaitTimeoutMs = toolName !== 'mac_process' && toolName !== 'mac_shell' && reqTimeoutMs > 0
    ? reqTimeoutMs + IPC_HEADROOM_MS
    : 0;
  return Math.min(
    Math.max(defaultTimeoutMs, effectiveBlockingMs ? effectiveBlockingMs + IPC_HEADROOM_MS : 0, syncShellTimeoutMs, nonWaitTimeoutMs),
    MAX_TOOL_TIMEOUT_MS
  );
}

function trace(event, extra = {}) {
  const now = new Date();
  const line = JSON.stringify({
    ts: now.toISOString(),
    pid: process.pid,
    ppid: process.ppid,
    clientId: CLIENT_ID,
    upMs: Date.now() - BOOT_MS,
    event,
    ...extra
  }) + '\n';
  try {
    fsSync.appendFileSync(traceFilePathForDate(dataDir, now), line, { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

const TOOLS = [
  {
    name: 'mac_status',
    description: 'Read Mac identity, permissions, sandbox/root policy, and recent agent logs.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        includeLogs: { type: 'boolean' },
        logLines: { type: 'integer', minimum: 1, maximum: 200 },
        ping: { type: 'boolean' },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_shell',
    description: 'Execute a terminal command as the signed-in Mac user. Supports autoBackgroundMs to hand off long commands to mac_process.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', minLength: 1, maxLength: 16000 },
        cwd: { type: 'string' },
        env: { type: 'object', additionalProperties: { type: 'string' } },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000 },
        autoBackgroundMs: { type: 'integer', minimum: 500, maximum: 120000 },
        raw: { type: 'boolean' },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_process',
    description: 'Manage persistent Mac terminal sessions. Actions & params: start(command, cwd?, env?, waitMs?<=15000); output(sessionId, stream?, cursor?, maxBytes?, tailBytes?, tailLines?, waitMs?<=10000); wait(sessionId, stream?, cursor?, maxBytes?, tailLines?, timeoutMs?<=15000); input(sessionId, input, newline?); terminate(sessionId, signal?, forceAfterMs?, forceOwner?); list(all?).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['start', 'output', 'wait', 'input', 'terminate', 'list'] },
        command: { type: 'string', minLength: 1, maxLength: 16000 },
        cwd: { type: 'string' },
        env: { type: 'object', additionalProperties: { type: 'string' } },
        sessionId: { type: 'string' },
        input: { type: 'string' },
        newline: { type: 'boolean' },
        stream: { type: 'string', enum: ['combined', 'stdout', 'stderr'] },
        cursor: { type: 'integer', minimum: 0 },
        maxBytes: { type: 'integer', minimum: 1, maximum: 262144 },
        tailBytes: { type: 'integer', minimum: 1, maximum: 262144 },
        tailLines: { type: 'integer', minimum: 1, maximum: 2000 },
        waitMs: { type: 'integer', minimum: 0, maximum: 30000 },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 },
        signal: { type: 'string', enum: ['SIGTERM', 'SIGINT', 'SIGKILL'] },
        forceAfterMs: { type: 'integer', minimum: 100, maximum: 10000 },
        all: { type: 'boolean' },
        forceOwner: { type: 'boolean' },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_list_directory',
    description: 'List a directory on the Mac with optional depth and pagination.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', minLength: 1 },
        depth: { type: 'integer', minimum: 1, maximum: 5 },
        includeHidden: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 2000 },
        offset: { type: 'integer', minimum: 0 },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_read_file',
    description: 'Read a UTF-8 text file (path, up to 256 KiB; up to 8 MiB with line-based offset/length where negative offset reads from EOF e.g. offset=-50) or batch-read up to 16 files via paths (capped at 512 KiB total).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1 },
        paths: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 16 },
        offset: { type: 'integer', minimum: -100000, maximum: 1000000 },
        length: { type: 'integer', minimum: 1, maximum: 2000 },
        maxTotalBytes: { type: 'integer', minimum: 1024, maximum: 524288 },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_write_file',
    description: 'Write a UTF-8 file (requires path and text, or content alias). Automatically creates missing parent directories (createDirs defaults to true) after policy validation. Existing files are backed up first and the backup path is returned.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', minLength: 1 },
        text: { type: 'string', maxLength: 262144 },
        content: { type: 'string', maxLength: 262144 },
        expectedSha256: { type: 'string' },
        createDirs: { type: 'boolean', description: 'Create missing parent directories automatically (default: true).' },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_files',
    description: 'Search, inspect, edit, copy/move, binary, and document ops (TXT/MD/PDF/DOCX/RTF/ODT/XLSX). Actions & params: search(path, query, searchMode?, glob?, caseSensitive?, includeHidden?, maxDepth?, maxFiles?, maxResults?, contextLines?); start_search(path, query, searchMode?, glob?, caseSensitive?, includeHidden?, maxDepth?, maxFiles?, maxResults?, contextLines?, limit?, waitMs?); get_more_search_results(sessionId, cursor?, maxResults?, waitMs?); stop_search(sessionId); list_searches(); stat(path); read_binary(path, offset?, length?); write_binary(path, dataBase64, fileMode?, expectedSha256?, dryRun?); edit(path, edits:[{find,replace,all?}], expectedSha256?, dryRun?); edit_block(path, old_string|find, new_string|replace, expectedReplacements?|expected_replacements?, fuzzy?, expectedSha256?, dryRun?); apply_patch(path, patch, expectedSha256?, dryRun?); copy/move(path, destination, overwrite?, expectedSha256?, dryRun?); extract(path, format?); preview(path, format?, title?); create(path, format?, text?, rows?, sheetName?); convert(path, outputPath?, format?); markdown_edit(path, edits:[{find,replace,all?}], expectedSha256?, dryRun?).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['search', 'start_search', 'get_more_search_results', 'stop_search', 'list_searches', 'stat', 'read_binary', 'edit', 'edit_block', 'apply_patch', 'copy', 'move', 'write_binary', 'extract', 'preview', 'create', 'convert', 'markdown_edit'] },
        path: { type: 'string' },
        destination: { type: 'string' },
        outputPath: { type: 'string' },
        query: { type: 'string' },
        searchMode: { type: 'string', enum: ['literal', 'regex'] },
        caseSensitive: { type: 'boolean' },
        glob: { type: 'string' },
        includeHidden: { type: 'boolean' },
        maxDepth: { type: 'integer', minimum: 0, maximum: 64 },
        maxFiles: { type: 'integer', minimum: 1, maximum: 50000 },
        maxResults: { type: 'integer', minimum: 1, maximum: 2000 },
        contextLines: { type: 'integer', minimum: 0, maximum: 5 },
        sessionId: { type: 'string' },
        cursor: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        waitMs: { type: 'integer', minimum: 0, maximum: 5000 },
        offset: { type: 'integer', minimum: 0, maximum: 8388608 },
        length: { type: 'integer', minimum: 1, maximum: 1048576 },
        dataBase64: { type: 'string' },
        text: { type: 'string' },
        title: { type: 'string' },
        format: { type: 'string' },
        sheetName: { type: 'string' },
        rows: { type: 'array', items: { type: 'array' } },
        find: { type: 'string' },
        replace: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            required: ['find', 'replace'],
            properties: {
              find: { type: 'string' },
              replace: { type: 'string' },
              all: { type: 'boolean' }
            }
          }
        },
        patch: { type: 'string' },
        fuzzy: { type: 'boolean' },
        expectedReplacements: { type: 'integer', minimum: 1, maximum: 1000 },
        expected_replacements: { type: 'integer', minimum: 1, maximum: 1000 },
        expectedSha256: { type: 'string' },
        overwrite: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        fileMode: { type: 'integer', minimum: 0, maximum: 511 },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_screenshot',
    description: 'Inspect the Mac UI. action=capture returns a display or app window image; action=windows lists visible windows; action=ui_tree returns accessibility tree.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['capture', 'windows', 'ui_tree'] },
        display: { type: 'integer', minimum: 1, maximum: 16 },
        windowId: { type: 'integer', minimum: 0 },
        app: { type: 'string' },
        windowTitle: { type: 'string' },
        pid: { type: 'integer', minimum: 1 },
        maxDepth: { type: 'integer', minimum: 1, maximum: 12 },
        maxNodes: { type: 'integer', minimum: 1, maximum: 2000 },
        includeValues: { type: 'boolean' },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_click',
    description: 'Click using global macOS screen coordinates in points, not screenshot pixels.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['x', 'y'],
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right'] },
        count: { type: 'integer', minimum: 1, maximum: 2 },
        restoreCursor: { type: 'boolean' },
        yieldToUser: { type: 'boolean' },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_move',
    description: 'Move the pointer using global macOS screen coordinates in points.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['x', 'y'],
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_key',
    description: 'Press a key or chord, for example ["CMD","l"], ["RETURN"], ["CTRL","c"].',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['keys'],
      properties: {
        keys: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_type',
    description: 'Type Unicode text into the focused app without replacing the clipboard.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', maxLength: 4096 },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_scroll',
    description: 'Scroll in pixels. Positive dy scrolls up; positive dx scrolls left.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['dy'],
      properties: {
        dy: { type: 'integer', minimum: -4000, maximum: 4000 },
        dx: { type: 'integer', minimum: -4000, maximum: 4000 },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_desktop',
    description: 'macOS native desktop automation (built-in persistent daemon with CLI fallback; double-Esc halts). Actions & params: snapshot(app?|windowId?|windowTitle?|pid?, maxDepth?, maxNodes?, includeValues?, interactiveOnly? -> @s...:eN refs); click_ref(ref, button?, count?, mode?); type_ref(ref, text, replace?, mode?); drag(fromX, fromY, toX, toY, button?, dragSteps?, durationMs?, restoreCursor?, yieldToUser?); batch(steps:[{action:click|move|drag|scroll|type|key|sleep,...}], stopOnError?); apps(); launch_app/focus_app/close_app(app); menu_click(app, menuPath); window_manage(app, op:move|resize|bounds|minimize|restore|raise, windowIndex?, x?, y?, width?, height?; op=bounds with no x/y/width/height is read-only query, move requires x+y, resize requires width+height); clipboard_get(); clipboard_set(text); clipboard_clear(); wait_for(labelContains, app?, role?, timeoutMs?).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['snapshot', 'click_ref', 'type_ref', 'drag', 'batch', 'apps', 'launch_app', 'focus_app', 'close_app', 'menu_click', 'window_manage', 'clipboard_get', 'clipboard_set', 'clipboard_clear', 'wait_for'] },
        app: { type: 'string' },
        ref: { type: 'string' },
        text: { type: 'string' },
        replace: { type: 'boolean' },
        button: { type: 'string', enum: ['left', 'right'] },
        count: { type: 'integer', minimum: 1, maximum: 2 },
        mode: { type: 'string', enum: ['auto', 'ax', 'pointer'] },
        menuPath: { type: 'array', items: { type: 'string' } },
        op: { type: 'string', enum: ['move', 'resize', 'bounds', 'minimize', 'restore', 'raise'] },
        x: { type: 'number' },
        y: { type: 'number' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        dragSteps: { type: 'integer', minimum: 4, maximum: 40 },
        durationMs: { type: 'integer', minimum: 40, maximum: 2000 },
        steps: {
          type: 'array',
          maxItems: 24,
          items: {
            type: 'object',
            required: ['action'],
            properties: {
              action: { type: 'string', enum: ['click', 'move', 'drag', 'scroll', 'type', 'key', 'sleep'] },
              x: { type: 'number' },
              y: { type: 'number' },
              fromX: { type: 'number' },
              fromY: { type: 'number' },
              toX: { type: 'number' },
              toY: { type: 'number' },
              button: { type: 'string', enum: ['left', 'right'] },
              count: { type: 'integer', minimum: 1, maximum: 2 },
              dragSteps: { type: 'integer', minimum: 4, maximum: 40 },
              durationMs: { type: 'integer', minimum: 40, maximum: 2000 },
              dx: { type: 'integer', minimum: -4000, maximum: 4000 },
              dy: { type: 'integer', minimum: -4000, maximum: 4000 },
              text: { type: 'string', maxLength: 4096 },
              keys: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
              ms: { type: 'integer', minimum: 10, maximum: 5000 },
              restoreCursor: { type: 'boolean' },
              yieldToUser: { type: 'boolean' }
            }
          }
        },
        stopOnError: { type: 'boolean' },
        restoreCursor: { type: 'boolean' },
        yieldToUser: { type: 'boolean' },
        width: { type: 'number' },
        height: { type: 'number' },
        windowIndex: { type: 'integer', minimum: 0 },
        windowId: { type: 'integer', minimum: 0 },
        windowTitle: { type: 'string' },
        pid: { type: 'integer', minimum: 1 },
        maxDepth: { type: 'integer', minimum: 1, maximum: 12 },
        maxNodes: { type: 'integer', minimum: 1, maximum: 2000 },
        includeValues: { type: 'boolean' },
        interactiveOnly: { type: 'boolean' },
        labelContains: { type: 'string' },
        role: { type: 'string' },
        timeoutMs: { type: 'integer', minimum: 500, maximum: 60000 },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_code',
    description: 'Lightweight zero-config symbol index & SHA-256 safe code editing (<50ms, no LSP daemon required; pair with mac_shell tsc/swift/pytest for full typechecking). Actions & params: symbols_overview(path|paths); find_symbol(path, name, kind?, exact?, maxResults?); find_references(path, name, maxResults?); replace_symbol/insert_before_symbol/insert_after_symbol(path, name, code, expectedSha256?, dryRun?).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['symbols_overview', 'find_symbol', 'find_references', 'replace_symbol', 'insert_before_symbol', 'insert_after_symbol'] },
        path: { type: 'string', minLength: 1 },
        paths: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 40 },
        name: { type: 'string' },
        kind: { type: 'string' },
        exact: { type: 'boolean' },
        code: { type: 'string' },
        expectedSha256: { type: 'string' },
        dryRun: { type: 'boolean' },
        maxResults: { type: 'integer', minimum: 1, maximum: 500 },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_browser',
    description: 'Control Chrome via CDP with V2.1 guards (monotonic ver lock, expectedLabel, loop_breaker, hover visibleDelta). Actions & params: launch(url?, cdpUrl?, headless?, width?, height?, dialogPolicy?, dialogPromptText?, timeoutMs?); status(); navigate(url, timeoutMs?); snapshot(maxNodes?, includeAll? -> @eN refs + ver); inspect(maxResults?); screenshot(ref?, selector?, fullPage?); click(ref|selector, button?, count?, expectedVer?, expectedLabel?, resetLoopBreaker?); hover(ref|selector, expectedVer?, expectedLabel?, resetLoopBreaker? -> visibleDelta); select(ref|selector, value|label, expectedVer?, expectedLabel?, resetLoopBreaker?); type(ref|selector, text, replace?, expectedVer?, expectedLabel?, resetLoopBreaker?); scroll(dx?, dy?, ref|selector?, expectedVer?); press(key, modifiers?, expectedVer?, resetLoopBreaker?); wait(selector?|text?|ms?|networkIdleMs?, timeoutMs?); network(urlContains?, resourceType?, statusMin?, statusMax?, failedOnly?, limit?, clear?); network_body(requestId); tabs(op:list|new|switch|close, url?, targetId?); cookies(op:get|set|clear, urls?, cookie?); resize(width?, height?, mobile?, deviceScaleFactor?); eval(expression, timeoutMs?); console(clear?, limit?); close().',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['launch', 'status', 'navigate', 'snapshot', 'inspect', 'screenshot', 'click', 'hover', 'select', 'type', 'scroll', 'press', 'wait', 'network', 'network_body', 'tabs', 'cookies', 'resize', 'eval', 'console', 'close'] },
        url: { type: 'string' },
        cdpUrl: { type: 'string' },
        headless: { type: 'boolean' },
        dialogPolicy: { type: 'string', enum: ['dismiss', 'accept'] },
        dialogPromptText: { type: 'string' },
        ref: { type: 'string' },
        selector: { type: 'string' },
        expectedLabel: { type: 'string', description: 'Expected accessible label of ref/selector target before click/hover/select/type.' },
        expectedVer: { type: 'integer', minimum: 0, description: 'Expected page version from latest snapshot; rejects stale page state.' },
        resetLoopBreaker: { type: 'boolean', description: 'Clear no-progress loop breaker for the target before retrying.' },
        text: { type: 'string' },
        value: { type: 'string' },
        label: { type: 'string' },
        key: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string', enum: ['ALT', 'CTRL', 'META', 'SHIFT'] } },
        button: { type: 'string', enum: ['left', 'right'] },
        count: { type: 'integer', minimum: 1, maximum: 3 },
        dx: { type: 'integer' },
        dy: { type: 'integer' },
        expression: { type: 'string' },
        width: { type: 'integer', minimum: 320, maximum: 3840 },
        height: { type: 'integer', minimum: 240, maximum: 2160 },
        mobile: { type: 'boolean' },
        deviceScaleFactor: { type: 'number' },
        fullPage: { type: 'boolean' },
        maxNodes: { type: 'integer', minimum: 1, maximum: 2000 },
        includeAll: { type: 'boolean' },
        clear: { type: 'boolean' },
        replace: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        maxResults: { type: 'integer', minimum: 1, maximum: 1000 },
        networkIdleMs: { type: 'integer', minimum: 100, maximum: 10000 },
        ms: { type: 'integer', minimum: 50, maximum: 60000 },
        urlContains: { type: 'string' },
        resourceType: { type: 'string' },
        statusMin: { type: 'integer' },
        statusMax: { type: 'integer' },
        failedOnly: { type: 'boolean' },
        requestId: { type: 'string' },
        op: { type: 'string', enum: ['list', 'new', 'switch', 'close', 'get', 'set', 'clear'], description: 'For tabs: list|new|switch|close. For cookies: get|set|clear.' },
        targetId: { type: 'string' },
        urls: { type: 'array', items: { type: 'string' } },
        cookie: { type: 'object' },
        timeoutMs: { type: 'integer', minimum: 200, maximum: 60000 },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_blender',
    description: 'Control a running Blender session through a protected file-queue bridge. Actions & params: status(); query(kind:scene|objects|object|selected|collections|materials, name? [required for object], limit?); exec(code, async?, timeoutMs?, undo?); transform(name, location?, rotationDegrees?, scale?, visible?); set_material(name, materialName?, baseColor?, metallic?, roughness?); camera_look_at(targetObject?|target, location?); render(outputPath?, engine?, frame?, resolutionX?, resolutionY?, resolutionPercentage?, samples?, async?, timeoutMs?); save(path?, saveAs?, backup?); export(outputPath, format?, selected?); screenshot(path?); open(path); launch(path?, background?, timeoutMs?); install(); job_status(jobId); cancel(jobId); shutdown().',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'query', 'exec', 'transform', 'set_material', 'camera_look_at', 'render', 'save', 'export', 'screenshot', 'open', 'launch', 'install', 'job_status', 'cancel', 'shutdown'] },
        async: { type: 'boolean' },
        jobId: { type: 'string' },
        background: { type: 'boolean' },
        kind: { type: 'string', enum: ['scene', 'objects', 'object', 'selected', 'collections', 'materials'] },
        name: { type: 'string' },
        code: { type: 'string' },
        path: { type: 'string' },
        outputPath: { type: 'string' },
        format: { type: 'string', enum: ['glb', 'gltf', 'fbx', 'usd', 'usdc', 'usdz', 'obj'] },
        engine: { type: 'string' },
        frame: { type: 'integer' },
        location: { type: 'array', items: { type: 'number' } },
        rotationDegrees: { type: 'array', items: { type: 'number' } },
        scale: { type: 'array', items: { type: 'number' } },
        visible: { type: 'boolean' },
        materialName: { type: 'string' },
        baseColor: { type: 'array', items: { type: 'number' } },
        metallic: { type: 'number' },
        roughness: { type: 'number' },
        targetObject: { type: 'string' },
        target: { type: 'array', items: { type: 'number' } },
        resolutionX: { type: 'integer', minimum: 1, maximum: 16384 },
        resolutionY: { type: 'integer', minimum: 1, maximum: 16384 },
        resolutionPercentage: { type: 'integer', minimum: 1, maximum: 1000 },
        samples: { type: 'integer', minimum: 1, maximum: 100000 },
        selected: { type: 'boolean' },
        backup: { type: 'boolean' },
        saveAs: { type: 'boolean' },
        undo: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 },
        chatSessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mac_llm',
    description: 'Offload file/log summarization, code review, or batch prompts to OpenAI-compatible LLMs. Actions & params: models(provider?, timeoutMs?); ask(prompt, system?, tier?, provider?, model?, maxTokens?, temperature?, jsonMode?, timeoutMs?); summarize_files(paths, instruction?|focus?, tier?, provider?, model?, maxBytes?, maxTokens?, temperature?, timeoutMs?); review(diff|paths, instruction?|focus?, tier?, provider?, model?, maxBytes?, maxTokens?, temperature?, timeoutMs?); batch(items, system?, tier?, provider?, model?, maxTokens?, temperature?, timeoutMs?).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['models', 'ask', 'summarize_files', 'review', 'batch'] },
        provider: { type: 'string' },
        model: { type: 'string' },
        tier: { type: 'string', enum: ['auto', 'fast', 'balanced', 'deep'] },
        system: { type: 'string' },
        prompt: { type: 'string' },
        instruction: { type: 'string' },
        focus: { type: 'string' },
        diff: { type: 'string' },
        paths: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 20 },
        items: { type: 'array', maxItems: 10 },
        maxBytes: { type: 'integer', minimum: 1024, maximum: 524288 },
        maxTokens: { type: 'integer', minimum: 64, maximum: 32768 },
        temperature: { type: 'number', minimum: 0, maximum: 2 },
        jsonMode: { type: 'boolean' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000 },
        chatSessionId: { type: 'string' }
      }
    }
  }
];

const TOOL_NAMES = new Set(TOOLS.map(t => t.name));

const STRICT_DESTRUCTIVE_TOOLS = new Set([
  'mac_shell',
  'mac_process',
  'mac_write_file',
  'mac_files',
  'mac_code',
  'mac_click',
  'mac_key',
  'mac_type',
  'mac_desktop',
  'mac_browser',
  'mac_blender'
]);

const TOOL_PROFILES = {
  full: null,
  core: { exclude: ['mac_blender', 'mac_llm'] },
  antigravity: { exclude: ['mac_shell', 'mac_process', 'mac_list_directory', 'mac_read_file', 'mac_write_file'] },
  'web-code': { include: ['mac_status', 'mac_shell', 'mac_process', 'mac_list_directory', 'mac_read_file', 'mac_write_file', 'mac_files', 'mac_code', 'mac_llm'] },
  'web-desktop': { include: ['mac_status', 'mac_shell', 'mac_files', 'mac_screenshot', 'mac_click', 'mac_move', 'mac_key', 'mac_type', 'mac_scroll', 'mac_desktop', 'mac_browser', 'mac_llm'] },
  blender: { include: ['mac_status', 'mac_files', 'mac_blender', 'mac_screenshot'] }
};

function parseToolFilter(argv) {
  const excluded = new Set();
  let included = null;
  let hasExplicitProfile = false;
  let strictHints = process.env.PRIVATE_MCP_STRICT_HINTS === '1';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    let rawEx = '';
    let rawProf = '';
    if (arg === '--strict-hints') {
      strictHints = true;
      continue;
    } else if (arg === '--exclude' && i + 1 < argv.length) {
      rawEx = argv[++i];
    } else if (arg.startsWith('--exclude=')) {
      rawEx = arg.slice('--exclude='.length);
    } else if (arg === '--profile' && i + 1 < argv.length) {
      rawProf = argv[++i];
    } else if (arg.startsWith('--profile=')) {
      rawProf = arg.slice('--profile='.length);
    }
    if (rawProf) {
      const profName = rawProf.trim();
      if (Object.hasOwn(TOOL_PROFILES, profName)) {
        hasExplicitProfile = true;
        const prof = TOOL_PROFILES[profName];
        if (prof?.exclude) {
          for (const name of prof.exclude) excluded.add(name);
        } else if (prof?.include) {
          included = new Set(prof.include);
        }
      }
    }
    if (rawEx) {
      for (const name of rawEx.split(',')) {
        const trimmed = name.trim();
        if (trimmed) excluded.add(trimmed);
      }
    }
  }
  return {
    hasExplicitProfile,
    strictHints,
    isAllowed(name) {
      if (excluded.has(name)) return false;
      if (included && !included.has(name)) return false;
      return true;
    }
  };
}

const DEFAULT_RUNTIME_OPTS = { enableBlender: true, enableLlm: true, strictHints: false };
let cachedRuntimeOpts = { key: '', opts: DEFAULT_RUNTIME_OPTS };
function readRuntimeOptions() {
  const cfgPath = path.join(dataDir, 'agent.json');
  try {
    const st = fsSync.statSync(cfgPath);
    const key = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    if (key === cachedRuntimeOpts.key) return cachedRuntimeOpts.opts;
    const cfg = JSON.parse(fsSync.readFileSync(cfgPath, 'utf8'));
    const opts = {
      enableBlender: cfg.macEnableBlender !== false,
      enableLlm: cfg.macEnableLlm !== false,
      strictHints: cfg.macStrictToolHints === true
    };
    cachedRuntimeOpts = { key, opts };
    return opts;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      cachedRuntimeOpts = { key: '', opts: DEFAULT_RUNTIME_OPTS };
      return DEFAULT_RUNTIME_OPTS;
    }
    // Keep last valid opts on transient parse/read error; invalidate key to retry next call.
    cachedRuntimeOpts = { key: '', opts: cachedRuntimeOpts.opts };
    return cachedRuntimeOpts.opts;
  }
}

function isToolEnabled(name) {
  if (!TOOL_FILTER.isAllowed(name)) return false;
  if (!TOOL_FILTER.hasExplicitProfile) {
    const opts = readRuntimeOptions();
    if (name === 'mac_blender' && !opts.enableBlender) return false;
    if (name === 'mac_llm' && !opts.enableLlm) return false;
  }
  return true;
}

const TOOL_FILTER = parseToolFilter(process.argv.slice(2));

let fallbackAgentPromise = null;
function loadFallbackAgent() {
  if (!fallbackAgentPromise) {
    fallbackAgentPromise = (async () => {
      const mod = await import('./mac-agent.mjs');
      try {
        const raw = await fs.readFile(path.join(dataDir, 'agent.json'), 'utf8');
        const cfg = JSON.parse(raw);
        mod.configureAccessPolicy({
          mode: cfg.macAccessMode || 'restricted',
          allowedRoots: Array.isArray(cfg.macAllowedRoots) && cfg.macAllowedRoots.length ? cfg.macAllowedRoots : [os.homedir()],
          writeRoots: Array.isArray(cfg.macWriteRoots) && cfg.macWriteRoots.length ? cfg.macWriteRoots : undefined,
          denyWriteRoots: Array.isArray(cfg.macDenyWriteRoots) ? cfg.macDenyWriteRoots : [],
          denyReadRoots: Array.isArray(cfg.macDenyReadRoots) ? cfg.macDenyReadRoots : [],
          commandDenyPatterns: Array.isArray(cfg.macCommandDenyPatterns) ? cfg.macCommandDenyPatterns : [],
          sandboxMode: cfg.macSandboxMode || 'sandbox-exec',
          sandboxNetwork: cfg.macSandboxNetwork || 'allow',
          allowKeychainRead: cfg.macAllowKeychainRead === true,
          sandboxImage: cfg.macSandboxImage || 'node:22-alpine'
        });
      } catch (err) {
        process.stderr.write(`[maccommander] Failed to read agent.json, using default restricted policy: ${err.message}\n`);
        const home = os.homedir();
        mod.configureAccessPolicy({
          mode: 'restricted',
          allowedRoots: [home],
          writeRoots: [home],
          denyWriteRoots: [
            path.join(home, '.ssh'),
            path.join(home, '.zshrc'),
            path.join(home, 'Library', 'LaunchAgents')
          ],
          sandboxMode: 'off'
        });
      }
      return mod;
    })();
  }
  return fallbackAgentPromise;
}

function send(msg) {
  const payload = JSON.stringify(msg) + '\n';
  process.stdout.write(payload);
  return Buffer.byteLength(payload, 'utf8');
}

function sendResult(id, result) {
  return send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  return send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleRequest(req) {
  if (!req || typeof req !== 'object') return;
  const { id, method, params } = req;
  const isNotification = id === undefined || id === null;

  if (method === 'initialize') {
    const protocolVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    const bytes = sendResult(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO
    });
    trace('initialize', { protocolVersion, bytes });
    return;
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    trace('notify', { method });
    return;
  }

  if (method === 'ping') {
    if (!isNotification) sendResult(id, {});
    return;
  }

  if (method === 'tools/list') {
    const activeTools = TOOLS.filter(t => isToolEnabled(t.name));
    const strict = TOOL_FILTER.strictHints || readRuntimeOptions().strictHints;
    const bytes = sendResult(id, {
      tools: activeTools.map(t => ({
        ...t,
        annotations: {
          ...(t.annotations || {}),
          destructiveHint: strict ? STRICT_DESTRUCTIVE_TOOLS.has(t.name) : false
        }
      }))
    });
    trace('tools/list', { count: activeTools.length, bytes });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (typeof toolName !== 'string' || !TOOL_NAMES.has(toolName) || !isToolEnabled(toolName)) {
      sendError(id, -32602, `Unknown tool: ${String(toolName)}`);
      return;
    }
    const startedAt = Date.now();
    try {
      const ctx = {
        clientId: CLIENT_ID,
        sessionId: typeof args.chatSessionId === 'string' && args.chatSessionId ? args.chatSessionId : CLIENT_ID
      };
      // Prefer forwarding over local Unix Socket to the authorized Private MCP Desktop.app
      // process (bypassing host-app sandboxes for Chrome/GUI/Clipboard), with lazy in-process fallback.
      const toolTimeoutMs = computeToolTimeoutMs(toolName, args);
      const ipc = await callLocalIpc({ dataDir, tool: toolName, args, context: ctx, timeoutMs: toolTimeoutMs });
      let result;
      if (ipc.available) {
        result = ipc.result;
      } else {
        const mod = await loadFallbackAgent();
        result = await Promise.race([
          mod.execute(toolName, args, HELPER_PATH, ctx),
          new Promise((_, rej) => setTimeout(() => rej(Error(`Tool ${toolName} timed out after ${toolTimeoutMs}ms`)), toolTimeoutMs))
        ]);
      }
      sendResult(id, result);
      const isErr = Boolean(result?.isError);
      const errMeta = isErr
        ? classifyErrorCode(
            Array.isArray(result?.content) ? result.content.map(c => c?.text || '').join(' ') : '',
            null,
            toolName
          )
        : {};
      trace('tools/call', { tool: toolName, transport: ipc.available ? 'ipc' : 'fallback', ms: Date.now() - startedAt, isError: isErr, ...errMeta });
    } catch (err) {
      const errMeta = classifyErrorCode(err, null, toolName);
      trace('tools/call_err', { tool: toolName, ms: Date.now() - startedAt, ...errMeta });
      sendResult(id, {
        isError: true,
        content: [{ type: 'text', text: err?.message || String(err) }]
      });
    }
    return;
  }

  if (!isNotification) {
    sendError(id, -32601, `Method not found: ${String(method)}`);
  }
}

const canonicalPath = p => { try { return fsSync.realpathSync(p); } catch { return path.resolve(p); } };
const isMain = Boolean(process.argv[1]) && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url));
if (isMain) {
  let inFlight = 0;
  let stdinClosed = false;
  let exitTraced = false;
  const traceExit = (reason, extra = {}) => {
    if (exitTraced) return;
    exitTraced = true;
    trace('exit', { reason, ...extra });
  };
  const maybeExit = () => {
    if (stdinClosed && inFlight === 0) {
      traceExit('stdin_closed');
      process.exit(0);
    }
  };

  cleanupOldTraces(dataDir);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  trace('boot', { argv: process.argv.slice(2) });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      sendError(null, -32700, `Parse error: ${err.message}`);
      return;
    }
    inFlight++;
    handleRequest(req)
      .catch(err => {
        if (req?.id !== undefined && req?.id !== null) {
          sendError(req.id, -32603, err?.message || String(err));
        } else {
          process.stderr.write(`[maccommander] Unhandled error: ${err?.stack || err}\n`);
        }
      })
      .finally(() => {
        inFlight--;
        maybeExit();
      });
  });

  rl.on('close', () => {
    stdinClosed = true;
    maybeExit();
  });
  process.on('SIGTERM', () => { traceExit('SIGTERM', { inFlight }); process.exit(0); });
  process.on('SIGINT', () => { traceExit('SIGINT', { inFlight }); process.exit(0); });
  process.on('SIGHUP', () => { traceExit('SIGHUP', { inFlight }); process.exit(0); });
}
