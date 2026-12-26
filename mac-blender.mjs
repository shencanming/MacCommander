import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';

const DEFAULT_DATA_DIR = path.join(os.homedir(), 'Library/Application Support/Private MCP');
const DEFAULT_BLENDER = '/Applications/Blender.app/Contents/MacOS/Blender';
const READ_ACTIONS = new Set(['status', 'query', 'screenshot', 'job_status']);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const sha256 = value => createHash('sha256').update(value).digest('hex');

function normalizeDataDir(value) {
  return path.resolve(value || process.env.PRIVATE_MCP_DATA_DIR || DEFAULT_DATA_DIR);
}

function runtimePath(dataDir) {
  return path.join(dataDir, 'blender-bridge-runtime.json');
}

async function readRuntime(dataDir) {
  const file = runtimePath(dataDir);
  let value;
  try {
    value = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw Error('Blender bridge is not running. Call mac_blender launch first.');
    throw Error('Unable to read Blender bridge runtime: ' + error.message);
  }
  if (
    !value ||
    value.transport !== 'file' ||
    typeof value.queueDir !== 'string' ||
    !path.isAbsolute(value.queueDir) ||
    typeof value.token !== 'string' ||
    value.token.length < 20 ||
    !Number.isInteger(value.pid)
  ) {
    throw Error('Blender bridge runtime file is invalid.');
  }
  return value;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readBridgeStatusFile(runtime) {
  try {
    const p = path.join(runtime.queueDir, 'bridge-status.json');
    return JSON.parse(await fs.readFile(p, 'utf8'));
  } catch {
    return null;
  }
}

async function request(dataDir, action, params = {}, {timeoutMs = 14_000, asyncMode = false, allowBackground = false} = {}) {
  const runtime = await readRuntime(dataDir);
  if (!processAlive(runtime.pid)) {
    throw Error('Blender bridge process is no longer running. Launch Blender again.');
  }
  const requestsDir = path.join(runtime.queueDir, 'requests');
  const responsesDir = path.join(runtime.queueDir, 'responses');
  await fs.mkdir(requestsDir, {recursive: true, mode: 0o700});
  await fs.mkdir(responsesDir, {recursive: true, mode: 0o700});
  const id = randomUUID();
  const requestPath = path.join(requestsDir, id + '.json');
  const responsePath = path.join(responsesDir, id + '.json');
  const queueTtlMs = Math.max(30_000, Math.min(Number(timeoutMs) || 120_000, 300_000));
  const waitLimitMs = Math.max(1000, Math.min(Number(timeoutMs) || 14_000, 14_000));
  const payload = JSON.stringify({
    id,
    token: runtime.token,
    action,
    params,
    timeoutMs: queueTtlMs,
    createdAt: new Date().toISOString()
  });
  const temporary = requestPath + '.tmp';
  await fs.writeFile(temporary, payload, {mode: 0o600, flag: 'wx'});
  await fs.rename(temporary, requestPath);
  if (asyncMode) {
    return {
      ok: true,
      action,
      bridgeVersion: runtime.version,
      durationMs: 0,
      data: {status: 'running', async: true, jobId: id, pid: runtime.pid}
    };
  }
  const deadline = Date.now() + waitLimitMs;
  let result;
  let backgrounded = false;
  try {
    while (Date.now() < deadline) {
      if (!processAlive(runtime.pid)) {
        throw Error('Blender exited before returning a bridge response.');
      }
      try {
        result = JSON.parse(await fs.readFile(responsePath, 'utf8'));
        await fs.unlink(responsePath).catch(() => {});
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await sleep(25);
    }
    if (!result && allowBackground && processAlive(runtime.pid)) {
      backgrounded = true;
      return {
        ok: true,
        action,
        bridgeVersion: runtime.version,
        durationMs: waitLimitMs,
        data: {
          status: 'running',
          backgrounded: true,
          jobId: id,
          pid: runtime.pid,
          message: 'Blender job exceeded sync window and continues in background. Poll with action="job_status" and jobId.'
        }
      };
    }
  } finally {
    if (!backgrounded) {
      await fs.unlink(requestPath).catch(() => {});
      if (!result) {
        setTimeout(() => {
          void fs.unlink(responsePath).catch(() => {});
        }, 5000).unref();
      }
    }
  }
  if (!result) throw Error('Blender operation timed out.');
  if (!result || result.ok !== true) {
    const detail = result?.error || 'Blender operation failed.';
    const trace = typeof result?.traceback === 'string' ? '\n' + result.traceback.slice(0, 4000) : '';
    throw Error(detail + trace);
  }
  return result;
}

async function nonBlockingStatus(dataDir) {
  const runtime = await readRuntime(dataDir);
  if (!processAlive(runtime.pid)) {
    throw Error('Blender bridge process is no longer running. Launch Blender again.');
  }
  const fileStatus = await readBridgeStatusFile(runtime);
  if (fileStatus && fileStatus.busy === true) {
    return {
      action: 'status',
      bridgeVersion: fileStatus.bridgeVersion || runtime.version,
      durationMs: 0,
      nonBlocking: true,
      ...fileStatus
    };
  }
  try {
    return normalizeResult(await request(dataDir, 'status', {}, {timeoutMs: 1500}));
  } catch {
    const retryStatus = await readBridgeStatusFile(runtime);
    if (retryStatus) {
      return {
        action: 'status',
        bridgeVersion: retryStatus.bridgeVersion || runtime.version,
        durationMs: 0,
        nonBlocking: true,
        ...retryStatus
      };
    }
    throw Error('Blender bridge is busy and bridge-status.json is unavailable.');
  }
}

async function jobStatus(dataDir, jobId) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw Error('job_status requires jobId.');
  const runtime = await readRuntime(dataDir);
  const alive = processAlive(runtime.pid);
  const responsePath = path.join(runtime.queueDir, 'responses', jobId + '.json');
  try {
    const result = JSON.parse(await fs.readFile(responsePath, 'utf8'));
    await fs.unlink(responsePath).catch(() => {});
    if (result.ok !== true) {
      return {action: 'job_status', jobId, status: 'failed', error: result.error, traceback: result.traceback, durationMs: result.durationMs};
    }
    return {action: 'job_status', jobId, status: 'completed', durationMs: result.durationMs, ...result.data};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const fileStatus = await readBridgeStatusFile(runtime);
  const queued = await fs.access(path.join(runtime.queueDir, 'requests', jobId + '.json')).then(() => true).catch(() => false);
  const isCurrent = fileStatus?.busy === true && fileStatus?.currentJobId === jobId;
  return {
    action: 'job_status',
    jobId,
    status: !alive ? 'exited' : (isCurrent || queued ? 'running' : 'unknown'),
    busy: Boolean(fileStatus?.busy),
    currentJobId: fileStatus?.currentJobId ?? null,
    currentAction: fileStatus?.currentAction ?? null,
    pid: runtime.pid
  };
}

async function cancelJob(dataDir, jobId) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw Error('cancel requires jobId.');
  const runtime = await readRuntime(dataDir);
  const requestPath = path.join(runtime.queueDir, 'requests', jobId + '.json');
  try {
    await fs.unlink(requestPath);
    return {action: 'cancel', jobId, cancelled: true, state: 'removed_from_queue'};
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {action: 'cancel', jobId, cancelled: false, reason: 'already_running_or_completed'};
    }
    throw error;
  }
}

