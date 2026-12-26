import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import {randomBytes, timingSafeEqual} from 'node:crypto';

const SOCK_NAME = 'local-ipc.sock';
const META_NAME = 'local-ipc.json';
const NATIVE_DESKTOP_META_NAME = 'native-desktop.json';

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && timingSafeEqual(ba, bb);
}

export async function startLocalIpcServer({dataDir, execute}) {
  const sockPath = path.join(dataDir, SOCK_NAME);
  const metaPath = path.join(dataDir, META_NAME);
  const token = randomBytes(32).toString('hex');

  await fs.mkdir(dataDir, {recursive: true, mode: 0o700});
  await fs.unlink(sockPath).catch(() => {});

  const server = net.createServer(socket => {
    const rl = readline.createInterface({input: socket, crlfDelay: Infinity});
    rl.on('error', () => {});
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let req;
      try {
        req = JSON.parse(trimmed);
      } catch (err) {
        socket.write(JSON.stringify({id: null, ok: false, error: 'Invalid JSON: ' + err.message}) + '\n');
        return;
      }
      const id = req?.id ?? null;
      if (!safeEqual(req?.token, token)) {
        socket.write(JSON.stringify({id, ok: false, error: 'Unauthorized local IPC request.'}) + '\n');
        return;
      }
      if (req.ping === true) {
        socket.write(JSON.stringify({id, ok: true, result: {pong: true, pid: process.pid}}) + '\n');
        return;
      }
      Promise.resolve()
        .then(() => execute(req.tool, req.args || {}, req.context || {}))
        .then(result => {
          if (!socket.destroyed) socket.write(JSON.stringify({id, ok: true, result}) + '\n');
        })
        .catch(err => {
          if (!socket.destroyed) {
            socket.write(JSON.stringify({id, ok: false, error: err?.message || String(err)}) + '\n');
          }
        });
    });
    socket.on('error', () => {});
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  await fs.chmod(sockPath, 0o600).catch(() => {});

  const metaTmp = metaPath + '.tmp.' + process.pid;
  const metaBody = JSON.stringify({
    version: 1,
    pid: process.pid,
    sockPath,
    token,
    startedAt: new Date().toISOString()
  });
  await fs.writeFile(metaTmp, metaBody, {encoding: 'utf8', mode: 0o600});
  await fs.rename(metaTmp, metaPath);

  const close = () => {
    try {
      const cur = JSON.parse(fsSync.readFileSync(metaPath, 'utf8'));
      if (cur?.pid === process.pid) {
        try { server.close(); } catch {}
        try { fsSync.unlinkSync(sockPath); } catch {}
        try { fsSync.unlinkSync(metaPath); } catch {}
      }
    } catch {}
  };

  return {sockPath, metaPath, close};
}

export async function callLocalIpc({dataDir, tool, args = {}, context = {}, timeoutMs = 22000, connectTimeoutMs = 2000}) {
  const metaPath = path.join(dataDir, META_NAME);
  let meta;
  try {
    meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
  } catch {
    return {available: false};
  }
  if (!meta?.sockPath || !meta?.token) return {available: false};

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(meta.sockPath);
    let settled = false;
    let connected = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      fn(val);
    };
    const connectTimer = setTimeout(() => {
      if (!connected) finish(resolve, {available: false, reason: 'connect_timeout'});
    }, connectTimeoutMs);
    const timer = setTimeout(() => {
      finish(reject, Error(`Local IPC call timed out for ${tool}`));
    }, timeoutMs);

    const rl = readline.createInterface({input: socket, crlfDelay: Infinity});
    rl.on('error', () => {});
    socket.on('connect', () => {
      connected = true;
      clearTimeout(connectTimer);
      const req = {id: '1', token: meta.token, tool, args, context};
      socket.write(JSON.stringify(req) + '\n');
    });
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const res = JSON.parse(trimmed);
        if (res.ok) finish(resolve, {available: true, result: res.result});
        else finish(reject, Error(res.error || 'Local IPC execution failed.'));
      } catch (err) {
        finish(reject, Error('Invalid response from local IPC: ' + err.message));
      }
    });
    socket.on('error', err => {
      if (!connected) finish(resolve, {available: false, reason: err.code || err.message});
      else finish(reject, err);
    });
    socket.on('close', () => {
      if (!settled) {
        if (!connected) finish(resolve, {available: false});
        else finish(reject, Error('Local IPC connection closed before response.'));
      }
    });
  });
}

export async function callNativeDesktopIpc({dataDir, mode, args = {}, timeoutMs = 15000, connectTimeoutMs = 800}) {
  const metaPath = path.join(dataDir, NATIVE_DESKTOP_META_NAME);
  let meta;
  try {
    meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
  } catch {
    return {available: false};
  }
  if (!meta?.sockPath || !meta?.token) return {available: false};

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(meta.sockPath);
    let settled = false;
    let connected = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      fn(val);
    };
    const connectTimer = setTimeout(() => {
      if (!connected) finish(resolve, {available: false, reason: 'connect_timeout'});
    }, connectTimeoutMs);
    const timer = setTimeout(() => {
      finish(reject, Error(`Native desktop IPC call timed out for ${mode}`));
    }, timeoutMs);

    const rl = readline.createInterface({input: socket, crlfDelay: Infinity});
    rl.on('error', () => {});
    socket.on('connect', () => {
      connected = true;
      clearTimeout(connectTimer);
      const req = {id: '1', token: meta.token, mode, args};
      socket.write(JSON.stringify(req) + '\n');
    });
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const res = JSON.parse(trimmed);
        if (res.ok) finish(resolve, {available: true, result: res.result});
        else finish(reject, Error(res.error || 'Native desktop IPC execution failed.'));
      } catch (err) {
        finish(reject, Error('Invalid response from native desktop IPC: ' + err.message));
      }
    });
    socket.on('error', err => {
      if (!connected) finish(resolve, {available: false, reason: err.code || err.message});
      else finish(reject, err);
    });
    socket.on('close', () => {
      if (!settled) {
        if (!connected) finish(resolve, {available: false});
        else finish(reject, Error('Native desktop IPC connection closed before response.'));
      }
    });
  });
}
