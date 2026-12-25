import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  TRACE_ERROR_CODES,
  MAX_BLOCKING_WAIT_MS,
  DEFAULT_IPC_TIMEOUT_MS,
  MAX_TOOL_TIMEOUT_MS,
  classifyErrorCode,
  traceFilePathForDate,
  cleanupOldTraces,
  computeToolTimeoutMs
} from '../mac-local-mcp.mjs';
import { createMacProcessManager } from '../mac-process-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');
const LOCAL_MCP_ENTRY = path.join(PROJECT_DIR, 'mac-local-mcp.mjs');
const CLIENT_HARD_CAP_MS = 25000;
const SYS_CODE_RE = /^E[A-Z0-9_]{1,15}$/;

test('P1-A/B/C: timeout chain monotonicity and parameter alignment', () => {
  const waitCandidates = [undefined, 0, -500, 500, 8000, 12000, 14000, 15000, 20000, 30000, 60000, 120000, 400000];
  const tools = ['mac_shell', 'mac_process', 'mac_read_file', 'mac_write_file', 'mac_llm'];

  assert.equal(MAX_BLOCKING_WAIT_MS, 15000);
  assert.equal(DEFAULT_IPC_TIMEOUT_MS, 22000);
  assert.equal(MAX_TOOL_TIMEOUT_MS, 310000);

  for (const tool of tools) {
    for (const timeoutMs of waitCandidates) {
      for (const waitMs of waitCandidates) {
        for (const autoBackgroundMs of [undefined, 0, 500, 12000, 15000, 20000, 120000]) {
          const args = {};
          if (timeoutMs !== undefined) args.timeoutMs = timeoutMs;
          if (waitMs !== undefined) args.waitMs = waitMs;
          if (autoBackgroundMs !== undefined) args.autoBackgroundMs = autoBackgroundMs;

          const got = computeToolTimeoutMs(tool, args);
          assert.ok(Number.isInteger(got) && got > 0, `invalid timeout ${got}`);
          assert.ok(got <= MAX_TOOL_TIMEOUT_MS, `exceeded hard max ${got}`);

          if (tool === 'mac_process') {
            const effWait = Math.max(
              Number.isInteger(waitMs) && waitMs > 0 ? Math.min(waitMs, MAX_BLOCKING_WAIT_MS) : 0,
              Number.isInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_BLOCKING_WAIT_MS) : 0
            );
            assert.ok(effWait <= MAX_BLOCKING_WAIT_MS);
            assert.ok(effWait + 2000 < got, `IPC inversion for mac_process: effWait=${effWait}, got=${got}`);
            assert.ok(got < CLIENT_HARD_CAP_MS, `mac_process exceeded client cliff: ${got}`);
          }

          if (tool === 'mac_shell' && autoBackgroundMs !== 0) {
            const effAutoBg = Number.isInteger(autoBackgroundMs) && autoBackgroundMs > 0
              ? Math.min(autoBackgroundMs, MAX_BLOCKING_WAIT_MS)
              : 12000;
            assert.ok(effAutoBg <= MAX_BLOCKING_WAIT_MS);
            assert.ok(effAutoBg + 2000 < got, `IPC inversion for mac_shell autoBg: effAutoBg=${effAutoBg}, got=${got}`);
            assert.ok(got < CLIENT_HARD_CAP_MS, `mac_shell autoBg exceeded client cliff: ${got}`);
          }

          if (tool === 'mac_shell' && autoBackgroundMs === 0 && Number.isInteger(timeoutMs) && timeoutMs > 0) {
            const expected = Math.min(Math.max(DEFAULT_IPC_TIMEOUT_MS, timeoutMs + 5000), MAX_TOOL_TIMEOUT_MS);
            assert.equal(got, expected, `sync mac_shell mismatch for timeoutMs=${timeoutMs}`);
          }

          if (tool === 'mac_llm' && (!Number.isInteger(timeoutMs) || timeoutMs <= 90000)) {
            assert.ok(got >= 95000, `mac_llm default timeout too low: ${got}`);
          }
        }
      }
    }
  }

  // Specific regression counterexample from audit:
  assert.equal(computeToolTimeoutMs('mac_shell', { autoBackgroundMs: 20000, timeoutMs: 60000 }), 22000);
  assert.equal(computeToolTimeoutMs('mac_process', { action: 'start', waitMs: 30000 }), 22000);
});

