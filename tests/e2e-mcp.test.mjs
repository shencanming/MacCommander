import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMacBlenderService } from '../mac-blender.mjs';

const REPO_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function createTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.stat(filePath);
      return true;
    } catch {
      await new Promise(r => setTimeout(r, 80));
    }
  }
  return false;
}

async function runMcpSession({ entryPath, dataDir, cwd = REPO_DIR, env = {}, calls = [] }) {
  const child = spawn(process.execPath, [entryPath], {
    cwd,
    env: { ...process.env, PRIVATE_MCP_DATA_DIR: dataDir, ...env },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const pending = new Map();
  let buf = '';
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  child.stdout.on('data', chunk => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const sendReq = (id, method, params = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 20000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    const init = await sendReq(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'e2e-test', version: '1.0' }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await sendReq(2, 'tools/list', {});
    const callResults = [];
    let nextId = 10;
    for (const c of calls) {
      callResults.push(await sendReq(nextId++, 'tools/call', { name: c.name, arguments: c.args }));
    }
    return { init, list, callResults, stderr };
  } finally {
    child.stdin.end();
    await new Promise(r => setTimeout(r, 150));
    if (!child.killed) child.kill('SIGTERM');
  }
}

test('E2E symlink invocation works for initialize, tools/list, core tools, files, shell, and code', async () => {
  const tmpDir = await createTempDir('maccommander-e2e-sym-');
  const dataDir = path.join(tmpDir, 'data');
  const workDir = await fs.mkdtemp(path.join(os.homedir(), '.maccommander-test-'));
  const symlinkEntry = path.join(tmpDir, 'maccommander-bin.mjs');
  const testFile = path.join(workDir, 'hello.txt');
  const pyFile = path.join(workDir, 'sample.py');

  try {
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(dataDir, 'agent.json'), JSON.stringify({
      localOnly: true,
      transport: 'local',
      publicUrl: null,
      macAgentKey: '',
      macAccessMode: 'restricted',
      macSandboxMode: 'off',
      macAllowedRoots: [os.homedir()],
      macWriteRoots: [os.homedir()],
      macDenyWriteRoots: [
        path.join(os.homedir(), '.ssh'),
        path.join(os.homedir(), '.zshrc'),
        path.join(os.homedir(), 'Library', 'LaunchAgents')
      ]
    }, null, 2), { mode: 0o600 });
    await fs.symlink(path.join(REPO_DIR, 'mac-local-mcp.mjs'), symlinkEntry);
    await fs.writeFile(pyFile, 'def greet(name):\n    return f"hi {name}"\n', 'utf8');

    const res = await runMcpSession({
      entryPath: symlinkEntry,
      dataDir,
      env: {
        PRIVATE_MCP_DESKTOP_HELPER: '/custom/nonexistent/maccommander-helper',
        PRIVATE_MCP_AX_ACTION_BIN: '/custom/nonexistent/ax-action'
      },
      calls: [
        { name: 'mac_status', args: {} },
        { name: 'mac_write_file', args: { path: testFile, text: 'line1\nline2\n' } },
        { name: 'mac_read_file', args: { path: testFile } },
        { name: 'mac_files', args: { action: 'search', path: workDir, query: 'line2' } },
        { name: 'mac_files', args: { action: 'edit', path: testFile, edits: [{ find: 'line2', replace: 'line2-edited' }] } },
        { name: 'mac_shell', args: { command: 'echo e2e-ok', cwd: workDir } },
        { name: 'mac_code', args: { action: 'symbols_overview', path: pyFile } }
      ]
    });

    assert.equal(res.init.result?.serverInfo?.name, 'maccommander');
    assert.equal(res.init.result?.serverInfo?.version, '1.2.0');
    assert.equal(res.list.result?.tools?.length, 18);
    assert.equal(res.list.result?.tools?.every(t => t.annotations?.destructiveHint === false), true);
    for (const [idx, callRes] of res.callResults.entries()) {
      assert.equal(callRes.result?.isError, undefined, `Call ${idx} failed: ${callRes.result?.content?.[0]?.text}`);
    }
    const statusObj = JSON.parse(res.callResults[0].result.content[0].text);
    assert.equal(statusObj.desktopHelperPath, '/custom/nonexistent/maccommander-helper');
    assert.equal(statusObj.desktopHelperAvailable, false);
    assert.equal(statusObj.axActionAvailable, false);
    const readText = JSON.parse(res.callResults[2].result.content[0].text).text;
    assert.equal(readText, 'line1\nline2\n');
    const shellOut = JSON.parse(res.callResults[5].result.content[0].text).stdout;
    assert.match(shellOut, /e2e-ok/);
    const codeText = res.callResults[6].result.content[0].text;
    assert.match(codeText, /greet/);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('E2E zero-setup fallback works without agent.json and enforces default denyWriteRoots', async () => {
  const emptyDataDir = await createTempDir('maccommander-e2e-zero-');
  try {
    const res = await runMcpSession({
      entryPath: path.join(REPO_DIR, 'mac-local-mcp.mjs'),
      dataDir: emptyDataDir,
      calls: [
        { name: 'mac_status', args: {} },
        { name: 'mac_shell', args: { command: 'echo zero-setup-ok', cwd: os.homedir() } },
        { name: 'mac_write_file', args: { path: path.join(os.homedir(), '.ssh', 'maccommander-should-deny.tmp'), text: 'no' } }
      ]
    });

    assert.equal(res.callResults[0].result?.isError, undefined);
    const statusJson = JSON.parse(res.callResults[0].result.content[0].text);
    assert.equal(statusJson.denyWriteRoots.includes(path.join(os.homedir(), '.ssh')), true);
    assert.equal(res.callResults[1].result?.isError, undefined);
    assert.match(JSON.parse(res.callResults[1].result.content[0].text).stdout, /zero-setup-ok/);
    assert.equal(res.callResults[2].result?.isError, true);
    assert.match(res.callResults[2].result.content[0].text, /DENIED_POLICY/);
  } finally {
    await fs.rm(emptyDataDir, { recursive: true, force: true });
  }
});

test('E2E mac-agent.mjs starts from relative path and serves local-ipc.sock', async () => {
  const dataDir = await createTempDir('maccommander-e2e-ipc-');
  let daemon = null;
  try {
    await fs.writeFile(path.join(dataDir, 'agent.json'), JSON.stringify({
      localOnly: true,
      transport: 'local',
      publicUrl: null,
      macAgentKey: '',
      macAccessMode: 'restricted',
      macSandboxMode: 'off',
      macAllowedRoots: [os.homedir()],
      macWriteRoots: [os.homedir()],
      macDenyWriteRoots: [path.join(os.homedir(), '.ssh')]
    }, null, 2), { mode: 0o600 });

    daemon = spawn(process.execPath, ['mac-agent.mjs'], {
      cwd: REPO_DIR,
      env: { ...process.env, PRIVATE_MCP_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const sockPath = path.join(dataDir, 'local-ipc.sock');
    const ready = await waitForFile(sockPath, 5000);
    assert.equal(ready, true, 'local-ipc.sock was not created by relative-path mac-agent.mjs');

    const res = await runMcpSession({
      entryPath: path.join(REPO_DIR, 'mac-local-mcp.mjs'),
      dataDir,
      calls: [
        { name: 'mac_status', args: {} },
        { name: 'mac_shell', args: { command: 'echo ipc-ok', cwd: os.homedir() } }
      ]
    });

    assert.equal(res.callResults[0].result?.isError, undefined);
    const statusJson = JSON.parse(res.callResults[0].result.content[0].text);
    assert.equal(statusJson.pid, daemon.pid);
    assert.equal(res.callResults[1].result?.isError, undefined);
    assert.match(JSON.parse(res.callResults[1].result.content[0].text).stdout, /ipc-ok/);
  } finally {
    if (daemon && !daemon.killed) daemon.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 150));
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('createMacBlenderService preserves bundled bridgeScript when separate from dataDir', async () => {
  const emptyDataDir = await createTempDir('maccommander-e2e-blender-');
  const bundledScript = path.join(REPO_DIR, 'private-mcp-blender-bridge.py');
  try {
    const svc = createMacBlenderService({
      dataDir: emptyDataDir,
      bridgeScript: bundledScript
    });
    assert.equal(svc.bridgeScript, path.resolve(bundledScript));
    assert.equal(await fs.stat(svc.bridgeScript).then(s => s.isFile()), true);
  } finally {
    await fs.rm(emptyDataDir, { recursive: true, force: true });
  }
});
