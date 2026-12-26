import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {canonicalPath as canonicalSync, within} from './mac-sandbox.mjs';

const text = value => ({content: [{type: 'text', text: JSON.stringify(value)}]});
const sha256 = value => createHash('sha256').update(value).digest('hex');
const normalize = value => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : value);
const globToRegExp = pattern => {
  let source = '^';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      if (pattern[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 2;
      } else {
        source += '.*';
        index += 1;
      }
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(source + '$');
};
const hiddenPath = relative =>
  relative.split(path.sep).some(part => part.startsWith('.') && part !== '.');
const isBinary = buffer => buffer.subarray(0, 8192).includes(0);
const lineColumn = (content, index) => {
  const before = content.slice(0, index);
  const line = before.split('\n').length;
  const lastNewline = before.lastIndexOf('\n');
  return {line, column: index - lastNewline};
};
const preview = line => (line.length > 500 ? line.slice(0, 500) + '…' : line);

function parseUnifiedPatch(patch) {
  const normalized = normalize(patch);
  if (typeof normalized !== 'string' || !normalized.trim()) throw Error('apply_patch requires a patch.');
  const lines = normalized.split('\n');
  const codexBegin = lines.findIndex(line => line === '*** Begin Patch');
  if (codexBegin !== -1) {
    const codexEnd = lines.findIndex((line, index) => index > codexBegin && line === '*** End Patch');
    if (codexEnd === -1) throw Error('Codex patch is missing *** End Patch.');
    const body = lines.slice(codexBegin + 1, codexEnd);
    const fileHeaders = body
      .map((line, index) => ({line, index}))
      .filter(item => /^\*\*\* (?:Update|Add|Delete) File: /.test(item.line));
    if (fileHeaders.length !== 1) {
      throw Error('apply_patch requires exactly one file section in a Codex patch.');
    }
    if (!fileHeaders[0].line.startsWith('*** Update File: ')) {
      throw Error('Codex apply_patch currently supports *** Update File sections only.');
    }
    const hunks = [];
    let current = null;
    for (const line of body.slice(fileHeaders[0].index + 1)) {
      if (line === '*** End of File') continue;
      if (line.startsWith('*** ')) {
        throw Error('Multiple Codex patch sections are not supported for a single file.');
      }
      if (line.startsWith('@@')) {
        if (current) hunks.push(current);
        current = {
          oldStart: null,
          oldCount: null,
          newStart: null,
          newCount: null,
          contextLabel: line.slice(2).trim(),
          lines: []
        };
        continue;
      }
      if (!current) {
        if (line.trim()) throw Error('Codex patch content must follow a @@ hunk header.');
        continue;
      }
      if (line === '') {
        current.lines.push({type: 'context', text: ''});
        continue;
      }
      if (line.startsWith('\\ No newline at end of file')) continue;
      const prefix = line[0];
      if (prefix !== ' ' && prefix !== '+' && prefix !== '-') {
        throw Error('Invalid Codex patch line: ' + line.slice(0, 120));
      }
      current.lines.push({
        type: prefix === '+' ? 'add' : prefix === '-' ? 'remove' : 'context',
        text: line.slice(1)
      });
    }
    if (current) hunks.push(current);
    if (!hunks.length) throw Error('No Codex patch hunks were found in patch.');
    return hunks;
  }
  const hunks = [];
  let current = null;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const header = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (header) {
      if (current) hunks.push(current);
      current = {
        oldStart: Number(header[1]),
        oldCount: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newCount: header[4] === undefined ? 1 : Number(header[4]),
        lines: []
      };
      continue;
    }
    if (!current || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff ')) {
      continue;
    }
    if (line.startsWith('\\ No newline at end of file')) continue;
    if (!line) continue;
    const prefix = line[0];
    if (prefix !== ' ' && prefix !== '+' && prefix !== '-') {
      throw Error('Invalid unified patch line: ' + line.slice(0, 120));
    }
    current.lines.push({
      type: prefix === '+' ? 'add' : prefix === '-' ? 'remove' : 'context',
      text: line.slice(1)
    });
  }
  if (current) hunks.push(current);
  if (!hunks.length) throw Error('No unified diff hunks were found in patch.');
  for (const hunk of hunks) {
    const oldLines = hunk.lines.filter(line => line.type !== 'add').length;
    const newLines = hunk.lines.filter(line => line.type !== 'remove').length;
    if (oldLines !== hunk.oldCount || newLines !== hunk.newCount) {
      throw Error(
        `Patch hunk count mismatch at old line ${hunk.oldStart}: expected ${hunk.oldCount}/${hunk.newCount}, got ${oldLines}/${newLines}.`
      );
    }
  }
  return hunks;
}