test('P1-D: mac_process wait defaults to 12000 and clamps max to 15000', async () => {
  const pm = createMacProcessManager();
  const started = pm.start({ command: 'echo hello_prop_test', cwd: os.tmpdir(), ownerClientId: 'test-client' });
  try {
    const waitedDefault = await pm.wait({ sessionId: started.sessionId });
    assert.equal(waitedDefault.clampedTimeoutMs, 12000);

    const waitedHigh = await pm.wait({ sessionId: started.sessionId, timeoutMs: 20000 });
    assert.equal(waitedHigh.clampedTimeoutMs, 15000);

    const waitedLow = await pm.wait({ sessionId: started.sessionId, timeoutMs: 0 });
    assert.equal(waitedLow.clampedTimeoutMs, 0);
  } finally {
    await pm.terminate({ sessionId: started.sessionId, signal: 'SIGKILL', forceOwner: true }).catch(() => {});
    pm.remove(started.sessionId);
  }
});

test('P2-A: closed-set errorCode classification leaks zero secrets', () => {
  const secret = 'sk-SECRET_TOKEN_987654321_DO_NOT_LOG';
  const cases = [
    {
      input: Object.assign(new Error(`ENOENT: no such file or directory, realpath '/tmp/${secret}/sub'`), { code: 'ENOENT' }),
      toolName: 'mac_write_file',
      expectedCode: 'ENOENT_PARENT',
      expectedSys: 'ENOENT'
    },
    {
      input: Object.assign(new Error(`ENOENT: no such file or directory, open '/tmp/${secret}.txt'`), { code: 'ENOENT' }),
      toolName: 'mac_read_file',
      expectedCode: 'ENOENT',
      expectedSys: 'ENOENT'
    },
    {
      input: Object.assign(new Error(`EACCES: permission denied, open '/tmp/${secret}'`), { code: 'EACCES' }),
      toolName: 'mac_write_file',
      expectedCode: 'EACCES',
      expectedSys: 'EACCES'
    },
    {
      input: new Error(`[DENIED_POLICY] Path is in the configured write-deny list: ${secret}`),
      toolName: 'mac_write_file',
      expectedCode: 'POLICY_DENIED'
    },
    {
      input: new Error(`expectedSha256 does not match the current file (${secret})`),
      toolName: 'mac_write_file',
      expectedCode: 'SHA256_MISMATCH'
    },
    {
      input: new Error(`expectedSha256 was provided, but target file does not exist. ${secret}`),
      toolName: 'mac_write_file',
      expectedCode: 'SHA256_MISMATCH'
    },
    {
      input: new Error(`Edit target not found in file: find="${secret}"`),
      toolName: 'mac_files',
      expectedCode: 'EDIT_TARGET_NOT_FOUND'
    },
    {
      input: new Error(`Edit target matched multiple occurrences (not unique): "${secret}"`),
      toolName: 'mac_files',
      expectedCode: 'EDIT_NOT_UNIQUE'
    },
    {
      input: new Error(`Tool mac_shell timed out after 22000ms ${secret}`),
      toolName: 'mac_shell',
      expectedCode: 'TIMEOUT'
    },
    {
      input: Object.assign(new Error(`fetch failed: ECONNREFUSED http://127.0.0.1:3436/?token=${secret}`), { code: 'ECONNREFUSED' }),
      toolName: 'mac_llm',
      expectedCode: 'UPSTREAM_UNAVAILABLE',
      expectedSys: 'ECONNREFUSED'
    },
    {
      input: new Error(`mac_write_file requires a string "text" parameter. ${secret}`),
      toolName: 'mac_write_file',
      expectedCode: 'INVALID_ARGS'
    },
    {
      input: Object.assign(new Error(`Unexpected crash dumping ${secret}`), { code: `BAD_${secret}` }),
      toolName: 'mac_shell',
      expectedCode: 'INTERNAL',
      expectedSys: null
    },
    {
      input: `ENOENT: no such file or directory, open '/Users/private/${secret}.env'`,
      toolName: 'mac_read_file',
      expectedCode: 'ENOENT',
      expectedSys: 'ENOENT'
    },
    {
      input: `EACCES: permission denied, open '/Users/private/${secret}.key'`,
      toolName: 'mac_files',
      expectedCode: 'EACCES',
      expectedSys: 'EACCES'
    },
    {
      input: `fetch failed: ECONNREFUSED http://127.0.0.1:3436/v1?secret=${secret}`,
      toolName: 'mac_llm',
      expectedCode: 'UPSTREAM_UNAVAILABLE',
      expectedSys: 'ECONNREFUSED'
    }
  ];

  for (const c of cases) {
    const out = classifyErrorCode(c.input, null, c.toolName);
    assert.ok(TRACE_ERROR_CODES.has(out.errorCode), `errorCode not in closed set: ${out.errorCode}`);
    assert.equal(out.errorCode, c.expectedCode);
    if (c.expectedSys !== undefined) {
      assert.equal(out.sysCode, c.expectedSys);
    }
    if (out.sysCode !== null) {
      assert.match(out.sysCode, SYS_CODE_RE);
    }
    const serialized = JSON.stringify(out);
    assert.ok(!serialized.includes(secret), `SECRET LEAKED: ${serialized}`);
    assert.ok(!serialized.includes('http://'), `URL LEAKED: ${serialized}`);
    assert.ok(!serialized.includes('find='), `RAW TEXT LEAKED: ${serialized}`);
  }
});