async function health(dataDir) {
  return request(dataDir, 'status', {}, {timeoutMs: 2000});
}

async function detectBlenderVersion(executable) {
  const resources = path.join(path.dirname(executable), '..', 'Resources');
  try {
    const entries = await fs.readdir(resources, {withFileTypes: true});
    const versions = entries
      .filter(entry => entry.isDirectory() && /^\d+\.\d+$/.test(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, {numeric: true}));
    if (versions.length) return versions[0];
  } catch {
    // Fall back to a short-lived CLI probe.
  }
  return new Promise(resolve => {
    const child = spawn(executable, ['--version'], {stdio: ['ignore', 'pipe', 'pipe']});
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk.toString();
    });
    child.on('close', () => {
      const match = output.match(/Blender\s+(\d+\.\d+)/i);
      resolve(match ? match[1] : null);
    });
    child.on('error', () => resolve(null));
  });
}

async function installAddon({dataDir, executable, bridgeScript}) {
  const version = await detectBlenderVersion(executable);
  if (!version) throw Error('Unable to determine the installed Blender version.');
  const source = bridgeScript || path.join(dataDir, 'private-mcp-blender-bridge.py');
  await fs.access(source);
  const addonDir = path.join(
    os.homedir(),
    'Library',
    'Application Support',
    'Blender',
    version,
    'scripts',
    'addons',
    'private_mcp_blender_bridge'
  );
  await fs.mkdir(addonDir, {recursive: true, mode: 0o700});
  const target = path.join(addonDir, '__init__.py');
  await fs.copyFile(source, target);
  await fs.chmod(target, 0o600);
  return {
    installed: true,
    blenderVersion: version,
    source,
    addon: target,
    enableHint:
      'In Blender: Edit > Preferences > Add-ons, enable "Private MCP Blender Bridge". ' +
      'Alternatively call mac_blender launch, which loads the bridge through --python.'
  };
}