function applyUnifiedHunks(content, hunks) {
  const hadTrailingNewline = content.endsWith('\n');
  const lines = content.split('\n');
  if (hadTrailingNewline) lines.pop();
  let delta = 0;
  let replacements = 0;
  let cursor = 0;
  for (const hunk of hunks) {
    const oldLines = hunk.lines.filter(line => line.type !== 'add').map(line => line.text);
    const newLines = hunk.lines.filter(line => line.type !== 'remove').map(line => line.text);
    const matchesAt = index =>
      index >= 0 &&
      index + oldLines.length <= lines.length &&
      oldLines.every((line, offset) => lines[index + offset] === line);
    let index;
    if (hunk.oldStart === null) {
      if (!oldLines.length) {
        index = Math.min(cursor, lines.length);
      } else {
        const matches = [];
        for (let candidate = cursor; candidate <= lines.length - oldLines.length; candidate++) {
          if (matchesAt(candidate)) matches.push(candidate);
        }
        if (!matches.length) {
          throw Error(`Patch context did not match after line ${cursor + 1}.`);
        }
        if (matches.length > 1) {
          throw Error(`Patch context is ambiguous after line ${cursor + 1}; add more context.`);
        }
        index = matches[0];
      }
    } else {
      const expected = Math.max(0, hunk.oldStart - 1 + delta);
      index = expected;
      if (!matchesAt(index)) {
        let found = -1;
        for (let distance = 1; distance <= 500; distance++) {
          if (matchesAt(expected - distance)) {
            found = expected - distance;
            break;
          }
          if (matchesAt(expected + distance)) {
            found = expected + distance;
            break;
          }
        }
        if (found < 0) {
          throw Error(`Patch context did not match at or near old line ${hunk.oldStart}.`);
        }
        index = found;
      }
    }
    lines.splice(index, oldLines.length, ...newLines);
    delta += newLines.length - oldLines.length;
    replacements += Math.max(1, oldLines.length);
    cursor = index + newLines.length;
  }
  return {
    content: lines.join('\n') + (hadTrailingNewline ? '\n' : ''),
    replacements
  };
}

async function readLimited(file, limit) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Error('Expected a regular file.');
    const buffer = Buffer.alloc(Math.min(stat.size, limit + 1));
    const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
    return {buffer: buffer.subarray(0, bytesRead), stat, oversized: stat.size > limit};
  } finally {
    await handle.close();
  }
}

async function atomicWrite(target, buffer, mode) {
  const stage = path.join(path.dirname(target), '.private-mcp-' + randomUUID());
  const handle = await fs.open(stage, 'wx', mode);
  try {
    await handle.writeFile(buffer);
    await handle.sync();
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(stage, target);
  } finally {
    await fs.unlink(stage).catch(() => {});
  }
}

async function atomicCopy(source, target, mode) {
  const stage = path.join(path.dirname(target), '.private-mcp-' + randomUUID());
  try {
    await fs.copyFile(source, stage);
    await fs.chmod(stage, mode);
    await fs.rename(stage, target);
  } finally {
    await fs.unlink(stage).catch(() => {});
  }
}