test('P3-A/B/C: multi-process concurrent daily trace sharding, ordering, 100% exit flush, and 7-day cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-trace-test-'));
  try {
    const N = 8;
    const now = new Date();
    const expectedShard = traceFilePathForDate(tmpDir, now);

    const runClient = (idx) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [LOCAL_MCP_ENTRY], {
        env: { ...process.env, PRIVATE_MCP_DATA_DIR: tmpDir },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      let signaled = false;
      const isSignalCase = idx % 3 !== 0;
      const signalName = idx % 3 === 1 ? 'SIGTERM' : 'SIGHUP';
      const fallbackTimer = isSignalCase
        ? setTimeout(() => {
            if (!signaled) {
              signaled = true;
              child.kill(signalName);
            }
          }, 10000)
        : null;
      child.stdout.on('data', d => {
        stdout += d.toString();
        if (isSignalCase && !signaled && stdout.includes('"id":2')) {
          signaled = true;
          if (fallbackTimer) clearTimeout(fallbackTimer);
          child.kill(signalName);
        }
      });
      child.stderr.on('data', d => { stderr += d.toString(); });
      child.on('error', err => {
        if (fallbackTimer) clearTimeout(fallbackTimer);
        reject(err);
      });
      child.on('close', (code, signal) => {
        if (fallbackTimer) clearTimeout(fallbackTimer);
        resolve({ idx, pid: child.pid, code, signal, stdout, stderr });
      });

      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
      if (!isSignalCase) {
        // Normal EOF close
        child.stdin.end();
      }
    });

    const results = await Promise.all(Array.from({ length: N }, (_, i) => runClient(i)));
    for (const r of results) {
      assert.equal(r.code, 0, `child ${r.idx} exited code=${r.code} signal=${r.signal}: ${r.stderr}`);
    }

    assert.ok(fs.existsSync(expectedShard), `daily shard missing: ${expectedShard}`);
    const raw = fs.readFileSync(expectedShard, 'utf8');
    assert.ok(!raw.includes('\0'), 'null byte sparse hole detected in trace log');

    const lines = raw.trim().split('\n').filter(Boolean);
    const byPid = new Map();
    for (const line of lines) {
      const obj = JSON.parse(line);
      if (!byPid.has(obj.pid)) byPid.set(obj.pid, []);
      byPid.get(obj.pid).push(obj);
    }

    assert.equal(byPid.size, N, `expected ${N} distinct PIDs in trace, got ${byPid.size}`);
    for (const [pid, events] of byPid.entries()) {
      const names = events.map(e => e.event);
      assert.equal(names[0], 'boot', `pid=${pid} first event must be boot, got ${names.join(',')}`);
      assert.ok(names.includes('initialize'), `pid=${pid} missing initialize`);
      assert.ok(names.includes('notify'), `pid=${pid} missing notify`);
      assert.equal(names[names.length - 1], 'exit', `pid=${pid} last event must be exit, got ${names.join(',')}`);
      const initIdx = names.indexOf('initialize');
      const notifyIdx = names.indexOf('notify');
      assert.ok(0 < initIdx && initIdx < notifyIdx, `pid=${pid} out-of-order events: ${names.join(',')}`);
      for (let i = 1; i < events.length; i++) {
        assert.ok(events[i].upMs >= events[i - 1].upMs, `pid=${pid} non-monotonic upMs`);
      }
    }

    // 7-day cleanup test
    const dayMs = 86400_000;
    const baseMs = Date.parse('2026-12-23T12:00:00Z');
    const oldShard = path.join(tmpDir, 'local-mcp-trace-2026-12-10.log');
    const keepShard = path.join(tmpDir, 'local-mcp-trace-2026-12-20.log');
    const unrelated = path.join(tmpDir, 'agent.log');
    fs.writeFileSync(oldShard, 'old\n');
    fs.writeFileSync(keepShard, 'keep\n');
    fs.writeFileSync(unrelated, 'keep\n');

    const deleted = cleanupOldTraces(tmpDir, { nowMs: baseMs, retentionDays: 7 });
    assert.ok(deleted >= 1);
    assert.equal(fs.existsSync(oldShard), false, 'shard > 7 days should be deleted');
    assert.equal(fs.existsSync(keepShard), true, 'shard <= 7 days must be kept');
    assert.equal(fs.existsSync(unrelated), true, 'unrelated log must never be deleted');
    assert.ok(baseMs - Date.parse('2026-12-10T00:00:00Z') > 7 * dayMs);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P4-A: non-existent denyWriteRoots lexical guard & TOCTOU contract', () => {
  const within = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

  // Reference counterexample demonstrating why dropping ENOENT denyWriteRoots fails:
  const brokenCheck = (existingDeniedRoots, candidate) => existingDeniedRoots.some(r => within(r, candidate));
  const safeLexicalCheck = (configuredDeniedRoots, candidate) =>
    configuredDeniedRoots.some(r => within(path.resolve(r), path.resolve(candidate)));

  const deniedRootThatDoesNotExistYet = '/tmp/nonexistent-denied-dir-abc123';
  const targetInsideDenied = path.join(deniedRootThatDoesNotExistYet, 'sub', 'secret.txt');

  // Counterexample: realpath-only check drops ENOENT -> returns false (bypassed!)
  assert.equal(brokenCheck([], targetInsideDenied), false);
  // Safe contract: lexical check catches it BEFORE mkdir -p even runs
  assert.equal(safeLexicalCheck([deniedRootThatDoesNotExistYet], targetInsideDenied), true);
  assert.equal(safeLexicalCheck([deniedRootThatDoesNotExistYet], '/tmp/nonexistent-denied-dir-abc123-other/ok.txt'), false);

  // TOCTOU symlink contract: after creating/resolving parent, re-checking realpath blocks escape
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-toctou-'));
  try {
    const allowed = path.join(tmpDir, 'allowed');
    const denied = path.join(tmpDir, 'denied');
    fs.mkdirSync(allowed, { recursive: true });
    fs.mkdirSync(denied, { recursive: true });
    const link = path.join(allowed, 'escape');
    fs.symlinkSync(denied, link);

    const lexicalTarget = path.join(link, 'file.txt');
    // Lexical check alone does NOT see the symlink target:
    assert.equal(safeLexicalCheck([denied], lexicalTarget), false);
    // Post-resolution realpath check DOES catch the symlink escape:
    const realParent = fs.realpathSync(path.dirname(lexicalTarget));
    const realTarget = path.join(realParent, path.basename(lexicalTarget));
    assert.equal(safeLexicalCheck([fs.realpathSync(denied)], realTarget), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