async function launch({dataDir, executable, bridgeScript, file, timeoutMs = 15_000, background = true}) {
  try {
    const current = await nonBlockingStatus(dataDir);
    if (Boolean(current.background) === Boolean(background)) {
      return {alreadyRunning: true, status: current};
    }
  } catch {
    // Start a new Blender process below.
  }
  await fs.access(bridgeScript);
  if (file) {
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw Error('Blender launch file is not a regular file.');
  }
  const useBackground = background !== false;
  const args = useBackground ? ['--background'] : [];
  if (file) args.push(file);
  args.push('--python', bridgeScript);
  const child = spawn(executable, args, {
    detached: true,
    stdio: 'ignore',
    env: {...process.env, PRIVATE_MCP_DATA_DIR: dataDir}
  });
  child.unref();
  const deadline = Date.now() + Math.max(3000, Math.min(Number(timeoutMs) || 15_000, 18_000));
  let lastError = null;
  while (Date.now() < deadline) {
    await sleep(250);
    try {
      const result = await request(dataDir, 'status', {}, {timeoutMs: 2000});
      if (!useBackground) {
        const hide = spawn('/usr/bin/osascript', ['-e', 'tell application "System Events" to set visible of process "Blender" to false'], {detached: true, stdio: 'ignore'});
        hide.unref();
      }
      return {
        launched: true,
        pid: child.pid,
        background: useBackground,
        status: result.data
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw Error('Blender launched but the bridge did not become ready: ' + (lastError?.message || 'timeout'));
}

function normalizeResult(result) {
  return {
    action: result.action,
    bridgeVersion: result.bridgeVersion,
    durationMs: result.durationMs,
    ...result.data
  };
}

export function createMacBlenderService({
  dataDir = DEFAULT_DATA_DIR,
  executable = DEFAULT_BLENDER,
  bridgeScript,
  resolveExistingPath,
  resolveWritePath
} = {}) {
  const root = normalizeDataDir(dataDir);
  const blender = path.resolve(executable);
  const script = path.resolve(bridgeScript || path.join(root, 'private-mcp-blender-bridge.py'));

  const resolveRead = async value => {
    if (typeof resolveExistingPath !== 'function') return value;
    return resolveExistingPath(value);
  };
  const resolveWrite = async value => {
    if (typeof resolveWritePath !== 'function') return value;
    return resolveWritePath(value);
  };

  const status = async () => {
    try {
      return {...(await nonBlockingStatus(root)), running: true};
    } catch (error) {
      const msg = error?.message || String(error);
      if (/is busy\b/i.test(msg)) {
        return {action: 'status', running: true, busy: true, reason: msg};
      }
      return {action: 'status', running: false, reason: msg};
    }
  };
  const query = async params => normalizeResult(await request(root, 'query', params));
  const screenshot = async params => {
    if (params?.path) params = {...params, path: await resolveWrite(params.path)};
    return normalizeResult(await request(root, 'screenshot', params));
  };
  const execute = async params => {
    const {async: asyncMode = false, timeoutMs, ...rest} = params || {};
    return normalizeResult(await request(root, 'exec', rest, {timeoutMs, asyncMode: Boolean(asyncMode), allowBackground: true}));
  };
  const render = async params => {
    const {async: asyncMode = false, timeoutMs, ...rest} = params || {};
    const resolved = rest.outputPath ? {...rest, outputPath: await resolveWrite(rest.outputPath)} : rest;
    return normalizeResult(await request(root, 'render', resolved, {timeoutMs, asyncMode: Boolean(asyncMode), allowBackground: true}));
  };
  const getJobStatus = async params => jobStatus(root, params?.jobId);
  const cancel = async params => cancelJob(root, params?.jobId);
  const save = async params => {
    if (params?.path) params = {...params, path: await resolveWrite(params.path)};
    return normalizeResult(await request(root, 'save', params));
  };
  const exportScene = async params => {
    if (!params?.outputPath) throw Error('export requires outputPath.');
    return normalizeResult(await request(root, 'export', {...params, outputPath: await resolveWrite(params.outputPath)}));
  };
  const open = async params => {
    if (!params?.path) throw Error('open requires path.');
    return normalizeResult(await request(root, 'open', {...params, path: await resolveRead(params.path)}));
  };
  const transform = async params => normalizeResult(await request(root, 'transform', params));
  const setMaterial = async params => normalizeResult(await request(root, 'set_material', params));
  const cameraLookAt = async params => normalizeResult(await request(root, 'camera_look_at', params));
  const launchBlender = async params => {
    const file = params?.path ? await resolveRead(params.path) : null;
    const background = params?.background !== false;
    return launch({dataDir: root, executable: blender, bridgeScript: script, file, timeoutMs: params?.timeoutMs, background});
  };
  const install = async () => installAddon({dataDir: root, executable: blender, bridgeScript: script});
  const shutdown = async () => normalizeResult(await request(root, 'shutdown'));

  const actions = {
    status,
    query,
    screenshot,
    exec: execute,
    render,
    save,
    export: exportScene,
    open,
    transform,
    set_material: setMaterial,
    camera_look_at: cameraLookAt,
    launch: launchBlender,
    install,
    job_status: getJobStatus,
    cancel,
    shutdown
  };

  return {
    dataDir: root,
    executable: blender,
    bridgeScript: script,
    actions,
    isReadAction: action => READ_ACTIONS.has(action),
    async execute(args = {}) {
      const action = typeof args.action === 'string' ? args.action : '';
      const handler = actions[action];
      if (!handler) throw Error('Unsupported mac_blender action.');
      const {action: _ignored, ...params} = args;
      return handler(params);
    },
    sha256,
    health: () => health(root)
  };
}
