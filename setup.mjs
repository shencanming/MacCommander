#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
const skipTest = args.has('--skip-test');
const jsonOutput = args.has('--json');

function fail(message) {
  if (jsonOutput) {
    console.log(JSON.stringify({ ok: false, error: message }));
  } else {
    console.error(`[MacCommander setup] Error: ${message}`);
  }
  process.exit(1);
}

function quoteIfNeeded(value) {
  return /\s/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value;
}

if (process.platform !== 'darwin') {
  fail(`MacCommander only supports macOS (detected platform: ${process.platform}).`);
}

const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
if (!Number.isInteger(nodeMajor) || nodeMajor < 22) {
  fail(`Node.js >= 22.0.0 is required (detected v${process.versions.node}).`);
}

const repoDir = __dirname;
const entryPath = path.join(repoDir, 'mac-local-mcp.mjs');
const exampleConfigPath = path.join(repoDir, 'agent.example.json');
const homeDir = os.homedir();
const dataDir = process.env.PRIVATE_MCP_DATA_DIR || path.join(homeDir, 'Library/Application Support/Private MCP');
const configPath = path.join(dataDir, 'agent.json');

if (!fs.existsSync(entryPath)) {
  fail(`Entrypoint not found: ${entryPath}`);
}
if (!fs.existsSync(exampleConfigPath)) {
  fail(`Example config not found: ${exampleConfigPath}`);
}

fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

let configCreated = false;
if (!fs.existsSync(configPath)) {
  const rawExample = fs.readFileSync(exampleConfigPath, 'utf8');
  const parsed = JSON.parse(rawExample);
  const replaceHome = value => (
    typeof value === 'string'
      ? value.replaceAll('/Users/YOUR_USERNAME', homeDir)
      : value
  );
  const config = {
    ...parsed,
    localOnly: true,
    macAllowedRoots: Array.isArray(parsed.macAllowedRoots) ? parsed.macAllowedRoots.map(replaceHome) : [homeDir],
    macWriteRoots: Array.isArray(parsed.macWriteRoots) ? parsed.macWriteRoots.map(replaceHome) : [homeDir],
    macDenyWriteRoots: Array.isArray(parsed.macDenyWriteRoots) ? parsed.macDenyWriteRoots.map(replaceHome) : []
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  fs.chmodSync(configPath, 0o600);
  configCreated = true;
}

try {
  fs.chmodSync(entryPath, 0o755);
} catch {
  // Best-effort only
}

if (!skipTest) {
  const testsDir = path.join(repoDir, 'tests');
  const testFiles = fs.existsSync(testsDir)
    ? fs.readdirSync(testsDir).filter(name => name.endsWith('.test.mjs')).sort().map(name => path.join(testsDir, name))
    : [];
  if (testFiles.length > 0) {
    const testResult = spawnSync(process.execPath, ['--test', ...testFiles], {
      cwd: repoDir,
      stdio: jsonOutput ? 'pipe' : 'inherit'
    });
    if (testResult.status !== 0) {
      fail('Self-test suite failed. Please inspect the output above.');
    }
  }
}

const nodeBin = process.execPath;
const nodeCmd = quoteIfNeeded(nodeBin);
const entryCmd = quoteIfNeeded(entryPath);
const commands = {
  full: `${nodeCmd} ${entryCmd}`,
  webCode: `${nodeCmd} ${entryCmd} --profile web-code`,
  webDesktop: `${nodeCmd} ${entryCmd} --profile web-desktop`
};

const mcpServers = {
  maccommander: {
    command: nodeBin,
    args: [entryPath]
  }
};

if (jsonOutput) {
  console.log(JSON.stringify({
    ok: true,
    nodePath: nodeBin,
    entryPath,
    dataDir,
    configPath,
    configCreated,
    commands,
    mcpServers
  }, null, 2));
} else {
  console.log('');
  console.log('MacCommander setup complete.');
  console.log(`- Config: ${configPath} (${configCreated ? 'created' : 'kept existing'})`);
  console.log(`- Data dir: ${dataDir}`);
  console.log('');
  console.log('Paste into Gemini / ChatGPT / Claude -> Local MCP:');
  console.log('- Setup method : Local MCP');
  console.log('- Server Name  : MacCommander');
  console.log('- Description  : Local macOS MCP server');
  console.log('');
  console.log('Command (pick one line and paste directly):');
  console.log(`  Full (18 tools)      : ${commands.full}`);
  console.log(`  Web Coding           : ${commands.webCode}`);
  console.log(`  Web Desktop & Browser: ${commands.webDesktop}`);
  console.log('');
  console.log('Or JSON config:');
  console.log(JSON.stringify({ mcpServers }, null, 2));
  console.log('');
}