export function createMacFileService({
  backupDir,
  resolveExistingPath,
  resolveWritePath,
  isPathReadDenied = async () => false,
  getDenyReadRoots = () => [],
  withPathLock = (_paths, fn) => fn(),
  maxTextBytes = 2 * 1024 * 1024,
  maxBinaryBytes = 8 * 1024 * 1024,
  maxSearchFileBytes = 2 * 1024 * 1024,
  maxSearchTotalBytes = 32 * 1024 * 1024
} = {}) {
  if (typeof resolveExistingPath !== 'function' || typeof resolveWritePath !== 'function') {
    throw Error('Mac file service requires path resolvers.');
  }
  if (typeof backupDir !== 'string' || !backupDir) throw Error('Mac file service requires a backup directory.');

  const escapeRgGlob = value => value.replace(/([\\*?[\]{}!])/g, '\\$1');
  const buildDenyReadHelpers = searchRoot => {
    const canonicalRoot = canonicalSync(searchRoot);
    const denied = [];
    for (const raw of (typeof getDenyReadRoots === 'function' ? getDenyReadRoots() : [])) {
      if (typeof raw !== 'string' || !path.isAbsolute(raw)) continue;
      denied.push(path.resolve(raw));
      denied.push(canonicalSync(raw));
    }
    const uniqueDenied = [...new Set(denied)];
    const globFlag = process.platform === 'darwin' ? '--iglob' : '--glob';
    const globs = [];
    for (const d of uniqueDenied) {
      if (within(canonicalRoot, d) && d !== canonicalRoot) {
        const rel = path.relative(canonicalRoot, d).split(path.sep).join('/');
        if (rel) {
          const esc = escapeRgGlob(rel);
          globs.push(globFlag, `!${esc}`, globFlag, `!${esc}/**`);
        }
      }
    }
    const isDeniedSync = candidate => {
      const absCand = path.resolve(searchRoot, candidate);
      const canCand = canonicalSync(absCand);
      return uniqueDenied.some(d => within(d, absCand) || within(d, canCand));
    };
    return {globs, isDeniedSync};
  };

  const backupExisting = async (target, mode) => {
    let stat;
    try {
      stat = await fs.lstat(target);
    } catch (error) {
      if (error.code === 'ENOENT') return {backup: null, mode};
      throw error;
    }
    if (!stat.isFile()) throw Error('Refusing to overwrite a symlink or non-regular file.');
    await fs.mkdir(backupDir, {recursive: true, mode: 0o700});
    const backup = path.join(backupDir, randomUUID());
    await fs.copyFile(target, backup);
    await fs.chmod(backup, 0o600);
    return {backup, mode: stat.mode & 0o777};
  };

  const search = async args => {
    const root = await resolveExistingPath(args.path);
    const query = typeof args.query === 'string' ? args.query : '';
    if (!query) throw Error('mac_files search requires query.');
    const mode = args.searchMode === 'regex' ? 'regex' : 'literal';
    const caseSensitive = args.caseSensitive !== false;
    let matcher;
    if (mode === 'regex') {
      try {
        matcher = new RegExp(query, caseSensitive ? '' : 'i');
      } catch (error) {
        throw Error('Invalid search regular expression: ' + error.message);
      }
    }
    const glob = typeof args.glob === 'string' && args.glob ? globToRegExp(args.glob) : null;
    const maxResults = Number.isInteger(args.maxResults)
      ? Math.max(1, Math.min(500, args.maxResults))
      : 100;
    const maxFiles = Number.isInteger(args.maxFiles)
      ? Math.max(1, Math.min(50000, args.maxFiles))
      : 5000;
    const maxDepth = Number.isInteger(args.maxDepth)
      ? Math.max(0, Math.min(64, args.maxDepth))
      : 20;
    const contextLines = Number.isInteger(args.contextLines)
      ? Math.max(0, Math.min(5, args.contextLines))
      : 0;
    const includeHidden = args.includeHidden === true;
    const rootStat = await fs.stat(root);
    const files = [];
    const skipped = {binary: 0, large: 0, hidden: 0, symlink: 0, nonUtf8: 0, denied: 0};
    let totalBytes = 0;

    const visit = async (directory, depth) => {
      if (files.length >= maxFiles || depth > maxDepth) return;
      const entries = await fs.readdir(directory, {withFileTypes: true});
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (files.length >= maxFiles) break;
        const absolute = path.join(directory, entry.name);
        const relative = path.relative(root, absolute);
        if (!includeHidden && hiddenPath(relative)) {
          skipped.hidden++;
          continue;
        }
        if (await isPathReadDenied(absolute)) {
          skipped.denied++;
          continue;
        }
        if (entry.isSymbolicLink()) {
          skipped.symlink++;
          continue;
        }
        if (entry.isDirectory()) {
          await visit(absolute, depth + 1);
          continue;
        }
        if (!entry.isFile() || (glob && !glob.test(relative))) continue;
        const stat = await fs.lstat(absolute);
        if (stat.size > maxSearchFileBytes) {
          skipped.large++;
          continue;
        }
        files.push(absolute);
      }
    };

    if (rootStat.isFile()) {
      if (!glob || glob.test(path.basename(root))) files.push(root);
    } else if (rootStat.isDirectory()) {
      await visit(root, 0);
    } else {
      throw Error('Search path must be a regular file or directory.');
    }

    const matches = [];
    let scannedFiles = 0;
    for (const file of files) {
      if (matches.length >= maxResults || totalBytes >= maxSearchTotalBytes) break;
      const limited = await readLimited(file, maxSearchFileBytes);
      scannedFiles++;
      totalBytes += limited.buffer.length;
      if (limited.oversized) {
        skipped.large++;
        continue;
      }
      if (isBinary(limited.buffer)) {
        skipped.binary++;
        continue;
      }
      let content;
      try {
        content = new TextDecoder('utf-8', {fatal: true}).decode(limited.buffer);
      } catch {
        skipped.nonUtf8++;
        continue;
      }
      const lines = content.split('\n');
      for (let lineIndex = 0; lineIndex < lines.length && matches.length < maxResults; lineIndex++) {
        const line = lines[lineIndex];
        const haystack = caseSensitive ? line : line.toLowerCase();
        const needle = caseSensitive ? query : query.toLowerCase();
        const match = mode === 'literal' ? haystack.indexOf(needle) : matcher.exec(line);
        if (match === null || match === -1) continue;
        const column = typeof match === 'number' ? match + 1 : (match.index ?? 0) + 1;
        matches.push({
          path: file,
          line: lineIndex + 1,
          column,
          preview: preview(line),
          ...(contextLines
            ? {
                before: lines.slice(Math.max(0, lineIndex - contextLines), lineIndex),
                after: lines.slice(lineIndex + 1, lineIndex + 1 + contextLines)
              }
            : {})
        });
      }
    }

    return text({
      action: 'search',
      path: root,
      mode,
      caseSensitive,
      matches,
      matchCount: matches.length,
      truncated: matches.length >= maxResults || files.length >= maxFiles || totalBytes >= maxSearchTotalBytes,
      scannedFiles,
      filesDiscovered: files.length,
      bytesScanned: totalBytes,
      skipped
    });
  };

  const stat = async args => {
    const target = await resolveExistingPath(args.path);
    const value = await fs.lstat(target);
    return text({
      action: 'stat',
      path: target,
      type: value.isDirectory() ? 'directory' : value.isSymbolicLink() ? 'symlink' : value.isFile() ? 'file' : 'other',
      size: value.size,
      mode: value.mode & 0o777,
      mtime: value.mtime.toISOString()
    });
  };

  const readBinary = async args => {
    const target = await resolveExistingPath(args.path);
    const handle = await fs.open(target, 'r');
    try {
      const value = await handle.stat();
      if (!value.isFile()) throw Error('Expected a regular file.');
      const offset = Number.isInteger(args.offset) ? Math.max(0, args.offset) : 0;
      const requested = Number.isInteger(args.length)
        ? Math.max(1, Math.min(maxBinaryBytes, args.length))
        : Math.min(65536, maxBinaryBytes);
      const buffer = Buffer.alloc(Math.min(requested, Math.max(0, value.size - offset)));
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, offset);
      const data = buffer.subarray(0, bytesRead);
      return text({
        action: 'read_binary',
        path: target,
        size: value.size,
        offset,
        bytes: bytesRead,
        eof: offset + bytesRead >= value.size,
        sha256: sha256(data),
        dataBase64: data.toString('base64')
      });
    } finally {
      await handle.close();
    }
  };

  const edit = async args => {
    const target = await resolveExistingPath(args.path);
    const writeTarget = await resolveWritePath(args.path);
    if (path.resolve(target) !== path.resolve(writeTarget)) {
      throw Error('Resolved read and write paths differ.');
    }
    return withPathLock([target], async () => {
    const value = await fs.lstat(target);
    if (!value.isFile()) throw Error('Expected a regular file.');
    if (value.size > maxTextBytes) throw Error('Text file exceeds the edit limit.');
    const before = await fs.readFile(target);
    const beforeSha256 = sha256(before);
    if (args.expectedSha256 && args.expectedSha256 !== beforeSha256) {
      throw Error('expectedSha256 does not match the current file.');
    }
    let content = new TextDecoder('utf-8', {fatal: true}).decode(before);
    const edits = Array.isArray(args.edits) ? args.edits : [];
    if (!edits.length || edits.length > 32) throw Error('mac_files edit requires 1 to 32 edits.');
    let replacements = 0;
    for (const item of edits) {
      if (!item || typeof item.find !== 'string' || !item.find || typeof item.replace !== 'string') {
        throw Error('Each edit requires non-empty find and replace strings.');
      }
      const find = normalize(item.find);
      const replace = normalize(item.replace);
      const count = content.split(find).length - 1;
      if (count === 0 || (item.all !== true && count !== 1)) {
        throw Error(
          item.all === true
            ? 'Edit target was not found: ' + JSON.stringify(find.slice(0, 120))
            : 'Edit target must occur exactly once unless all is true: ' + JSON.stringify(find.slice(0, 120))
        );
      }
      content = item.all === true ? content.split(find).join(replace) : content.replace(find, replace);
      replacements += count;
    }
    const after = Buffer.from(content, 'utf8');
    if (after.length > maxTextBytes) throw Error('Edited text exceeds the file limit.');
    const afterSha256 = sha256(after);
    if (args.dryRun === true) {
      return text({
        action: 'edit',
        path: target,
        dryRun: true,
        changed: beforeSha256 !== afterSha256,
        replacements,
        beforeSha256,
        afterSha256,
        bytesBefore: before.length,
        bytesAfter: after.length
      });
    }
    if (beforeSha256 === afterSha256) {
      return text({
        action: 'edit',
        path: target,
        dryRun: false,
        changed: false,
        replacements: 0,
        beforeSha256,
        afterSha256,
        bytes: after.length,
        backup: null
      });
    }
    const backup = await backupExisting(target, value.mode & 0o777);
    await atomicWrite(target, after, backup.mode);
    return text({
      action: 'edit',
      path: target,
      dryRun: false,
      changed: true,
      replacements,
      beforeSha256,
      afterSha256,
      bytes: after.length,
      backup: backup.backup
    });
    });
  };

  const applyPatch = async args => {
    const target = await resolveExistingPath(args.path);
    const writeTarget = await resolveWritePath(args.path);
    if (path.resolve(target) !== path.resolve(writeTarget)) {
      throw Error('Resolved read and write paths differ.');
    }
    return withPathLock([target], async () => {
    const value = await fs.lstat(target);
    if (!value.isFile()) throw Error('Expected a regular file.');
    if (value.size > maxTextBytes) throw Error('Text file exceeds the patch limit.');
    const before = await fs.readFile(target);
    const beforeSha256 = sha256(before);
    if (args.expectedSha256 && args.expectedSha256 !== beforeSha256) {
      throw Error('expectedSha256 does not match the current file.');
    }
    const hunks = parseUnifiedPatch(args.patch);
    const original = new TextDecoder('utf-8', {fatal: true}).decode(before);
    const applied = applyUnifiedHunks(original, hunks);
    const after = Buffer.from(applied.content, 'utf8');
    if (after.length > maxTextBytes) throw Error('Patched text exceeds the file limit.');
    const afterSha256 = sha256(after);
    if (args.dryRun === true) {
      return text({
        action: 'apply_patch',
        path: target,
        dryRun: true,
        changed: beforeSha256 !== afterSha256,
        hunks: hunks.length,
        replacements: applied.replacements,
        beforeSha256,
        afterSha256,
        bytesBefore: before.length,
        bytesAfter: after.length
      });
    }
    if (beforeSha256 === afterSha256) {
      return text({
        action: 'apply_patch',
        path: target,
        dryRun: false,
        changed: false,
        hunks: hunks.length,
        replacements: 0,
        beforeSha256,
        afterSha256,
        bytes: after.length,
        backup: null
      });
    }
    const backup = await backupExisting(target, value.mode & 0o777);
    await atomicWrite(target, after, backup.mode);
    return text({
      action: 'apply_patch',
      path: target,
      dryRun: false,
      changed: true,
      hunks: hunks.length,
      replacements: applied.replacements,
      beforeSha256,
      afterSha256,
      bytes: after.length,
      backup: backup.backup
    });
    });
  };

  const transfer = async (args, action) => {
    if (typeof args.destination !== 'string' || !args.destination) {
      throw Error(`mac_files ${action} requires destination.`);
    }
    const source = await resolveExistingPath(args.path);
    const destination = await resolveWritePath(args.destination);
    if (path.resolve(source) === path.resolve(destination)) {
      throw Error('Source and destination must differ.');
    }
    return withPathLock([source, destination], async () => {
    const sourceStat = await fs.lstat(source);
    if (!sourceStat.isFile()) throw Error('Transfer source must be a regular file.');
    const sourceBuffer = await fs.readFile(source);
    const sourceSha256 = sha256(sourceBuffer);
    if (args.expectedSha256 && args.expectedSha256 !== sourceSha256) {
      throw Error('expectedSha256 does not match the source file.');
    }

    let destinationExists = false;
    let destinationMode = sourceStat.mode & 0o777;
    try {
      const current = await fs.lstat(destination);
      if (!current.isFile()) throw Error('Refusing to overwrite a symlink or non-regular file.');
      destinationExists = true;
      destinationMode = current.mode & 0o777;
      if (args.overwrite !== true) {
        throw Error('Destination exists; set overwrite=true to replace it.');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    if (args.dryRun === true) {
      return text({
        action,
        dryRun: true,
        path: source,
        destination,
        changed: true,
        overwrite: destinationExists,
        bytes: sourceBuffer.length,
        sha256: sourceSha256
      });
    }

    const backup = destinationExists
      ? await backupExisting(destination, destinationMode)
      : {backup: null, mode: destinationMode};
    if (action === 'copy') {
      await atomicCopy(source, destination, backup.mode);
    } else {
      try {
        await fs.rename(source, destination);
      } catch (error) {
        if (error.code !== 'EXDEV') throw error;
        await atomicCopy(source, destination, backup.mode);
        await fs.unlink(source);
      }
    }
    return text({
      action,
      dryRun: false,
      path: source,
      destination,
      changed: true,
      overwrite: destinationExists,
      bytes: sourceBuffer.length,
      sha256: sourceSha256,
      backup: backup.backup
    });
    });
  };

  const writeBinary = async args => {
    const encoded = typeof args.dataBase64 === 'string' ? args.dataBase64 : '';
    if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
      throw Error('dataBase64 is not valid base64.');
    }
    const data = Buffer.from(encoded, 'base64');
    if (data.length > maxBinaryBytes) throw Error('Binary data exceeds the write limit.');
    if (data.toString('base64') !== encoded) throw Error('dataBase64 is not canonical base64.');
    const digest = sha256(data);
    if (args.expectedSha256 && args.expectedSha256 !== digest) {
      throw Error('expectedSha256 does not match dataBase64.');
    }
    const target = await resolveWritePath(args.path);
    return withPathLock([target], async () => {
    let existingMode = 0o600;
    try {
      const current = await fs.lstat(target);
      if (!current.isFile()) throw Error('Refusing to overwrite a symlink or non-regular file.');
      existingMode = current.mode & 0o777;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const mode = Number.isInteger(args.fileMode) ? args.fileMode & 0o777 : existingMode;
    if (args.dryRun === true) {
      return text({
        action: 'write_binary',
        path: target,
        dryRun: true,
        bytes: data.length,
        sha256: digest,
        mode
      });
    }
    const backup = await backupExisting(target, mode);
    await atomicWrite(target, data, mode);
    return text({
      action: 'write_binary',
      path: target,
      dryRun: false,
      bytes: data.length,
      sha256: digest,
      mode,
      backup: backup.backup
    });
    });
  };

  const findFuzzyLineBlock = (content, find) => {
    const contentLines = content.split('\n');
    const findLines = find.split('\n');
    if (!findLines.length) return [];
    const trimmedFind = findLines.map(line => line.trim());
    const matches = [];
    for (let i = 0; i <= contentLines.length - findLines.length; i++) {
      let ok = true;
      for (let j = 0; j < findLines.length; j++) {
        if (contentLines[i + j].trim() !== trimmedFind[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const startOffset = contentLines.slice(0, i).join('\n').length + (i > 0 ? 1 : 0);
        const spanText = contentLines.slice(i, i + findLines.length).join('\n');
        matches.push({line: i + 1, startOffset, spanText});
      }
    }
    return matches;
  };

  const editBlock = async args => {
    const target = await resolveExistingPath(args.path);
    const writeTarget = await resolveWritePath(args.path);
    if (path.resolve(target) !== path.resolve(writeTarget)) {
      throw Error('[DENIED_POLICY] Resolved read and write paths differ.');
    }
    return withPathLock([target], async () => {
    const value = await fs.lstat(target);
    if (!value.isFile()) throw Error('Expected a regular file.');
    if (value.size > maxTextBytes) throw Error('Text file exceeds the edit limit.');
    const before = await fs.readFile(target);
    const beforeSha256 = sha256(before);
    if (args.expectedSha256 && args.expectedSha256 !== beforeSha256) {
      throw Error('expectedSha256 does not match the current file.');
    }
    const rawFind = typeof args.old_string === 'string' ? args.old_string : args.find;
    const rawReplace = typeof args.new_string === 'string' ? args.new_string : args.replace;
    if (typeof rawFind !== 'string' || !rawFind || typeof rawReplace !== 'string') {
      throw Error('edit_block requires non-empty old_string (or find) and new_string (or replace).');
    }
    const find = normalize(rawFind);
    const replace = normalize(rawReplace);
    const expected = Number.isInteger(args.expected_replacements)
      ? args.expected_replacements
      : Number.isInteger(args.expectedReplacements)
        ? args.expectedReplacements
        : 1;
    if (expected < 1) throw Error('expectedReplacements must be at least 1.');
    const fuzzy = args.fuzzy !== false;

    let content = new TextDecoder('utf-8', {fatal: true}).decode(before);
    const exactCount = content.split(find).length - 1;
    let matchMode = 'exact';
    let matchLine = null;
    let replacements = 0;

    if (exactCount > 0) {
      if (exactCount !== expected) {
        throw Error(
          `edit_block expected ${expected} replacement(s), but found ${exactCount} exact match(es).`
        );
      }
      const idx = content.indexOf(find);
      matchLine = lineColumn(content, idx).line;
      content = expected === 1 ? content.replace(find, replace) : content.split(find).join(replace);
      replacements = exactCount;
    } else if (fuzzy && expected === 1) {
      const fuzzyMatches = findFuzzyLineBlock(content, find);
      if (fuzzyMatches.length === 0) {
        throw Error('Edit block target was not found: ' + JSON.stringify(find.slice(0, 120)));
      }
      if (fuzzyMatches.length > 1) {
        throw Error(
          `Edit block matched ${fuzzyMatches.length} locations via whitespace-tolerant matching (lines ${fuzzyMatches.map(m => m.line).join(', ')}); provide more context.`
        );
      }
      const hit = fuzzyMatches[0];
      matchMode = 'fuzzy_whitespace';
      matchLine = hit.line;
      content =
        content.slice(0, hit.startOffset) +
        replace +
        content.slice(hit.startOffset + hit.spanText.length);
      replacements = 1;
    } else {
      throw Error('Edit block target was not found: ' + JSON.stringify(find.slice(0, 120)));
    }

    const after = Buffer.from(content, 'utf8');
    if (after.length > maxTextBytes) throw Error('Edited text exceeds the file limit.');
    const afterSha256 = sha256(after);
    if (args.dryRun === true) {
      return text({
        action: 'edit_block',
        path: target,
        dryRun: true,
        changed: beforeSha256 !== afterSha256,
        replacements,
        matchMode,
        line: matchLine,
        beforeSha256,
        afterSha256,
        bytesBefore: before.length,
        bytesAfter: after.length
      });
    }
    if (beforeSha256 === afterSha256) {
      return text({
        action: 'edit_block',
        path: target,
        dryRun: false,
        changed: false,
        replacements: 0,
        matchMode,
        line: matchLine,
        beforeSha256,
        afterSha256,
        bytes: after.length,
        backup: null
      });
    }
    const backup = await backupExisting(target, value.mode & 0o777);
    await atomicWrite(target, after, backup.mode);
    return text({
      action: 'edit_block',
      path: target,
      dryRun: false,
      changed: true,
      replacements,
      matchMode,
      line: matchLine,
      beforeSha256,
      afterSha256,
      bytes: after.length,
      backup: backup.backup
    });
    });
  };

  const searchSessions = new Map();
  const MAX_SEARCH_SESSIONS = 16;

  const findRipgrep = () => {
    for (const candidate of ['/opt/homebrew/bin/rg', '/usr/local/bin/rg', '/usr/bin/rg']) {
      try {
        if (fsSync.existsSync(candidate)) return candidate;
      } catch {}
    }
    return null;
  };

  const pruneSearchSessions = () => {
    const finished = [...searchSessions.values()]
      .filter(s => s.status !== 'running')
      .sort((a, b) => a.createdAt - b.createdAt);
    while (searchSessions.size >= MAX_SEARCH_SESSIONS && finished.length) {
      searchSessions.delete(finished.shift().id);
    }
  };

  const notifySearch = session => {
    for (const w of [...session.waiters]) w();
  };

  const waitForSearchData = (session, cursor, waitMs) => {
    if (session.matches.length > cursor || session.status !== 'running' || waitMs <= 0) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref?.();
      session.waiters.add(done);
      if (session.matches.length > cursor || session.status !== 'running') done();
    });
  };

  const runAsyncWalkSearch = async session => {
    const {root, query, mode, caseSensitive, glob, maxResults, maxFiles, maxDepth, contextLines, includeHidden, skipped} = session.opts;
    let matcher = null;
    if (mode === 'regex') {
      matcher = new RegExp(query, caseSensitive ? '' : 'i');
    }
    const needle = caseSensitive ? query : query.toLowerCase();
    let totalBytes = 0;

    const scanFile = async file => {
      if (session.cancelled || session.matches.length >= maxResults || totalBytes >= maxSearchTotalBytes) return;
      let limited;
      try {
        limited = await readLimited(file, maxSearchFileBytes);
      } catch {
        return;
      }
      session.scannedFiles++;
      totalBytes += limited.buffer.length;
      if (limited.oversized) {
        skipped.large++;
        return;
      }
      if (isBinary(limited.buffer)) {
        skipped.binary++;
        return;
      }
      let content;
      try {
        content = new TextDecoder('utf-8', {fatal: true}).decode(limited.buffer);
      } catch {
        skipped.nonUtf8++;
        return;
      }
      const lines = content.split('\n');
      for (let lineIndex = 0; lineIndex < lines.length && session.matches.length < maxResults; lineIndex++) {
        const line = lines[lineIndex];
        const haystack = caseSensitive ? line : line.toLowerCase();
        const match = mode === 'literal' ? haystack.indexOf(needle) : matcher.exec(line);
        if (match === null || match === -1) continue;
        const column = typeof match === 'number' ? match + 1 : (match.index ?? 0) + 1;
        session.matches.push({
          path: file,
          line: lineIndex + 1,
          column,
          preview: preview(line),
          ...(contextLines
            ? {
                before: lines.slice(Math.max(0, lineIndex - contextLines), lineIndex),
                after: lines.slice(lineIndex + 1, lineIndex + 1 + contextLines)
              }
            : {})
        });
        notifySearch(session);
      }
    };

    const visit = async (directory, depth) => {
      if (session.cancelled || session.filesDiscovered >= maxFiles || depth > maxDepth || session.matches.length >= maxResults) return;
      let entries;
      try {
        entries = await fs.readdir(directory, {withFileTypes: true});
      } catch {
        return;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (session.cancelled || session.filesDiscovered >= maxFiles || session.matches.length >= maxResults) break;
        const absolute = path.join(directory, entry.name);
        const relative = path.relative(root, absolute);
        if (!includeHidden && hiddenPath(relative)) {
          skipped.hidden++;
          continue;
        }
        if (await isPathReadDenied(absolute)) {
          skipped.denied = (skipped.denied || 0) + 1;
          continue;
        }
        if (entry.isSymbolicLink()) {
          skipped.symlink++;
          continue;
        }
        if (entry.isDirectory()) {
          await visit(absolute, depth + 1);
          continue;
        }
        if (!entry.isFile() || (glob && !glob.test(relative))) continue;
        session.filesDiscovered++;
        await scanFile(absolute);
      }
    };

    try {
      const rootStat = await fs.stat(root);
      if (rootStat.isFile()) {
        session.filesDiscovered = 1;
        await scanFile(root);
      } else if (rootStat.isDirectory()) {
        await visit(root, 0);
      } else {
        throw Error('Search path must be a regular file or directory.');
      }
      if (!session.cancelled) {
        session.status = 'completed';
      }
    } catch (error) {
      session.error = error.message;
      session.status = 'error';
    } finally {
      session.endedAt = new Date().toISOString();
      notifySearch(session);
    }
  };

  const runRipgrepSearch = (rgPath, session) => {
    const {root, query, mode, caseSensitive, rawGlob, maxResults, maxDepth, contextLines, includeHidden, skipped} = session.opts;
    const {globs: denyGlobs, isDeniedSync} = buildDenyReadHelpers(root);
    const rgArgs = ['--json', '--max-filesize', String(maxSearchFileBytes), '--max-depth', String(maxDepth + 1)];
    if (mode === 'literal') rgArgs.push('--fixed-strings');
    if (!caseSensitive) rgArgs.push('--ignore-case');
    if (includeHidden) rgArgs.push('--hidden');
    if (rawGlob) rgArgs.push('--glob', rawGlob);
    if (denyGlobs.length) rgArgs.push(...denyGlobs);
    if (contextLines > 0) rgArgs.push('-C', String(contextLines));
    rgArgs.push('--', query, root);

    const child = spawn(rgPath, rgArgs, {stdio: ['ignore', 'pipe', 'pipe']});
    session.child = child;
    let buf = '';
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'match' && session.matches.length < maxResults) {
            const d = msg.data;
            const matchPath = d.path?.text || root;
            if (isDeniedSync(matchPath)) {
              if (skipped) skipped.denied = (skipped.denied || 0) + 1;
              continue;
            }
            const sub = d.submatches?.[0];
            session.matches.push({
              path: matchPath,
              line: d.line_number || 1,
              column: (sub?.start ?? 0) + 1,
              preview: preview((d.lines?.text || '').replace(/\n$/, ''))
            });
            notifySearch(session);
            if (session.matches.length >= maxResults) {
              session.truncated = true;
              try { child.kill('SIGTERM'); } catch {}
            }
          }
        } catch {}
      }
    });
    child.on('error', err => {
      session.error = err.message;
      session.status = 'error';
      session.endedAt = new Date().toISOString();
      notifySearch(session);
    });
    child.on('close', () => {
      if (session.status === 'running') {
        session.status = session.cancelled ? 'stopped' : 'completed';
      }
      session.endedAt ||= new Date().toISOString();
      notifySearch(session);
    });
  };

  const startSearch = async args => {
    const root = await resolveExistingPath(args.path);
    const query = typeof args.query === 'string' ? args.query : '';
    if (!query) throw Error('mac_files start_search requires query.');
    const mode = args.searchMode === 'regex' ? 'regex' : 'literal';
    if (mode === 'regex') {
      try {
        new RegExp(query, args.caseSensitive === false ? 'i' : '');
      } catch (error) {
        throw Error('Invalid search regular expression: ' + error.message);
      }
    }
    if (searchSessions.size >= MAX_SEARCH_SESSIONS) pruneSearchSessions();
    if (searchSessions.size >= MAX_SEARCH_SESSIONS) {
      throw Error('Too many active search sessions; stop an existing search first.');
    }
    const maxResults = Number.isInteger(args.maxResults) ? Math.max(1, Math.min(2000, args.maxResults)) : 500;
    const pageLimit = Number.isInteger(args.limit) ? Math.max(1, Math.min(500, args.limit)) : 50;
    const waitMs = Number.isInteger(args.waitMs) ? Math.max(0, Math.min(5000, args.waitMs)) : 350;
    const rawGlob = typeof args.glob === 'string' && args.glob ? args.glob : null;
    const skipped = {binary: 0, large: 0, hidden: 0, symlink: 0, nonUtf8: 0, denied: 0};
    const session = {
      id: randomUUID(),
      path: root,
      query,
      status: 'running',
      cancelled: false,
      truncated: false,
      error: null,
      createdAt: Date.now(),
      startedAt: new Date().toISOString(),
      endedAt: null,
      filesDiscovered: 0,
      scannedFiles: 0,
      matches: [],
      waiters: new Set(),
      child: null,
      opts: {
        root,
        query,
        mode,
        caseSensitive: args.caseSensitive !== false,
        rawGlob,
        glob: rawGlob ? globToRegExp(rawGlob) : null,
        maxResults,
        maxFiles: Number.isInteger(args.maxFiles) ? Math.max(1, Math.min(50000, args.maxFiles)) : 20000,
        maxDepth: Number.isInteger(args.maxDepth) ? Math.max(0, Math.min(64, args.maxDepth)) : 20,
        contextLines: Number.isInteger(args.contextLines) ? Math.max(0, Math.min(5, args.contextLines)) : 0,
        includeHidden: args.includeHidden === true,
        skipped
      }
    };
    searchSessions.set(session.id, session);
    const rgPath = findRipgrep();
    session.engine = rgPath ? 'ripgrep' : 'node';
    if (rgPath) {
      runRipgrepSearch(rgPath, session);
    } else {
      runAsyncWalkSearch(session);
    }
    await waitForSearchData(session, 0, waitMs);
    const slice = session.matches.slice(0, pageLimit);
    return text({
      action: 'start_search',
      sessionId: session.id,
      engine: session.engine,
      path: root,
      status: session.status,
      matches: slice,
      cursor: 0,
      nextCursor: slice.length,
      totalMatches: session.matches.length,
      hasMore: session.status === 'running' || slice.length < session.matches.length,
      scannedFiles: session.scannedFiles,
      filesDiscovered: session.filesDiscovered,
      skipped
    });
  };

  const getMoreSearchResults = async args => {
    const session = searchSessions.get(args.sessionId);
    if (!session) throw Error('[NOT_FOUND] Unknown or expired search session.');
    const cursor = Number.isInteger(args.cursor) && args.cursor >= 0 ? args.cursor : 0;
    const maxResults = Number.isInteger(args.maxResults) ? Math.max(1, Math.min(500, args.maxResults)) : 100;
    const waitMs = Number.isInteger(args.waitMs) ? Math.max(0, Math.min(5000, args.waitMs)) : 350;
    await waitForSearchData(session, cursor, waitMs);
    const slice = session.matches.slice(cursor, cursor + maxResults);
    const nextCursor = cursor + slice.length;
    return text({
      action: 'get_more_search_results',
      sessionId: session.id,
      engine: session.engine,
      status: session.status,
      matches: slice,
      cursor,
      nextCursor,
      totalMatches: session.matches.length,
      hasMore: session.status === 'running' || nextCursor < session.matches.length,
      scannedFiles: session.scannedFiles,
      error: session.error
    });
  };

  const stopSearch = async args => {
    const session = searchSessions.get(args.sessionId);
    if (!session) throw Error('[NOT_FOUND] Unknown or expired search session.');
    session.cancelled = true;
    if (session.status === 'running') {
      session.status = 'stopped';
      session.endedAt = new Date().toISOString();
    }
    if (session.child) {
      try { session.child.kill('SIGTERM'); } catch {}
    }
    notifySearch(session);
    return text({
      action: 'stop_search',
      sessionId: session.id,
      status: session.status,
      totalMatches: session.matches.length,
      scannedFiles: session.scannedFiles
    });
  };

  const listSearches = async () =>
    text({
      action: 'list_searches',
      sessions: [...searchSessions.values()].map(s => ({
        sessionId: s.id,
        path: s.path,
        query: s.query,
        engine: s.engine,
        status: s.status,
        totalMatches: s.matches.length,
        scannedFiles: s.scannedFiles,
        startedAt: s.startedAt,
        endedAt: s.endedAt
      }))
    });

  const execute = async args => {
    const action = typeof args?.action === 'string' ? args.action : '';
    if (action === 'search') return search(args);
    if (action === 'start_search') return startSearch(args);
    if (action === 'get_more_search_results') return getMoreSearchResults(args);
    if (action === 'stop_search') return stopSearch(args);
    if (action === 'list_searches') return listSearches();
    if (action === 'stat') return stat(args);
    if (action === 'read_binary') return readBinary(args);
    if (action === 'edit') return edit(args);
    if (action === 'edit_block') return editBlock(args);
    if (action === 'apply_patch') return applyPatch(args);
    if (action === 'copy') return transfer(args, 'copy');
    if (action === 'move') return transfer(args, 'move');
    if (action === 'write_binary') return writeBinary(args);
    throw Error('Unsupported mac_files action.');
  };

  return {execute};
}
