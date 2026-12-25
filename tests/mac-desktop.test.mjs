import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMacDesktopService } from '../mac-desktop.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');

function makeMockAxHelper(tmpDir, scriptBody) {
  const scriptPath = path.join(tmpDir, 'mock-ax-action.mjs');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return scriptPath;
}

test('mac_desktop typeRef(replace: true) aborts before CMD+a/DELETE when pid_click fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-desktop-test-'));
  const logFile = path.join(tmpDir, 'calls.jsonl');
  try {
    const mockBin = makeMockAxHelper(tmpDir, `
      import fs from 'node:fs';
      const payload = JSON.parse(process.argv[2] || '{}');
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(payload) + '\\n');
      if (payload.mode === 'ax') {
        console.log(JSON.stringify({ ok: false, error: 'ax setValue unsupported' }));
      } else if (payload.mode === 'pid_click') {
        console.log(JSON.stringify({ ok: false, error: 'window occluded' }));
      } else {
        console.log(JSON.stringify({ ok: true, method: payload.mode }));
      }
    `);

    const svc = createMacDesktopService({
      helperPath: '/nonexistent-helper',
      axActionBin: mockBin,
      runHelper: async (_helper, [action]) => {
        if (action === 'ui_tree') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              app: 'TestApp',
              pid: 4242,
              nodes: [
                { role: 'AXTextField', title: 'Search', depth: 1, frame: { x: 100, y: 100, width: 200, height: 30 } }
              ]
            })
          };
        }
        throw Error(`unexpected helper action: ${action}`);
      }
    });

    const snap = await svc.execute({ action: 'snapshot', app: 'TestApp' });
    assert.equal(snap.refCount, 1);
    const ref = snap.elements[0].ref;

    await assert.rejects(
      () => svc.execute({ action: 'type_ref', ref, text: 'hello', replace: true, mode: 'ax' }),
      /window occluded/
    );

    const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(calls.map(c => c.mode), ['ax', 'pid_click']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mac_desktop typeRef(replace: true) aborts before DELETE when CMD+a fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-desktop-test-'));
  const logFile = path.join(tmpDir, 'calls.jsonl');
  try {
    const mockBin = makeMockAxHelper(tmpDir, `
      import fs from 'node:fs';
      const payload = JSON.parse(process.argv[2] || '{}');
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(payload) + '\\n');
      if (payload.mode === 'ax') {
        console.log(JSON.stringify({ ok: false, error: 'ax setValue unsupported' }));
      } else if (payload.mode === 'pid_click') {
        console.log(JSON.stringify({ ok: true, method: 'pid_click' }));
      } else if (payload.mode === 'pid_key' && Array.isArray(payload.keys) && payload.keys[0] === 'CMD') {
        console.log(JSON.stringify({ ok: false, error: 'cmd+a rejected' }));
      } else {
        console.log(JSON.stringify({ ok: true, method: payload.mode }));
      }
    `);

    const svc = createMacDesktopService({
      helperPath: '/nonexistent-helper',
      axActionBin: mockBin,
      runHelper: async (_helper, [action]) => {
        if (action === 'ui_tree') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              app: 'TestApp',
              pid: 4242,
              nodes: [
                { role: 'AXTextField', title: 'Input', depth: 1, frame: { x: 100, y: 100, width: 200, height: 30 } }
              ]
            })
          };
        }
        throw Error(`unexpected helper action: ${action}`);
      }
    });

    const snap = await svc.execute({ action: 'snapshot', app: 'TestApp' });
    const ref = snap.elements[0].ref;

    await assert.rejects(
      () => svc.execute({ action: 'type_ref', ref, text: 'hello', replace: true, mode: 'ax' }),
      /cmd\+a rejected/
    );

    const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(calls.map(c => c.mode), ['ax', 'pid_click', 'pid_key']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mac_desktop snapshot infers Java Swing JTable row and cell frames from parent AXTable', async () => {
  const svc = createMacDesktopService({
    helperPath: '/nonexistent-helper',
    runHelper: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        app: 'SwingApp',
        pid: 9001,
        nodes: [
          { role: 'AXTable', title: 'Table', depth: 1, frame: { x: 50, y: 100, width: 400, height: 200 } },
          { role: 'AXRow', title: 'Row0', depth: 2, frame: { x: 0, y: 0, width: 380, height: 20 } },
          { role: 'AXStaticText', title: 'Cell0', depth: 4, frame: { x: 0, y: 0, width: 120, height: 20 } },
          { role: 'AXRow', title: 'Row1', depth: 2, frame: { x: 0, y: 0, width: 380, height: 20 } }
        ]
      })
    })
  });

  const snap = await svc.execute({ action: 'snapshot', app: 'SwingApp', interactiveOnly: false });
  const row0 = snap.elements.find(e => e.label === 'Row0');
  const cell0 = snap.elements.find(e => e.label === 'Cell0');
  const row1 = snap.elements.find(e => e.label === 'Row1');

  assert.deepEqual(row0.frame, { x: 50, y: 100, width: 380, height: 20 });
  assert.deepEqual(cell0.frame, { x: 50, y: 100, width: 120, height: 20 });
  assert.deepEqual(row1.frame, { x: 50, y: 122, width: 380, height: 20 });
});

