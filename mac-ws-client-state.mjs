import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const initialState = () => ({
  version: 1,
  sequence: 0,
  seen: {},
  pending: {}
});

const textResult = text => ({
  isError: true,
  content: [{type: 'text', text}]
});

export function createAgentDeliveryState({
  path: statePath,
  now = () => Date.now(),
  maxSeen = 512
} = {}) {
  if (typeof statePath !== 'string' || !statePath) {
    throw Error('Agent delivery state requires a path.');
  }

  let state = initialState();
  let loadPromise;
  let writeQueue = Promise.resolve();

  const serial = operation => {
    const next = writeQueue.then(operation, operation);
    writeQueue = next.catch(() => {});
    return next;
  };

  const validate = parsed => {
    if (
      parsed?.version !== 1 ||
      !Number.isInteger(parsed.sequence) ||
      parsed.sequence < 0 ||
      !parsed.seen ||
      typeof parsed.seen !== 'object' ||
      Array.isArray(parsed.seen) ||
      !parsed.pending ||
      typeof parsed.pending !== 'object' ||
      Array.isArray(parsed.pending)
    ) {
      throw Error('Invalid agent delivery state.');
    }
    for (const [taskId, entry] of Object.entries(parsed.seen)) {
      if (
        !taskId ||
        !entry ||
        !['executing', 'completed'].includes(entry.status) ||
        !Number.isInteger(entry.sequence)
      ) {
        throw Error('Invalid agent delivery seen entry.');
      }
    }
    for (const [taskId, entry] of Object.entries(parsed.pending)) {
      if (
        !taskId ||
        !entry ||
        !entry.result ||
        !Array.isArray(entry.result.content)
      ) {
        throw Error('Invalid agent delivery pending entry.');
      }
    }
    return parsed;
  };

  const ensureLoaded = async () => {
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          state = validate(JSON.parse(await fs.readFile(statePath, 'utf8')));
        } catch (error) {
          if (error.code === 'ENOENT') {
            state = initialState();
          } else {
            throw error;
          }
        }
      })();
    }
    return loadPromise;
  };

  const persistUnsafe = async () => {
    const dir = path.dirname(statePath);
    await fs.mkdir(dir, {recursive: true, mode: 0o700});
    const temp = path.join(dir, '.ws-client-state-' + randomUUID() + '.tmp');
    try {
      await fs.writeFile(temp, JSON.stringify(state), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx'
      });
      await fs.rename(temp, statePath);
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
  };

  const pruneSeenUnsafe = () => {
    const completed = Object.entries(state.seen)
      .filter(([taskId, entry]) => entry.status === 'completed' && !state.pending[taskId])
      .sort((a, b) => a[1].sequence - b[1].sequence);
    const excess = Object.keys(state.seen).length - maxSeen;
    for (let index = 0; index < excess && index < completed.length; index++) {
      delete state.seen[completed[index][0]];
    }
  };

  const recoverInterrupted = async () => {
    await ensureLoaded();
    return serial(async () => {
      let changed = false;
      for (const [taskId, entry] of Object.entries(state.seen)) {
        if (entry.status !== 'executing' || state.pending[taskId]) continue;
        state.pending[taskId] = {
          result: textResult(
            'Mac Agent restarted after this task started. The operation may have occurred, but its result is unknown. Do not retry a write or command without checking the target state.'
          ),
          metrics: null,
          createdAt: new Date(now()).toISOString()
        };
        entry.status = 'completed';
        entry.updatedAt = new Date(now()).toISOString();
        changed = true;
      }
      if (changed) await persistUnsafe();
      return Object.keys(state.pending);
    });
  };

  const begin = async taskId => {
    await ensureLoaded();
    return serial(async () => {
      if (state.pending[taskId]) {
        return {execute: false, pending: state.pending[taskId]};
      }
      const seen = state.seen[taskId];
      if (seen) {
        return {execute: false, pending: null, seen};
      }
      state.sequence += 1;
      state.seen[taskId] = {
        status: 'executing',
        sequence: state.sequence,
        startedAt: new Date(now()).toISOString(),
        updatedAt: new Date(now()).toISOString()
      };
      pruneSeenUnsafe();
      await persistUnsafe();
      return {execute: true, pending: null};
    });
  };

  const complete = async (taskId, result, metrics = null) => {
    await ensureLoaded();
    return serial(async () => {
      if (state.pending[taskId]) return state.pending[taskId];
      if (!state.seen[taskId]) {
        throw Error('Cannot complete a task that was not durably started.');
      }
      state.pending[taskId] = {
        result,
        metrics,
        createdAt: new Date(now()).toISOString()
      };
      state.seen[taskId].status = 'completed';
      state.seen[taskId].updatedAt = new Date(now()).toISOString();
      await persistUnsafe();
      return state.pending[taskId];
    });
  };

  const pendingEntries = async () => {
    await ensureLoaded();
    return Object.entries(state.pending);
  };

  const pending = async taskId => {
    await ensureLoaded();
    return state.pending[taskId] ?? null;
  };

  const ack = async taskId => {
    await ensureLoaded();
    return serial(async () => {
      if (!state.pending[taskId]) return false;
      delete state.pending[taskId];
      pruneSeenUnsafe();
      await persistUnsafe();
      return true;
    });
  };

  const snapshot = async () => {
    await ensureLoaded();
    return JSON.parse(JSON.stringify(state));
  };

  return {
    recoverInterrupted,
    begin,
    complete,
    pendingEntries,
    pending,
    ack,
    snapshot
  };
}
