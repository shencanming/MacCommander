import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execute, configureAccessPolicy } from '../mac-agent.mjs';
import { createMacBlenderService } from '../mac-blender.mjs';
import { createMacSandbox } from '../mac-sandbox.mjs';
import { createMacLlmService } from '../mac-llm.mjs';

function parseToolText(res) {
  return JSON.parse(res.content[0].text);
}

test('mac_write_file auto-creates parent dirs safely, blocks denied non-existent roots and symlink escapes', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-write-dirs-'));
  const allowedDir = path.join(baseDir, 'allowed');
  const outsideDir = path.join(baseDir, 'outside');
  const futureDenied = path.join(allowedDir, 'future-denied');
  const realDenied = path.join(allowedDir, 'real-denied');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(realDenied, { recursive: true });

  const escapeToOutside = path.join(allowedDir, 'link-outside');
  const escapeToDenied = path.join(allowedDir, 'link-denied');
  fs.symlinkSync(outsideDir, escapeToOutside);
  fs.symlinkSync(realDenied, escapeToDenied);

  try {
    configureAccessPolicy({
      mode: 'restricted',
      allowedRoots: [allowedDir],
      writeRoots: [allowedDir],
      denyWriteRoots: [futureDenied, realDenied],
      sandboxMode: 'off'
    });

    // 1. Auto-creates nested missing parent dirs (createDirs defaults to true)
    const nestedFile = path.join(allowedDir, 'nested', 'a', 'b', 'hello.txt');
    const okRes = await execute('mac_write_file', { path: nestedFile, text: 'hello world' }, '/nonexistent-helper');
    assert.ok(!okRes.isError, okRes.content?.[0]?.text);
    assert.equal(fs.readFileSync(nestedFile, 'utf8'), 'hello world');

    // 2. createDirs: false fails with [NOT_FOUND] when parent does not exist
    const missingParentFile = path.join(allowedDir, 'no-auto', 'file.txt');
    const noAutoRes = await execute('mac_write_file', { path: missingParentFile, text: 'nope', createDirs: false }, '/nonexistent-helper');
    assert.equal(noAutoRes.isError, true);
    assert.match(noAutoRes.content[0].text, /^\[NOT_FOUND\]/);
    assert.equal(fs.existsSync(path.dirname(missingParentFile)), false);

    // 3. Non-existent path inside non-existent denyWriteRoots is blocked BEFORE mkdir
    const deniedTarget = path.join(futureDenied, 'sub', 'secret.txt');
    const deniedRes = await execute('mac_write_file', { path: deniedTarget, text: 'blocked' }, '/nonexistent-helper');
    assert.equal(deniedRes.isError, true);
    assert.match(deniedRes.content[0].text, /^\[DENIED_POLICY\]/);
    assert.equal(fs.existsSync(futureDenied), false);

    // 4. Symlink escaping writeRoots is blocked
    const linkOutsideRes = await execute('mac_write_file', { path: path.join(escapeToOutside, 'newdir', 'x.txt'), text: 'escape' }, '/nonexistent-helper');
    assert.equal(linkOutsideRes.isError, true);
    assert.match(linkOutsideRes.content[0].text, /^\[DENIED_POLICY\]/);
    assert.equal(fs.existsSync(path.join(outsideDir, 'newdir')), false);

    // 5. Symlink escaping into denyWriteRoots is blocked
    const linkDeniedRes = await execute('mac_write_file', { path: path.join(escapeToDenied, 'newdir', 'y.txt'), text: 'escape' }, '/nonexistent-helper');
    assert.equal(linkDeniedRes.isError, true);
    assert.match(linkDeniedRes.content[0].text, /^\[DENIED_POLICY\]/);
    assert.equal(fs.existsSync(path.join(realDenied, 'newdir')), false);
  } finally {
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [os.homedir()], writeRoots: [os.homedir()], sandboxMode: 'off' });
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('mac_write_file prefixes expectedSha256 conflicts with [CONFLICT]', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-conflict-'));
  const target = path.join(tmpDir, 'doc.txt');
  fs.writeFileSync(target, 'original', 'utf8');
  try {
    configureAccessPolicy({
      mode: 'restricted',
      allowedRoots: [tmpDir],
      writeRoots: [tmpDir],
      sandboxMode: 'off'
    });

    const mismatch = await execute('mac_write_file', {
      path: target,
      text: 'updated',
      expectedSha256: '0'.repeat(64)
    }, '/nonexistent-helper');
    assert.equal(mismatch.isError, true);
    assert.match(mismatch.content[0].text, /^\[CONFLICT\]/);

    const missing = await execute('mac_write_file', {
      path: path.join(tmpDir, 'missing.txt'),
      text: 'created',
      expectedSha256: '0'.repeat(64)
    }, '/nonexistent-helper');
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /^\[CONFLICT\]/);

    // expectedSha256 on missing file under missing parent dirs must NOT leave empty dirs behind
    const missingNested = path.join(tmpDir, 'should-not-exist', 'nested', 'missing.txt');
    const missingNestedRes = await execute('mac_write_file', {
      path: missingNested,
      text: 'created',
      expectedSha256: '0'.repeat(64)
    }, '/nonexistent-helper');
    assert.equal(missingNestedRes.isError, true);
    assert.match(missingNestedRes.content[0].text, /^\[CONFLICT\]/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'should-not-exist')), false);

    // Unrelated ENOENT path containing "expectedSha256" must classify as [NOT_FOUND], not [CONFLICT]
    const unrelatedRes = await execute('mac_read_file', {
      path: path.join(tmpDir, 'expectedSha256-missing.txt')
    }, '/nonexistent-helper');
    assert.equal(unrelatedRes.isError, true);
    assert.match(unrelatedRes.content[0].text, /^\[NOT_FOUND\]/);

    // Dangling symlink pointing outside writeRoots must be rejected
    const danglingLink = path.join(tmpDir, 'dangling-escape');
    fs.symlinkSync('/nonexistent-outside-root-xyz/secret.txt', danglingLink);
    const danglingRes = await execute('mac_write_file', {
      path: danglingLink,
      text: 'nope'
    }, '/nonexistent-helper');
    assert.equal(danglingRes.isError, true);
    assert.match(danglingRes.content[0].text, /^\[DENIED_POLICY\]/);
  } finally {
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [os.homedir()], writeRoots: [os.homedir()], sandboxMode: 'off' });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mac_blender status returns { running: false } cleanly when offline', async () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-blender-off-'));
  try {
    const svc = createMacBlenderService({ dataDir: emptyDir });
    const res = await svc.execute({ action: 'status' });
    assert.equal(res.action, 'status');
    assert.equal(res.running, false);
    assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('mac_status omits duplicate nativeDaemon and redundant sandbox.allowedRoots when off', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-status-dedupe-'));
  try {
    configureAccessPolicy({
      mode: 'restricted',
      allowedRoots: [tmpDir],
      writeRoots: [tmpDir],
      sandboxMode: 'off'
    });
    const res = await execute('mac_status', {}, '/nonexistent-helper');
    assert.ok(!res.isError, res.content?.[0]?.text);
    const status = parseToolText(res);
    assert.equal(status.nativeDesktopDaemon, false);
    assert.equal('nativeDaemon' in status, false);
    assert.equal(status.sandbox?.mode, 'off');
    assert.equal(status.sandbox?.allowedRoots, null);
    assert.equal(status.sandbox?.writeRoots, null);
    assert.equal(status.sandbox?.denyWriteRoots, null);
  } finally {
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [os.homedir()], writeRoots: [os.homedir()], sandboxMode: 'off' });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mac-sandbox canonicalPath resolves missing paths under symlinked /tmp roots', () => {
  if (process.platform !== 'darwin') return;
  const sbx = createMacSandbox({
    mode: 'sandbox-exec',
    allowedRoots: ['/tmp/pmcp-sbx-nonexistent-root'],
    writeRoots: ['/tmp/pmcp-sbx-nonexistent-root'],
    denyWriteRoots: ['/tmp/pmcp-sbx-nonexistent-root/secret']
  });
  const realTmp = fs.realpathSync('/tmp');
  assert.equal(sbx.denyWriteRoots[0], path.join(realTmp, 'pmcp-sbx-nonexistent-root', 'secret'));
  const wrapped = sbx.wrapCommand({ command: 'true', cwd: realTmp });
  assert.ok(wrapped.args[1].includes(`(deny file-write* (subpath "${path.join(realTmp, 'pmcp-sbx-nonexistent-root', 'secret')}"))`));
});

