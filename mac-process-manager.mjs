import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import os from 'node:os';

class ByteRing {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.baseOffset = 0;
    this.totalBytes = 0;
    this.chunks = [];
    this.length = 0;
  }

  append(value) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
    if (!chunk.length) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
    this.totalBytes += chunk.length;
    while (this.length > this.maxBytes && this.chunks.length) {
      const excess = this.length - this.maxBytes;
      const first = this.chunks[0];
      if (first.length <= excess) {
        this.chunks.shift();
        this.length -= first.length;
        this.baseOffset += first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.length -= excess;
        this.baseOffset += excess;
      }
    }
  }

  read(cursor, maxBytes) {
    const requested = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
    const start = Math.max(requested, this.baseOffset);
    const available = this.totalBytes - start;
    if (available <= 0) {
      return {
        data: '',
        cursor: start,
        nextCursor: this.totalBytes,
        truncated: requested < this.baseOffset,
        available: 0
      };
    }
    const limit = Math.max(1, Math.min(maxBytes, 262144));
    const offset = start - this.baseOffset;
    const pieces = [];
    let consumed = 0;
    let remainingOffset = offset;
    for (const chunk of this.chunks) {
      if (remainingOffset >= chunk.length) {
        remainingOffset -= chunk.length;
        continue;
      }
      const slice = chunk.subarray(remainingOffset);
      const take = Math.min(slice.length, limit - consumed);
      pieces.push(slice.subarray(0, take));
      consumed += take;
      remainingOffset = 0;
      if (consumed >= limit) break;
    }
    const data = Buffer.concat(pieces, consumed);
    return {
      data: data.toString('utf8'),
      cursor: start,
      nextCursor: start + consumed,
      truncated: requested < this.baseOffset,
      available
    };
  }

  readTail(tailBytes) {
    const limit = Math.max(1, Math.min(Number(tailBytes) || 65536, 262144));
    const start = Math.max(this.baseOffset, this.totalBytes - limit);
    return this.read(start, limit);
  }
}