test('mac_desktop execHelper turns ENOENT into clear Private MCP Desktop.app error', async () => {
  const svc = createMacDesktopService({
    helperPath: '/nonexistent/Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop',
    runHelper: async () => {
      const err = Error('spawn ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
  });

  await assert.rejects(
    () => svc.execute({ action: 'snapshot', app: 'TestApp' }),
    /Private MCP Desktop\.app.*README\.md/
  );
});

test('mac_desktop runAxHelper returns swiftc compile hint when ax-action is missing', async () => {
  const svc = createMacDesktopService({
    helperPath: '/nonexistent-helper',
    axActionBin: '/nonexistent-ax-action',
    runHelper: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        app: 'TestApp',
        pid: 4242,
        nodes: [
          { role: 'AXButton', title: 'OK', actions: ['AXPress'], depth: 1, frame: { x: 10, y: 20, width: 60, height: 24 } }
        ]
      })
    })
  });

  const snap = await svc.execute({ action: 'snapshot', app: 'TestApp' });
  const ref = snap.elements[0].ref;
  await assert.rejects(
    () => svc.execute({ action: 'click_ref', ref, mode: 'ax' }),
    /swiftc -O -framework Foundation -framework ApplicationServices -framework AppKit vendor\/ax-action\.swift -o vendor\/ax-action/
  );
});

test('mac-agent mac_status degrades gracefully when helper is missing', async () => {
  const { execute } = await import('../mac-agent.mjs');
  const res = await execute('mac_status', {}, '/nonexistent/private-mcp-desktop');
  assert.ok(!res.isError);
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.desktopHelperAvailable, false);
  assert.equal(payload.desktopHelperPath, '/nonexistent/private-mcp-desktop');
  assert.equal(typeof payload.axActionAvailable, 'boolean');
  assert.equal(payload.agentVersion, '1.0.0');
  assert.equal(payload.callRestrictionsEnabled, undefined);
});

test('mac-agent GUI tools return clear setup error when helper is missing', async () => {
  const { execute } = await import('../mac-agent.mjs');
  for (const [tool, args] of [['mac_screenshot', {}], ['mac_click', { x: 1, y: 1 }]]) {
    const res = await execute(tool, args, '/nonexistent/private-mcp-desktop');
    assert.equal(res.isError, true, `${tool} should fail when helper is missing`);
    assert.match(res.content[0].text, /Private MCP Desktop\.app/);
    assert.match(res.content[0].text, /README\.md/);
  }
});

test('mac-agent mac_shell does not rewrite with rtk unless PRIVATE_MCP_ENABLE_RTK=1', async () => {
  const { execute, configureAccessPolicy } = await import('../mac-agent.mjs');
  const prev = process.env.PRIVATE_MCP_ENABLE_RTK;
  delete process.env.PRIVATE_MCP_ENABLE_RTK;
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-shell-test-')));
  try {
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [tmpDir], writeRoots: [tmpDir] });
    const res = await execute('mac_shell', { command: 'echo hello_no_rtk', cwd: tmpDir }, '/nonexistent-helper');
    assert.ok(!res.isError);
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.exit_code, 0);
    assert.match(payload.stdout, /hello_no_rtk/);
    assert.equal(payload.rtk_rewritten, undefined);
  } finally {
    if (prev === undefined) delete process.env.PRIVATE_MCP_ENABLE_RTK;
    else process.env.PRIVATE_MCP_ENABLE_RTK = prev;
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [os.homedir()], writeRoots: [os.homedir()] });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mac-local-mcp tools/list omits mac_control', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-mcp-list-'));
  try {
    const entry = path.join(PROJECT_DIR, 'mac-local-mcp.mjs');
    const stdout = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry], {
        env: { ...process.env, PRIVATE_MCP_DATA_DIR: tmpDataDir },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d.toString(); });
      child.stderr.on('data', d => { err += d.toString(); });
      child.on('error', reject);
      child.on('close', code => {
        if (code !== 0) reject(Error(`mac-local-mcp exited ${code}: ${err}`));
        else resolve(out);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      child.stdin.end();
    });
    const messages = stdout.trim().split('\n').map(l => JSON.parse(l));
    const listResp = messages.find(m => m.id === 2);
    assert.ok(listResp?.result?.tools?.length > 0);
    assert.ok(!listResp.result.tools.some(t => t.name === 'mac_control'));
  } finally {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});
