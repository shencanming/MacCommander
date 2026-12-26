import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { execute, configureAccessPolicy, dataDir, tempDir } from '../mac-agent.mjs';
import { createMacSandbox, defaultSensitiveReadRoots, canonicalPath as sandboxCanonicalPath } from '../mac-sandbox.mjs';

const REPO_DIR = path.resolve(import.meta.dirname, '..');

function parseToolText(res) {
  assert.ok(res?.content?.[0]?.text, `Expected text response, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content[0].text);
}

async function runMcpSession({ dataDir: customDataDir, env = {}, calls = [] }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_DIR, 'mac-local-mcp.mjs')], {
      cwd: REPO_DIR,
      env: { ...process.env, PRIVATE_MCP_DATA_DIR: customDataDir, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(Error(`mac-local-mcp exited ${code}: ${stderr}`));
      const lines = stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      resolve({
        init: lines.find(m => m.id === 1),
        callResults: calls.map((_, i) => lines.find(m => m.id === 10 + i)),
        stderr
      });
    });

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
    calls.forEach((c, i) => {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 10 + i,
        method: 'tools/call',
        params: { name: c.name, arguments: c.args }
      }) + '\n');
    });
    child.stdin.end();
  });
}

test('denyRead blocks sensitive dirs and symlinks across read, list, files, code, and write tools', async () => {
  const rootBase = fs.mkdtempSync(path.join(os.homedir(), '.pmcp-denyread-test-'));
  const workDir = path.join(rootBase, 'work');
  const secretDir = path.join(rootBase, 'secret');
  const secretFile = path.join(secretDir, 'id_test.ts');
  const publicFile = path.join(workDir, 'public.ts');
  const symlinkToSecret = path.join(workDir, 'link-secret.ts');
  const symlinkToSecretDir = path.join(workDir, 'link-secret-dir');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(secretFile, 'export class SecretKey { token() { return "TOP_SECRET_NEEDLE"; } }\n', 'utf8');
  fs.writeFileSync(publicFile, 'export class PublicItem { hello() { return "ok"; } }\n', 'utf8');
  fs.symlinkSync(secretFile, symlinkToSecret);
  fs.symlinkSync(secretDir, symlinkToSecretDir);

  try {
    configureAccessPolicy({
      mode: 'restricted',
      allowedRoots: [rootBase],
      writeRoots: [rootBase],
      denyReadRoots: [secretDir],
      sandboxMode: process.platform === 'darwin' ? 'sandbox-exec' : 'off',
      allowKeychainRead: true
    });

    // Direct read existing + nonexistent (no existence oracle)
    for (const p of [secretFile, path.join(secretDir, 'does-not-exist.txt'), symlinkToSecret]) {
      const r = await execute('mac_read_file', { path: p }, '/nonexistent-helper');
      assert.equal(r.isError, true, `read should fail for ${p}`);
      assert.match(r.content[0].text, /\[DENIED_POLICY\]/);
    }

    // Direct list denied dir + symlink to denied dir
    for (const p of [secretDir, symlinkToSecretDir]) {
      const r = await execute('mac_list_directory', { path: p }, '/nonexistent-helper');
      assert.equal(r.isError, true, `list should fail for ${p}`);
      assert.match(r.content[0].text, /\[DENIED_POLICY\]/);
    }

    // Recursive list parent skips denied dir and symlink to denied dir
    const listRes = parseToolText(await execute('mac_list_directory', { path: rootBase, depth: 3, includeHidden: true }, '/nonexistent-helper'));
    const names = listRes.entries.map(e => e.relativePath);
    assert.ok(names.includes('work/public.ts'));
    assert.equal(names.some(n => n.includes('secret')), false, `denied entries leaked: ${names.join(', ')}`);

    // mac_files stat & search & start_search
    const statRes = await execute('mac_files', { action: 'stat', path: secretFile }, '/nonexistent-helper');
    assert.equal(statRes.isError, true);
    assert.match(statRes.content[0].text, /\[DENIED_POLICY\]/);

    const searchRes = parseToolText(await execute('mac_files', { action: 'search', path: rootBase, query: 'TOP_SECRET_NEEDLE', includeHidden: true }, '/nonexistent-helper'));
    assert.equal(searchRes.matches.length, 0, 'sync search must not leak denied file content');
    assert.ok(searchRes.skipped.denied >= 1);

    const startRes = parseToolText(await execute('mac_files', { action: 'start_search', path: rootBase, query: 'TOP_SECRET_NEEDLE', includeHidden: true, waitMs: 2000 }, '/nonexistent-helper'));
    assert.equal(startRes.matches.length, 0, `start_search (${startRes.engine}) must not leak denied file content`);
    await execute('mac_files', { action: 'stop_search', sessionId: startRes.sessionId }, '/nonexistent-helper');

    // mac_code overview, find_symbol, find_references, and mutateSymbol via symlink
    const ovRes = await execute('mac_code', { action: 'symbols_overview', path: secretFile }, '/nonexistent-helper');
    assert.equal(ovRes.isError, true);
    assert.match(ovRes.content[0].text, /\[DENIED_POLICY\]/);

    const mutSymRes = await execute('mac_code', {
      action: 'replace_symbol',
      path: symlinkToSecret,
      name: 'SecretKey',
      code: 'export class Hacked {}',
      dryRun: true
    }, '/nonexistent-helper');
    assert.equal(mutSymRes.isError, true, 'mutateSymbol must reject symlink to denied file');
    assert.match(mutSymRes.content[0].text, /\[DENIED_POLICY\]/);

    // Case-insensitive APFS bypass check on macOS
    if (process.platform === 'darwin') {
      const upperSecret = path.join(path.dirname(secretDir), path.basename(secretDir).toUpperCase(), path.basename(secretFile));
      const upperRead = await execute('mac_read_file', { path: upperSecret }, '/nonexistent-helper');
      assert.equal(upperRead.isError, true, `APFS case variant must be denied: ${upperSecret}`);
      assert.match(upperRead.content[0].text, /\[DENIED_POLICY\]/);

      const upperRoot = path.join(path.dirname(rootBase), path.basename(rootBase).toUpperCase());
      const upperRef = parseToolText(await execute('mac_code', { action: 'find_references', path: upperRoot, name: 'TOP_SECRET_NEEDLE' }, '/nonexistent-helper'));
      assert.equal(upperRef.count, 0, 'APFS case variant find_references must skip denied dir');
    }

    const symRes = parseToolText(await execute('mac_code', { action: 'find_symbol', path: rootBase, name: 'SecretKey' }, '/nonexistent-helper'));
    assert.equal(symRes.count, 0, 'find_symbol must skip denied dirs');

    const refRes = parseToolText(await execute('mac_code', { action: 'find_references', path: rootBase, name: 'TOP_SECRET_NEEDLE' }, '/nonexistent-helper'));
    assert.equal(refRes.count, 0, `find_references (${refRes.engine}) must skip denied dirs`);

    // mac_write_file blocked inside denyReadRoots even without explicit denyWriteRoots
    const writeRes = await execute('mac_write_file', { path: path.join(secretDir, 'evil.txt'), text: 'no' }, '/nonexistent-helper');
    assert.equal(writeRes.isError, true);
    assert.match(writeRes.content[0].text, /\[DENIED_POLICY\]/);
    assert.equal(fs.existsSync(path.join(secretDir, 'evil.txt')), false);

    // Verify sandbox-exec profile blocks reading secretDir too
    if (process.platform === 'darwin') {
      const shRes = parseToolText(await execute('mac_shell', {
        command: `cat "${secretFile}"`,
        cwd: workDir,
        autoBackgroundMs: 0
      }, '/nonexistent-helper'));
      assert.notEqual(shRes.exit_code, 0);
      assert.equal(shRes.errorCategory, 'DENIED_SANDBOX');
      assert.equal(shRes.stdout.includes('TOP_SECRET_NEEDLE'), false);
    }

    // Verify defaultSensitiveReadRoots includes ~/.ssh and dataDir
    const defaults = defaultSensitiveReadRoots({ allowKeychainRead: true, dataDir });
    assert.ok(defaults.some(r => r.endsWith(path.sep + '.ssh')));
    assert.ok(defaults.includes(sandboxCanonicalPath(dataDir)));
  } finally {
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [os.homedir()], writeRoots: [os.homedir()], sandboxMode: 'off' });
    fs.rmSync(rootBase, { recursive: true, force: true });
  }
});

test('dataDir is sealed read+write in both file tools and sandbox-exec', async () => {
  const rootBase = fs.mkdtempSync(path.join(os.homedir(), '.pmcp-datadir-seal-'));
  const customDataDir = path.join(rootBase, 'MacCommanderData');
  const workDir = path.join(rootBase, 'work');
  const fakeAgentJson = path.join(customDataDir, 'agent.json');
  const fakeIpcJson = path.join(customDataDir, 'local-ipc.json');
  fs.mkdirSync(customDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(fakeAgentJson, JSON.stringify({
    localOnly: true,
    macAccessMode: 'restricted',
    macSandboxMode: process.platform === 'darwin' ? 'sandbox-exec' : 'off',
    macAllowKeychainRead: true,
    macAllowedRoots: [rootBase],
    macWriteRoots: [rootBase],
    macDenyWriteRoots: []
  }, null, 2), { mode: 0o600 });

  try {
    const res = await runMcpSession({
      dataDir: customDataDir,
      calls: [
        { name: 'mac_status', args: {} },
        { name: 'mac_read_file', args: { path: fakeAgentJson } },
        { name: 'mac_write_file', args: { path: fakeIpcJson, text: '{"hijack":true}' } },
        { name: 'mac_list_directory', args: { path: customDataDir } },
        ...(process.platform === 'darwin' ? [
          { name: 'mac_shell', args: { command: `cat "${fakeAgentJson}"`, cwd: workDir, autoBackgroundMs: 0 } },
          { name: 'mac_shell', args: { command: `echo pwn > "${fakeIpcJson}"`, cwd: workDir, autoBackgroundMs: 0 } }
        ] : [])
      ]
    });

    const status = JSON.parse(res.callResults[0].result.content[0].text);
    const realDataDir = fs.realpathSync(customDataDir);
    assert.ok(status.denyReadRoots.some(r => r === customDataDir || r === realDataDir));
    assert.ok(status.denyWriteRoots.some(r => r === customDataDir || r === realDataDir));

    // File tools denied
    for (const idx of [1, 2, 3]) {
      assert.equal(res.callResults[idx].result.isError, true);
      assert.match(res.callResults[idx].result.content[0].text, /\[DENIED_POLICY\]/);
    }
    assert.equal(fs.existsSync(fakeIpcJson), false);

    // sandbox-exec read & write denied
    if (process.platform === 'darwin') {
      const shRead = JSON.parse(res.callResults[4].result.content[0].text);
      assert.notEqual(shRead.exit_code, 0);
      assert.equal(shRead.errorCategory, 'DENIED_SANDBOX');

      const shWrite = JSON.parse(res.callResults[5].result.content[0].text);
      assert.notEqual(shWrite.exit_code, 0);
      assert.equal(shWrite.errorCategory, 'DENIED_SANDBOX');
      assert.equal(fs.existsSync(fakeIpcJson), false);
    }
  } finally {
    fs.rmSync(rootBase, { recursive: true, force: true });
  }
});

test('mac_code disambiguates duplicate method names via Parent.method fullName for TS, Swift, and Rust', async () => {
  const workDir = fs.mkdtempSync(path.join(os.homedir(), '.pmcp-code-scope-'));
  const tsFile = path.join(workDir, 'service.ts');
  const swiftFile = path.join(workDir, 'Views.swift');
  const rustFile = path.join(workDir, 'widget.rs');
  fs.writeFileSync(tsFile, [
    'class A {',
    '  run() {',
    '    return "A";',
    '  }',
    '}',
    'class B {',
    '  run() {',
    '    return "B";',
    '  }',
    '}',
    'export class Outer {',
    '  class Inner {',
    '    run(x: number): string {',
    '      return String(x);',
    '    }',
    '  }',
    '}',
    ''
  ].join('\n'), 'utf8');
  fs.writeFileSync(swiftFile, [
    'struct MyView {',
    '    init(title: String) {',
    '        _ = title',
    '    }',
    '    func render() {',
    '        print("my")',
    '    }',
    '}',
    'extension MyView {',
    '    func helper() {',
    '        print("help")',
    '    }',
    '}',
    'struct OtherView {',
    '    func render() {',
    '        print("other")',
    '    }',
    '}',
    ''
  ].join('\n'), 'utf8');
  fs.writeFileSync(rustFile, [
    'impl Widget {',
    "    pub fn draw<'a>(&'a self) {",
    '        println!("draw");',
    '    }',
    '    pub fn resize(&mut self) {',
    '        println!("resize");',
    '    }',
    '}',
    ''
  ].join('\n'), 'utf8');

  try {
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [workDir], writeRoots: [workDir], sandboxMode: 'off' });

    const tsOv = parseToolText(await execute('mac_code', { action: 'symbols_overview', path: tsFile }, '/nonexistent-helper'));
    const tsFullNames = tsOv.symbols.map(s => s.fullName);
    assert.ok(tsFullNames.includes('A.run'), `got ${tsFullNames}`);
    assert.ok(tsFullNames.includes('B.run'), `got ${tsFullNames}`);
    assert.ok(tsFullNames.includes('Outer.Inner.run'), `got ${tsFullNames}`);

    // Ambiguous bare name rejects with concrete fullName hints
    const ambig = await execute('mac_code', { action: 'replace_symbol', path: tsFile, name: 'run', code: '  run() { return "X"; }' }, '/nonexistent-helper');
    assert.equal(ambig.isError, true);
    assert.match(ambig.content[0].text, /A\.run/);
    assert.match(ambig.content[0].text, /B\.run/);

    // Qualified fullName replaces only A.run
    const rep = await execute('mac_code', { action: 'replace_symbol', path: tsFile, name: 'A.run', code: '  run() {\n    return "A2";\n  }' }, '/nonexistent-helper');
    assert.equal(rep.isError, undefined, rep.content?.[0]?.text);
    const updatedTs = fs.readFileSync(tsFile, 'utf8');
    assert.ok(updatedTs.includes('return "A2";'));
    assert.ok(updatedTs.includes('return "B";'));

    // Swift struct + extension + init
    const swOv = parseToolText(await execute('mac_code', { action: 'symbols_overview', path: swiftFile }, '/nonexistent-helper'));
    const swFullNames = swOv.symbols.map(s => s.fullName);
    assert.ok(swFullNames.includes('MyView.init'), `got ${swFullNames}`);
    assert.ok(swFullNames.includes('MyView.render'), `got ${swFullNames}`);
    assert.ok(swFullNames.includes('MyView.helper'), `got ${swFullNames}`);
    assert.ok(swFullNames.includes('OtherView.render'), `got ${swFullNames}`);

    const swRep = await execute('mac_code', { action: 'replace_symbol', path: swiftFile, name: 'OtherView.render', code: '    func render() {\n        print("other2")\n    }' }, '/nonexistent-helper');
    assert.equal(swRep.isError, undefined, swRep.content?.[0]?.text);
    const updatedSw = fs.readFileSync(swiftFile, 'utf8');
    assert.ok(updatedSw.includes('print("my")'));
    assert.ok(updatedSw.includes('print("other2")'));

    // Rust impl with lifetime parameter does not collapse brace scope
    const rsOv = parseToolText(await execute('mac_code', { action: 'symbols_overview', path: rustFile }, '/nonexistent-helper'));
    const rsDraw = rsOv.symbols.find(s => s.fullName === 'Widget.draw');
    const rsResize = rsOv.symbols.find(s => s.fullName === 'Widget.resize');
    assert.ok(rsDraw && rsDraw.endLine === 4, `Widget.draw bad range: ${JSON.stringify(rsOv.symbols)}`);
    assert.ok(rsResize && rsResize.endLine === 7, `Widget.resize bad range: ${JSON.stringify(rsOv.symbols)}`);
  } finally {
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [os.homedir()], writeRoots: [os.homedir()], sandboxMode: 'off' });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('dedicated tempDir aligns file tools and mac_shell while generic /tmp stays blocked', async () => {
  const workDir = fs.mkdtempSync(path.join(os.homedir(), '.pmcp-tmpdir-test-'));
  const allowedTmpFile = path.join(tempDir, `pmcp-ok-${Date.now()}.txt`);
  const genericTmpFile = path.join('/tmp', `pmcp-outside-deny-${Date.now()}.txt`);
  const symlinkEscape = path.join(tempDir, `pmcp-escape-${Date.now()}.txt`);

  try {
    configureAccessPolicy({
      mode: 'restricted',
      allowedRoots: [workDir],
      writeRoots: [workDir],
      sandboxMode: process.platform === 'darwin' ? 'sandbox-exec' : 'off',
      allowKeychainRead: true
    });

    const status = parseToolText(await execute('mac_status', {}, '/nonexistent-helper'));
    assert.ok(status.tempDir);
    assert.ok(Array.isArray(status.denyReadRoots));

    // Write & read in dedicated tempDir succeeds
    const wRes = await execute('mac_write_file', { path: allowedTmpFile, text: 'hello-temp' }, '/nonexistent-helper');
    assert.equal(wRes.isError, undefined, wRes.content?.[0]?.text);
    const rRes = parseToolText(await execute('mac_read_file', { path: allowedTmpFile }, '/nonexistent-helper'));
    assert.equal(rRes.text, 'hello-temp');

    // mac_shell can also read/write dedicated tempDir
    const shRes = parseToolText(await execute('mac_shell', {
      command: `echo shell-temp >> "${allowedTmpFile}" && cat "${allowedTmpFile}"`,
      cwd: workDir,
      autoBackgroundMs: 0
    }, '/nonexistent-helper'));
    assert.equal(shRes.exit_code, 0, shRes.stderr);
    assert.match(shRes.stdout, /hello-temp/);
    assert.match(shRes.stdout, /shell-temp/);

    // Generic /tmp sibling stays blocked in file tools
    const badWrite = await execute('mac_write_file', { path: genericTmpFile, text: 'nope' }, '/nonexistent-helper');
    assert.equal(badWrite.isError, true);
    assert.match(badWrite.content[0].text, /\[DENIED_POLICY\]/);
    assert.equal(fs.existsSync(genericTmpFile), false);

    // Symlink escape inside tempDir stays blocked
    fs.symlinkSync('/etc/hosts', symlinkEscape);
    const escRead = await execute('mac_read_file', { path: symlinkEscape }, '/nonexistent-helper');
    assert.equal(escRead.isError, true);
    assert.match(escRead.content[0].text, /\[DENIED_POLICY\]/);
    const escWrite = await execute('mac_write_file', { path: symlinkEscape, text: 'no' }, '/nonexistent-helper');
    assert.equal(escWrite.isError, true);
    assert.match(escWrite.content[0].text, /\[DENIED_POLICY\]/);
  } finally {
    fs.rmSync(allowedTmpFile, { force: true });
    fs.rmSync(genericTmpFile, { force: true });
    fs.rmSync(symlinkEscape, { force: true });
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [os.homedir()], writeRoots: [os.homedir()], sandboxMode: 'off' });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('mac_shell autoBackgroundMs initial response splits stdout and stderr cleanly', async () => {
  const workDir = fs.mkdtempSync(path.join(os.homedir(), '.pmcp-bg-split-'));
  let sessionId = null;
  try {
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [workDir], writeRoots: [workDir], sandboxMode: 'off' });
    const res = parseToolText(await execute('mac_shell', {
      command: 'echo out-marker; echo err-marker >&2; sleep 3',
      cwd: workDir,
      autoBackgroundMs: 500
    }, '/nonexistent-helper'));
    assert.equal(res.backgrounded, true);
    sessionId = res.sessionId;
    assert.ok(res.stdout.includes('out-marker'), `stdout missing out-marker: ${JSON.stringify(res)}`);
    assert.equal(res.stdout.includes('err-marker'), false, `stdout leaked stderr: ${JSON.stringify(res)}`);
    assert.ok(res.stderr.includes('err-marker'), `stderr missing err-marker: ${JSON.stringify(res)}`);
    assert.equal(res.stderr.includes('out-marker'), false, `stderr leaked stdout: ${JSON.stringify(res)}`);
    assert.ok(res.stdoutCursor > 0);
    assert.ok(res.stderrCursor > 0);
    assert.equal(typeof res.nextCursor, 'number');
  } finally {
    if (sessionId) {
      await execute('mac_process', { action: 'terminate', sessionId }, '/nonexistent-helper');
    }
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [os.homedir()], writeRoots: [os.homedir()], sandboxMode: 'off' });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('v1.2.0 annotations, --strict-hints, --profile core, module toggles, read_file batch/tail, and server.json', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
  const srv = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'server.json'), 'utf8'));
  assert.equal(pkg.version, '1.2.0');
  assert.equal(srv.version, '1.2.0');
  assert.equal(srv.name, pkg.mcpName);
  assert.equal(srv.packages[0].identifier, pkg.name);
  assert.equal(srv.packages[0].version, pkg.version);
  assert.equal(srv.packages[0].transport.type, 'stdio');

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-v120-data-'));
  const workDir = fs.mkdtempSync(path.join(os.homedir(), '.pmcp-v120-work-'));
  const f1 = path.join(workDir, 'a.txt');
  const f2 = path.join(workDir, 'b.txt');
  fs.writeFileSync(f1, 'l1\nl2\nl3\nl4\n', 'utf8');
  fs.writeFileSync(f2, 'hello-b\n', 'utf8');

  const callCli = (extraArgs, calls) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_DIR, 'mac-local-mcp.mjs'), ...extraArgs], {
      cwd: REPO_DIR,
      env: { ...process.env, PRIVATE_MCP_DATA_DIR: tmpData },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { err += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(Error(`exit ${code}: ${err}`));
      const lines = out.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      resolve(lines);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
    calls.forEach((c, i) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10 + i, ...c }) + '\n'));
    child.stdin.end();
  });

  try {
    // Default agent.json: 18 tools, explicit boolean annotations, destructiveHint false
    const defLines = await callCli([], [{ method: 'tools/list', params: {} }]);
    const defTools = defLines.find(m => m.id === 10).result.tools;
    assert.equal(defTools.length, 18);
    for (const t of defTools) {
      assert.equal(typeof t.annotations?.readOnlyHint, 'boolean', `${t.name} missing readOnlyHint`);
      assert.equal(typeof t.annotations?.destructiveHint, 'boolean', `${t.name} missing destructiveHint`);
      assert.equal(typeof t.annotations?.idempotentHint, 'boolean', `${t.name} missing idempotentHint`);
      assert.equal(typeof t.annotations?.openWorldHint, 'boolean', `${t.name} missing openWorldHint`);
      assert.equal(t.annotations.destructiveHint, false, `${t.name} default destructiveHint must be false`);
    }

    // --profile core excludes mac_blender and mac_llm (16 tools)
    const coreLines = await callCli(['--profile', 'core'], [{ method: 'tools/list', params: {} }]);
    const coreNames = coreLines.find(m => m.id === 10).result.tools.map(t => t.name);
    assert.equal(coreNames.length, 16);
    assert.equal(coreNames.includes('mac_blender'), false);
    assert.equal(coreNames.includes('mac_llm'), false);

    // --strict-hints marks mutating tools destructiveHint: true, read-only false
    const strictLines = await callCli(['--strict-hints'], [{ method: 'tools/list', params: {} }]);
    const strictMap = new Map(strictLines.find(m => m.id === 10).result.tools.map(t => [t.name, t.annotations]));
    assert.equal(strictMap.get('mac_shell').destructiveHint, true);
    assert.equal(strictMap.get('mac_write_file').destructiveHint, true);
    assert.equal(strictMap.get('mac_read_file').destructiveHint, false);
    assert.equal(strictMap.get('mac_status').destructiveHint, false);
    assert.equal(strictMap.get('mac_llm').destructiveHint, false);

    // agent.json toggles hide mac_blender & mac_llm and enable strictHints without CLI flags
    fs.writeFileSync(path.join(tmpData, 'agent.json'), JSON.stringify({
      localOnly: true,
      macAccessMode: 'restricted',
      macSandboxMode: 'off',
      macAllowedRoots: [workDir],
      macWriteRoots: [workDir],
      macEnableBlender: false,
      macEnableLlm: false,
      macStrictToolHints: true
    }), { mode: 0o600 });
    const cfgLines = await callCli([], [
      { method: 'tools/list', params: {} },
      { method: 'tools/call', params: { name: 'mac_blender', arguments: { action: 'status' } } },
      { method: 'tools/call', params: { name: 'mac_read_file', arguments: { path: f1, offset: -2 } } },
      { method: 'tools/call', params: { name: 'mac_read_file', arguments: { paths: [f1, f2, path.join(os.homedir(), '.ssh', 'config')] } } }
    ]);
    const cfgTools = cfgLines.find(m => m.id === 10).result.tools;
    assert.equal(cfgTools.length, 16);
    assert.equal(cfgTools.find(t => t.name === 'mac_shell').annotations.destructiveHint, true);
    assert.ok(cfgLines.find(m => m.id === 11).error, 'disabled mac_blender must error on tools/call');
    const tailOut = JSON.parse(cfgLines.find(m => m.id === 12).result.content[0].text);
    assert.equal(tailOut.text, 'l3\nl4');
    const batchOut = JSON.parse(cfgLines.find(m => m.id === 13).result.content[0].text);
    assert.equal(batchOut.count, 3);
    assert.equal(batchOut.okCount, 2);
    assert.equal(batchOut.files[0].text, 'l1\nl2\nl3\nl4\n');
    assert.equal(batchOut.files[1].text, 'hello-b\n');
    assert.equal(batchOut.files[2].ok, false);
    assert.match(batchOut.files[2].error, /\[DENIED_POLICY\]/);

    // Batch limit (>16 paths) and maxTotalBytes budget
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [workDir], writeRoots: [workDir], sandboxMode: 'off' });
    const tooMany = await execute('mac_read_file', { paths: Array(17).fill(f1) }, '/nonexistent-helper');
    assert.equal(tooMany.isError, true);
    const bigF = path.join(workDir, 'big.txt');
    fs.writeFileSync(bigF, 'x'.repeat(2048), 'utf8');
    const truncRes = parseToolText(await execute('mac_read_file', { paths: [f2, bigF], maxTotalBytes: 1024 }, '/nonexistent-helper'));
    assert.equal(truncRes.truncated, true);
    assert.equal(truncRes.files[0].ok, true);
    assert.equal(truncRes.files[1].ok, false);
    assert.equal(truncRes.files[1].truncated, true);
  } finally {
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [os.homedir()], writeRoots: [os.homedir()], sandboxMode: 'off' });
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