export function createMacProcessManager({
  maxSessions = 64,
  maxBufferBytes = 2 * 1024 * 1024,
  defaultWaitMs = 250,
  commandWrapper = null,
  now = () => Date.now()
} = {}) {
  const sessions = new Map();

  const notify = session => {
    for (const waiter of [...session.waiters]) waiter();
  };

  const publicSession = session => ({
    sessionId: session.id,
    pid: session.pid,
    command: session.command,
    cwd: session.cwd,
    status: session.status,
    ...(session.ownerClientId ? {ownerClientId: session.ownerClientId} : {}),
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    exitCode: session.exitCode,
    signal: session.signal,
    error: session.error
  });

  const prune = () => {
    const finished = [...sessions.values()]
      .filter(session => session.status !== 'running')
      .sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0));
    while (sessions.size >= maxSessions && finished.length) {
      sessions.delete(finished.shift().id);
    }
  };

  const start = ({command, cwd = os.homedir(), env = process.env, ownerClientId = null} = {}) => {
    if (typeof command !== 'string' || !command.trim()) throw Error('command is required.');
    if (sessions.size >= maxSessions) prune();
    if (sessions.size >= maxSessions) throw Error('Too many Mac process sessions are retained.');
    const childEnv = env === process.env ? env : {...process.env, ...env};
    const invocation =
      typeof commandWrapper === 'function'
        ? commandWrapper({command, cwd, executable: '/bin/zsh'})
        : {exe: '/bin/zsh', args: ['-lc', command], cwd};
    const child = spawn(invocation.exe, invocation.args, {
      cwd: invocation.cwd || cwd,
      env: childEnv,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const session = {
      id: randomUUID(),
      ownerClientId: typeof ownerClientId === 'string' && ownerClientId ? ownerClientId : null,
      child,
      pid: child.pid,
      command,
      cwd: invocation.cwd || cwd,
      status: 'running',
      startedAt: new Date(now()).toISOString(),
      endedAt: null,
      exitCode: null,
      signal: null,
      error: null,
      combined: new ByteRing(maxBufferBytes),
      stdout: new ByteRing(maxBufferBytes),
      stderr: new ByteRing(maxBufferBytes),
      waiters: new Set()
    };
    sessions.set(session.id, session);
    child.stdout.on('data', chunk => {
      session.stdout.append(chunk);
      session.combined.append(chunk);
      notify(session);
    });
    child.stderr.on('data', chunk => {
      session.stderr.append(chunk);
      session.combined.append(chunk);
      notify(session);
    });
    child.on('error', error => {
      session.error = error.message;
      session.status = 'error';
      session.endedAt = new Date(now()).toISOString();
      session.combined.append('Process error: ' + error.message + '\n');
      notify(session);
    });
    child.on('exit', (code, signal) => {
      session.exitCode = code;
      session.signal = signal;
    });
    child.on('close', (code, signal) => {
      session.exitCode = code ?? session.exitCode;
      session.signal = signal ?? session.signal;
      if (session.status === 'running') {
        session.status = session.signal ? 'terminated' : session.exitCode === 0 ? 'exited' : 'failed';
      }
      session.endedAt ||= new Date(now()).toISOString();
      notify(session);
    });
    return publicSession(session);
  };

  const get = sessionId => {
    const session = sessions.get(sessionId);
    if (!session) throw Error('Unknown or expired Mac process session.');
    return session;
  };

  const ringFor = (session, stream) => {
    if (stream === 'stdout') return session.stdout;
    if (stream === 'stderr') return session.stderr;
    if (stream === 'combined') return session.combined;
    throw Error('stream must be combined, stdout, or stderr.');
  };

  const waitForOutput = (session, ring, cursor, waitMs) => {
    if (ring.totalBytes > cursor || session.status !== 'running' || waitMs <= 0) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      timer.unref();
      session.waiters.add(finish);
      if (ring.totalBytes > cursor || session.status !== 'running') finish();
    });
  };

  const output = async ({
    sessionId,
    stream = 'combined',
    cursor = 0,
    maxBytes = 65536,
    waitMs = defaultWaitMs,
    tailBytes = null,
    tailLines = null
  } = {}) => {
    const session = get(sessionId);
    const ring = ringFor(session, stream);
    const tLines = Number.isInteger(tailLines) && tailLines > 0 ? Math.min(tailLines, 2000) : null;
    const tail = Number.isInteger(tailBytes) && tailBytes > 0 ? Math.min(tailBytes, 262144) : (tLines ? 262144 : null);
    if (!tail) {
      const wait = Math.max(0, Math.min(Number(waitMs) || 0, 10000));
      await waitForOutput(session, ring, cursor, wait);
    }
    const page = tail ? ring.readTail(tail) : ring.read(cursor, Math.max(1, Number(maxBytes) || 65536));
    let data = page.data;
    if (tLines && data) {
      const lines = data.split(/\r?\n/);
      const trailingEmpty = lines.length > 1 && lines[lines.length - 1] === '';
      if (trailingEmpty) lines.pop();
      data = lines.slice(-tLines).join('\n') + (trailingEmpty ? '\n' : '');
    }
    return {
      ...publicSession(session),
      stream,
      cursor: page.cursor,
      nextCursor: page.nextCursor,
      truncated: page.truncated,
      availableBytes: page.available,
      ...(tLines ? {tailLines: tLines} : {}),
      data
    };
  };

  const wait = async ({
    sessionId,
    stream = 'combined',
    cursor = 0,
    maxBytes = 65536,
    timeoutMs = 12000,
    tailLines = null
  } = {}) => {
    const session = get(sessionId);
    const requested = Number(timeoutMs);
    const timeout = Math.max(0, Math.min(Number.isFinite(requested) && requested >= 0 ? requested : 12000, 15000));
    const started = now();
    const exited = await waitForExit(session, timeout);
    const waitedMs = Math.max(0, now() - started);
    const result = await output({
      sessionId,
      stream,
      cursor,
      maxBytes,
      tailLines,
      waitMs: 0
    });
    return {
      ...result,
      waitedMs,
      clampedTimeoutMs: timeout,
      timedOut: !exited && session.status === 'running'
    };
  };

  const input = ({sessionId, input: value, newline = true} = {}) => {
    const session = get(sessionId);
    if (session.status !== 'running') throw Error('Mac process session is not running.');
    if (typeof value !== 'string') throw Error('input must be a string.');
    const payload = value + (newline ? '\n' : '');
    session.child.stdin.write(payload);
    return {
      ...publicSession(session),
      bytesWritten: Buffer.byteLength(payload)
    };
  };

  const waitForExit = (session, timeoutMs) => {
    if (session.status !== 'running') return Promise.resolve(true);
    return new Promise(resolve => {
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.waiters.delete(check);
        resolve(result);
      };
      const check = () => {
        if (session.status !== 'running') finish(true);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      session.waiters.add(check);
      check();
    });
  };

  const signalGroup = (session, signal) => {
    try {
      process.kill(-session.pid, signal);
      return true;
    } catch {
      try {
        return session.child.kill(signal);
      } catch {
        return false;
      }
    }
  };

  const terminate = async ({
    sessionId,
    signal = 'SIGTERM',
    forceAfterMs = 2000,
    clientId = null,
    forceOwner = false
  } = {}) => {
    const session = get(sessionId);
    if (!forceOwner && clientId && session.ownerClientId && session.ownerClientId !== clientId) {
      throw Error(`[DENIED_POLICY] Process session ${sessionId} belongs to another client (${session.ownerClientId}). Pass forceOwner=true to override.`);
    }
    if (session.status !== 'running') return publicSession(session);
    signalGroup(session, signal);
    if (!(await waitForExit(session, Math.max(100, Math.min(forceAfterMs, 10000))))) {
      signalGroup(session, 'SIGKILL');
      await waitForExit(session, 1000);
    }
    return publicSession(session);
  };

  const remove = sessionId => {
    const session = sessions.get(sessionId);
    if (!session || session.status === 'running') return false;
    return sessions.delete(sessionId);
  };

  const list = ({clientId = null, all = false} = {}) =>
    [...sessions.values()]
      .filter(s => all === true || !clientId || !s.ownerClientId || s.ownerClientId === clientId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .map(publicSession);

  const closeAll = () => {
    for (const session of sessions.values()) {
      if (session.status === 'running') signalGroup(session, 'SIGKILL');
      notify(session);
    }
  };

  const snapshot = ({sessionId, maxBytes = 262144} = {}) => {
    const session = get(sessionId);
    const limit = Math.max(1, Number(maxBytes) || 262144);
    const outPage = session.stdout.read(0, limit);
    const errPage = session.stderr.read(0, limit);
    return {
      ...publicSession(session),
      stdout: outPage.data,
      stderr: errPage.data,
      stdoutCursor: outPage.nextCursor,
      stderrCursor: errPage.nextCursor,
      nextCursor: session.combined.totalBytes,
      stdoutTruncated: outPage.truncated,
      stderrTruncated: errPage.truncated
    };
  };

  return {start, output, wait, snapshot, input, terminate, remove, list, closeAll};
}