test('mac_shell enforces sandbox-exec kernel write protections in both background and sync paths', async () => {
  if (process.platform !== 'darwin') return;
  const rootBase = fs.mkdtempSync(path.join(os.homedir(), '.pmcp-sbx-test-'));
  const allowedDir = path.join(rootBase, 'allowed');
  const outsideDir = path.join(rootBase, 'outside');
  const deniedFile = path.join(allowedDir, 'protected.txt');
  const deniedFutureDir = path.join(allowedDir, 'future-denied');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(deniedFile, 'keep-me', 'utf8');

  try {
    configureAccessPolicy({
      mode: 'restricted',
      allowedRoots: [allowedDir],
      writeRoots: [allowedDir],
      denyWriteRoots: [deniedFile, deniedFutureDir],
      sandboxMode: 'sandbox-exec',
      allowKeychainRead: true
    });

    for (const autoBackgroundMs of [5000, 0]) {
      const tag = autoBackgroundMs > 0 ? 'bg' : 'sync';

      // Allowed write succeeds
      const okFile = path.join(allowedDir, `ok-${tag}.txt`);
      const okRes = parseToolText(await execute('mac_shell', {
        command: `echo ok-${tag} > "${okFile}"`,
        cwd: allowedDir,
        autoBackgroundMs
      }, '/nonexistent-helper'));
      assert.equal(okRes.exit_code, 0, `${tag} allowed write failed: ${okRes.stderr}`);
      assert.equal(fs.readFileSync(okFile, 'utf8').trim(), `ok-${tag}`);

      // Existing denied file write fails
      const deniedRes = parseToolText(await execute('mac_shell', {
        command: `echo pwned > "${deniedFile}"`,
        cwd: allowedDir,
        autoBackgroundMs
      }, '/nonexistent-helper'));
      assert.notEqual(deniedRes.exit_code, 0, `${tag} denied file write should fail`);
      assert.equal(deniedRes.errorCategory, 'DENIED_SANDBOX');
      assert.equal(fs.readFileSync(deniedFile, 'utf8'), 'keep-me');

      // Non-existent denied subdir mkdir/write fails
      const futureRes = parseToolText(await execute('mac_shell', {
        command: `mkdir -p "${deniedFutureDir}/sub" && echo nope > "${deniedFutureDir}/sub/x.txt"`,
        cwd: allowedDir,
        autoBackgroundMs
      }, '/nonexistent-helper'));
      assert.notEqual(futureRes.exit_code, 0, `${tag} future denied write should fail`);
      assert.equal(futureRes.errorCategory, 'DENIED_SANDBOX');
      assert.equal(fs.existsSync(deniedFutureDir), false);

      // Outside writeRoots (outside /tmp) fails
      const outsideFile = path.join(outsideDir, `nope-${tag}.txt`);
      const outsideRes = parseToolText(await execute('mac_shell', {
        command: `echo nope > "${outsideFile}"`,
        cwd: allowedDir,
        autoBackgroundMs
      }, '/nonexistent-helper'));
      assert.notEqual(outsideRes.exit_code, 0, `${tag} outside write should fail`);
      assert.equal(outsideRes.errorCategory, 'DENIED_SANDBOX');
      assert.equal(fs.existsSync(outsideFile), false);
    }
  } finally {
    configureAccessPolicy({ mode: 'restricted', allowedRoots: [os.homedir()], writeRoots: [os.homedir()], sandboxMode: 'off' });
    fs.rmSync(rootBase, { recursive: true, force: true });
  }
});

test('llm-providers.example.json uses object map format accepted by mac-llm.mjs', async () => {
  const examplePath = path.resolve('llm-providers.example.json');
  const parsed = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
  assert.equal(typeof parsed.providers, 'object');
  assert.equal(Array.isArray(parsed.providers), false);
  assert.ok(parsed.defaultProvider && parsed.providers[parsed.defaultProvider]);
  assert.equal(typeof parsed.providers[parsed.defaultProvider].baseUrl, 'string');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-llm-example-'));
  try {
    fs.copyFileSync(examplePath, path.join(tmpDir, 'llm-providers.json'));
    const svc = createMacLlmService({ dataDir: tmpDir });
    await assert.rejects(
      () => svc.execute({ action: 'models', timeoutMs: 1000 }),
      err => {
        const msg = err?.message || String(err);
        assert.doesNotMatch(msg, /Invalid LLM config|Unknown LLM provider|LLM config not found/);
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
