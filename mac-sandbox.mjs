import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const quoteProfile = value => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const canonicalPath = value => {
  const resolved = path.resolve(value);
  let ancestor = resolved;
  while (true) {
    try {
      const realAncestor = fs.realpathSync(ancestor);
      return path.join(realAncestor, path.relative(ancestor, resolved));
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'EACCES' && error?.code !== 'EPERM') return resolved;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return resolved;
      ancestor = parent;
    }
  }
};
const within = (root, target) =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function normalizeMode(value) {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : 'off';
  if (!['off', 'sandbox-exec', 'docker'].includes(mode)) {
    throw Error('macSandboxMode must be off, sandbox-exec, or docker.');
  }
  return mode;
}

function normalizeRoots(value, label) {
  if (!Array.isArray(value)) throw Error(`${label} must be an array of absolute paths.`);
  const roots = value.map(entry => {
    if (typeof entry !== 'string' || !path.isAbsolute(entry)) throw Error(`${label} must contain absolute paths.`);
    return entry;
  });
  return [...new Set(roots.map(canonicalPath))];
}

export function createMacSandbox({
  mode = 'off',
  allowedRoots = [os.homedir()],
  writeRoots = allowedRoots,
  denyWriteRoots = [],
  network = 'allow',
  allowKeychainRead = false,
  dockerImage = 'node:22-alpine',
  dockerNetwork = 'none'
} = {}) {
  const normalizedMode = normalizeMode(mode);
  const roots = normalizeRoots(allowedRoots, 'allowedRoots');
  if (!roots.length) throw Error('Sandbox requires at least one allowed root.');
  // A write root must already be a read root; otherwise the config silently widens access.
  const writable = normalizeRoots(Array.isArray(writeRoots) && writeRoots.length ? writeRoots : allowedRoots, 'writeRoots');
  if (!writable.length) throw Error('Sandbox requires at least one writable root.');
  for (const root of writable) {
    if (!roots.some(candidate => within(candidate, root))) {
      throw Error(`Sandbox write root is not covered by an allowed read root: ${root}`);
    }
  }
  const deniedWrites = normalizeRoots(denyWriteRoots, 'denyWriteRoots');
  const networkMode = network === 'none' ? 'none' : 'allow';
  const containerNetwork = dockerNetwork === 'bridge' ? 'bridge' : 'none';
  const tempRoots = [...new Set([os.tmpdir(), '/private/tmp', '/tmp'].map(canonicalPath))];
  const sensitiveReads = [
    canonicalPath(path.join(os.homedir(), '.ssh')),
    canonicalPath(path.join(os.homedir(), '.aws')),
    canonicalPath(path.join(os.homedir(), '.config', 'gcloud')),
    canonicalPath(path.join(os.homedir(), '.gnupg')),
    ...(allowKeychainRead ? [] : [canonicalPath(path.join(os.homedir(), 'Library', 'Keychains'))])
  ];

  // Read access stays unrestricted (allow default). Only writes are scoped:
  // every write root is allowed, then the write-deny list is replayed last so it
  // wins over any broader allow (SBPL resolves the last matching rule).
  const sandboxProfile = () => {
    const lines = ['(version 1)', '(allow default)', '(deny file-write*)'];
    for (const root of writable) {
      lines.push(`(allow file-write* (subpath "${quoteProfile(root)}"))`);
    }
    for (const root of tempRoots) {
      lines.push(`(allow file-write* (subpath "${quoteProfile(root)}"))`);
    }
    for (const device of ['/dev/null', '/dev/urandom', '/dev/random', '/dev/fd', '/dev/tty']) {
      lines.push(`(allow file-write* (literal "${quoteProfile(device)}"))`);
    }
    for (const root of deniedWrites) {
      lines.push(`(deny file-write* (subpath "${quoteProfile(root)}"))`);
    }
    for (const sensitive of sensitiveReads) {
      lines.push(`(deny file-read* (subpath "${quoteProfile(sensitive)}"))`);
    }
    if (networkMode === 'none') lines.push('(deny network*)');
    return lines.join('\n');
  };

  const mountFor = cwd => {
    const target = canonicalPath(cwd || writable[0]);
    const writableRoot = writable
      .filter(candidate => within(candidate, target))
      .sort((a, b) => b.length - a.length)[0];
    const root = writableRoot || roots
      .filter(candidate => within(candidate, target))
      .sort((a, b) => b.length - a.length)[0];
    if (!root) throw Error('Sandbox working directory is outside the allowed roots.');
    const relative = path.relative(root, target);
    return {
      root,
      readOnly: !writableRoot,
      containerCwd: relative ? path.posix.join('/workspace', relative.split(path.sep).join('/')) : '/workspace'
    };
  };

  const wrapCommand = ({command, cwd = writable[0], executable = '/bin/zsh'} = {}) => {
    if (typeof command !== 'string' || !command.trim()) throw Error('Sandbox command is required.');
    if (normalizedMode === 'sandbox-exec') {
      return {
        exe: '/usr/bin/sandbox-exec',
        args: ['-p', sandboxProfile(), executable, '-lc', command],
        cwd
      };
    }
    if (normalizedMode === 'docker') {
      const mount = mountFor(cwd);
      return {
        exe: 'docker',
        args: [
          'run',
          '--rm',
          '-i',
          '--network',
          containerNetwork,
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--pids-limit',
          '128',
          '--memory',
          '512m',
          '--cpus',
          '1',
          '-v',
          `${mount.root}:/workspace:${mount.readOnly ? 'ro' : 'rw'}`,
          '-w',
          mount.containerCwd,
          dockerImage,
          '/bin/sh',
          '-lc',
          command
        ],
        cwd: mount.root
      };
    }
    return {exe: executable, args: ['-lc', command], cwd};
  };

  return {
    mode: normalizedMode,
    network: networkMode,
    dockerImage,
    dockerNetwork: containerNetwork,
    allowedRoots: roots,
    writeRoots: writable,
    denyWriteRoots: deniedWrites,
    wrapCommand,
    status: () => ({
      mode: normalizedMode,
      active: normalizedMode !== 'off',
      network: networkMode,
      allowKeychainRead: allowKeychainRead === true,
      dockerImage: normalizedMode === 'docker' ? dockerImage : null,
      dockerNetwork: normalizedMode === 'docker' ? containerNetwork : null,
      allowedRoots: normalizedMode === 'off' ? null : roots,
      writeRoots: normalizedMode === 'off' ? null : writable,
      denyWriteRoots: normalizedMode === 'off' ? null : deniedWrites
    })
  };
}
