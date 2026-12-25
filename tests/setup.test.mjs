import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');
const SETUP_SCRIPT = path.join(PROJECT_DIR, 'setup.mjs');

test('setup.mjs creates localOnly agent.json with real home dir and outputs exact commands', () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maccommander-setup-test-'));
  try {
    const res = spawnSync(process.execPath, [SETUP_SCRIPT, '--skip-test', '--json'], {
      cwd: PROJECT_DIR,
      env: { ...process.env, PRIVATE_MCP_DATA_DIR: tmpDataDir },
      encoding: 'utf8'
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.configCreated, true);
    assert.equal(payload.dataDir, tmpDataDir);

    const cfgPath = path.join(tmpDataDir, 'agent.json');
    assert.ok(fs.existsSync(cfgPath));
    const raw = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(!raw.includes('YOUR_USERNAME'));
    const cfg = JSON.parse(raw);
    assert.equal(cfg.localOnly, true);
    assert.equal(cfg.macAllowedRoots[0], os.homedir());
    assert.equal(cfg.macWriteRoots[0], os.homedir());
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);

    assert.ok(payload.commands.full.includes(process.execPath));
    assert.ok(payload.commands.full.includes('mac-local-mcp.mjs'));
    assert.ok(payload.commands.webCode.endsWith('--profile web-code'));
    assert.ok(payload.commands.webDesktop.endsWith('--profile web-desktop'));
  } finally {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('setup.mjs is idempotent and never overwrites an existing agent.json', () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maccommander-setup-idempotent-'));
  try {
    const cfgPath = path.join(tmpDataDir, 'agent.json');
    const customConfig = { localOnly: true, customKeepMarker: 'keep-me-intact' };
    fs.writeFileSync(cfgPath, JSON.stringify(customConfig, null, 2) + '\n', { mode: 0o600 });

    const res = spawnSync(process.execPath, [SETUP_SCRIPT, '--skip-test', '--json'], {
      cwd: PROJECT_DIR,
      env: { ...process.env, PRIVATE_MCP_DATA_DIR: tmpDataDir },
      encoding: 'utf8'
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.configCreated, false);

    const after = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(after.customKeepMarker, 'keep-me-intact');
  } finally {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});
