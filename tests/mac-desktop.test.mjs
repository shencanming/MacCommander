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
  assert.equal(payload.agentVersion, '1.2.1');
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

    const clickTool = listResp.result.tools.find(t => t.name === 'mac_click');
    assert.ok(clickTool?.inputSchema?.properties?.restoreCursor);
    assert.ok(clickTool?.inputSchema?.properties?.yieldToUser);

    const desktopTool = listResp.result.tools.find(t => t.name === 'mac_desktop');
    assert.ok(desktopTool?.inputSchema?.properties?.action?.enum?.includes('drag'));
    assert.ok(desktopTool?.inputSchema?.properties?.action?.enum?.includes('batch'));
    assert.ok(desktopTool?.inputSchema?.properties?.fromX);
    assert.ok(desktopTool?.inputSchema?.properties?.steps);

    const browserTool = listResp.result.tools.find(t => t.name === 'mac_browser');
    assert.ok(browserTool?.inputSchema?.properties?.expectedLabel);
    assert.ok(browserTool?.inputSchema?.properties?.expectedVer);
    assert.ok(browserTool?.inputSchema?.properties?.resetLoopBreaker);
  } finally {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('composite tools expose complete action enums, sub-schemas, and destructiveHint: false', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-mcp-schema-'));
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
    const listResp = stdout.trim().split('\n').map(l => JSON.parse(l)).find(m => m.id === 2);
    const tools = listResp?.result?.tools || [];
    assert.equal(tools.length, 18);

    for (const tool of tools) {
      assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} must keep destructiveHint: false`);
    }

    const expectedCounts = {
      mac_process: 6,
      mac_files: 18,
      mac_desktop: 15,
      mac_code: 6,
      mac_browser: 21,
      mac_blender: 16,
      mac_llm: 5
    };
    for (const [name, count] of Object.entries(expectedCounts)) {
      const tool = tools.find(t => t.name === name);
      assert.ok(tool, `missing tool ${name}`);
      const actions = tool.inputSchema?.properties?.action?.enum;
      assert.ok(Array.isArray(actions), `${name} missing action.enum`);
      assert.equal(actions.length, count, `${name} action.enum count mismatch`);
      for (const action of actions) {
        assert.ok(tool.description.includes(action), `${name}.description missing action ${action}`);
      }
    }

    const browserTool = tools.find(t => t.name === 'mac_browser');
    assert.deepEqual(browserTool.inputSchema.properties.op.enum, ['list', 'new', 'switch', 'close', 'get', 'set', 'clear']);

    const desktopTool = tools.find(t => t.name === 'mac_desktop');
    assert.deepEqual(
      desktopTool.inputSchema.properties.steps.items.properties.action.enum,
      ['click', 'move', 'drag', 'scroll', 'type', 'key', 'sleep']
    );
  } finally {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('mac_desktop prefers callNative IPC and falls back to runHelper when unavailable', async () => {
  const nativeCalls = [];
  const helperCalls = [];
  let nativeOnline = true;
  const service = createMacDesktopService({
    helperPath: '/mock/helper',
    callNative: async (mode, payload) => {
      nativeCalls.push({ mode, payload });
      if (!nativeOnline) return { available: false };
      return { available: true, result: { ok: true, via: 'native', mode, payload } };
    },
    runHelper: async (_exe, args) => {
      helperCalls.push({ cmd: args[0], payload: JSON.parse(args[1] || '{}') });
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, via: 'cli', cmd: args[0] }), stderr: '' };
    }
  });

  const dragRes = await service.execute({
    action: 'drag',
    fromX: 100, fromY: 200, toX: 300, toY: 400,
    dragSteps: 16, durationMs: 220, restoreCursor: false, yieldToUser: false
  });
  assert.equal(dragRes.via, 'native');
  assert.equal(dragRes.mode, 'drag');
  assert.equal(dragRes.payload.dragSteps, 16);
  assert.equal(dragRes.payload.durationMs, 220);
  assert.equal(dragRes.payload.restoreCursor, false);
  assert.equal(dragRes.payload.yieldToUser, false);
  assert.equal(helperCalls.length, 0);

  nativeOnline = false;
  const batchRes = await service.execute({
    action: 'batch',
    steps: [{ action: 'sleep', ms: 50 }],
    stopOnError: false
  });
  assert.equal(batchRes.via, 'cli');
  assert.equal(batchRes.cmd, 'batch');
  assert.equal(helperCalls.length, 1);
  assert.equal(helperCalls[0].payload.stopOnError, false);
  assert.equal(helperCalls[0].payload.steps.length, 1);

  await assert.rejects(
    () => service.execute({ action: 'batch', steps: [] }),
    /1\.\.24/
  );
  await assert.rejects(
    () => service.execute({ action: 'batch', steps: Array.from({ length: 25 }, () => ({ action: 'sleep', ms: 10 })) }),
    /1\.\.24/
  );
});

test('mac_desktop propagates HALTED_BY_USER / USER_ACTIVE from callNative without falling back to CLI', async () => {
  const helperCalls = [];
  const service = createMacDesktopService({
    helperPath: '/mock/helper',
    callNative: async () => {
      throw Error('HALTED_BY_USER: Double-Esc killswitch active for 2000ms more.');
    },
    runHelper: async (_exe, args) => {
      helperCalls.push(args);
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
    }
  });
  await assert.rejects(
    () => service.execute({ action: 'drag', fromX: 1, fromY: 1, toX: 2, toY: 2 }),
    /HALTED_BY_USER/
  );
  assert.equal(helperCalls.length, 0);
});

test('window_manage bounds is read-only when omitted, validates args, and preserves omitted axes without AX animation drift', async () => {
  const scripts = [];
  let jxaResult = { ok: true, position: [1084, 515], size: [840, 662] };
  const service = createMacDesktopService({
    helperPath: '/mock/helper',
    runHelper: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
    runJxa: async script => {
      scripts.push(script);
      return jxaResult;
    }
  });

  // 1. Read-only bounds query when x/y/width/height are omitted
  await service.execute({ action: 'window_manage', app: 'MacCommander', op: 'bounds' });
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /const wantMove = false;/);
  assert.match(scripts[0], /const wantResize = false;/);
  assert.match(scripts[0], /const readOnlyBounds = true;/);
  // Ensure JXA actually evaluates cleanly against a mocked System Events window with AXEnhancedUserInterface
  const runMockedJxa = (script, state) => {
    const eui = {
      _val: state.eui,
      exists: () => true,
      settable: () => true,
      value: () => eui._val
    };
    Object.defineProperty(eui, 'value', {
      get: () => () => eui._val,
      set: v => { state.euiEvents.push(v); eui._val = v; }
    });
    const win = {
      exists: () => true,
      name: () => 'MockWin',
      position: () => state.pos.slice(),
      size: () => state.size.slice(),
      attributes: { byName: () => ({ value: false }) },
      actions: { byName: () => ({ perform: () => {} }) }
    };
    Object.defineProperty(win, 'position', {
      get: () => () => state.pos.slice(),
      set: v => { state.ops.push(['pos', v, eui._val]); state.pos = v.slice(); }
    });
    Object.defineProperty(win, 'size', {
      get: () => () => state.size.slice(),
      set: v => { state.ops.push(['size', v, eui._val]); state.size = v.slice(); }
    });
    const proc = {
      exists: () => true,
      windows: [win],
      attributes: { byName: name => (name === 'AXEnhancedUserInterface' ? eui : { exists: () => false }) },
      frontmost: false
    };
    const Application = () => ({ processes: { byName: () => proc } });
    const body = script.trim().replace(/(JSON\.stringify\([\s\S]*\);)\s*$/, 'return $1');
    return JSON.parse(new Function('Application', body)(Application));
  };

  // Read-only mock execution does not mutate position, size, or EUI
  const readState = { pos: [1084, 515], size: [840, 662], eui: true, euiEvents: [], ops: [] };
  const readOut = runMockedJxa(scripts[0], readState);
  assert.equal(readOut.readOnly, true);
  assert.deepEqual(readOut.position, [1084, 515]);
  assert.deepEqual(readOut.size, [840, 662]);
  assert.deepEqual(readOut.bounds, { x: 1084, y: 515, width: 840, height: 662 });
  assert.equal(readState.ops.length, 0);
  assert.equal(readState.euiEvents.length, 0);

  // 2. Full bounds disables EUI during mutation, sets size then position, and restores EUI
  await service.execute({ action: 'window_manage', app: 'MacCommander', op: 'bounds', x: 1084, y: 515, width: 840, height: 662 });
  const fullState = { pos: [100, 100], size: [800, 600], eui: true, euiEvents: [], ops: [] };
  const fullOut = runMockedJxa(scripts[1], fullState);
  assert.equal(fullOut.readOnly, false);
  assert.deepEqual(fullOut.position, [1084, 515]);
  assert.deepEqual(fullOut.size, [840, 662]);
  assert.deepEqual(fullState.euiEvents, [false, true]);
  assert.equal(fullState.eui, true);
  assert.deepEqual(fullState.ops.map(o => [o[0], o[2]]), [['size', false], ['pos', false]]);

  // 3. Partial bounds preserves omitted axes (no 0/800/600 fallback)
  await service.execute({ action: 'window_manage', app: 'MacCommander', op: 'bounds', x: 300 });
  const partialState = { pos: [1084, 515], size: [840, 662], eui: true, euiEvents: [], ops: [] };
  const partialOut = runMockedJxa(scripts[2], partialState);
  assert.deepEqual(partialOut.position, [300, 515]);
  assert.deepEqual(partialOut.size, [840, 662]);
  assert.deepEqual(partialState.euiEvents, [false, true]);
  assert.deepEqual(partialState.ops.map(o => o[0]), ['pos']);

  // 4. Invalid/missing args reject BEFORE calling JXA
  const beforeCount = scripts.length;
  await assert.rejects(() => service.execute({ action: 'window_manage', app: 'MacCommander', op: 'move' }), /requires finite numeric x and y/);
  await assert.rejects(() => service.execute({ action: 'window_manage', app: 'MacCommander', op: 'move', x: 100 }), /requires finite numeric x and y/);
  await assert.rejects(() => service.execute({ action: 'window_manage', app: 'MacCommander', op: 'resize' }), /requires positive numeric width and height/);
  await assert.rejects(() => service.execute({ action: 'window_manage', app: 'MacCommander', op: 'resize', width: 0, height: 400 }), /must be > 0/);
  await assert.rejects(() => service.execute({ action: 'window_manage', app: 'MacCommander', op: 'bounds', width: -10 }), /must be > 0/);
  await assert.rejects(() => service.execute({ action: 'window_manage', app: 'MacCommander', op: 'bounds', x: 'abc' }), /must be a finite number/);
  assert.equal(scripts.length, beforeCount);
});
