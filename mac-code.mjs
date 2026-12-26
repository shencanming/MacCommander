import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import os from 'node:os';
import {canonicalPath as canonicalSync, within} from './mac-sandbox.mjs';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.venv', 'venv', '__pycache__', '.next', 'target', '.cache']);
const RG_CANDIDATES = [path.join(os.homedir(), '.local/bin/rg'), '/opt/homebrew/bin/rg', '/usr/local/bin/rg', '/usr/bin/rg'];
const findRipgrep = () => RG_CANDIDATES.find(p => { try { fsSync.accessSync(p, fsSync.constants.X_OK); return true; } catch { return false; } }) || null;

function runCmd(exe, args, {timeoutMs = 15000} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(Error(`Command timed out: ${exe}`));
    }, timeoutMs);
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => { clearTimeout(timer); resolve({exitCode: code, stdout, stderr}); });
  });
}

async function extractPythonSymbols(filePath) {
  const py = `
import ast, json, sys
src = open(sys.argv[1], 'r', encoding='utf-8').read()
lines = src.splitlines()
tree = ast.parse(src, filename=sys.argv[1])
out = []
def visit(node, parent=None):
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            kind = 'class' if isinstance(child, ast.ClassDef) else ('method' if parent else 'function')
            full = f"{parent}.{child.name}" if parent else child.name
            start = child.lineno
            if getattr(child, 'decorator_list', None):
                start = min(start, min(d.lineno for d in child.decorator_list))
            end = getattr(child, 'end_lineno', child.lineno)
            sig = lines[child.lineno - 1].strip() if 1 <= child.lineno <= len(lines) else ''
            out.append({"name": child.name, "fullName": full, "kind": kind, "startLine": start, "endLine": end, "signature": sig[:200]})
            visit(child, full)
visit(tree)
print(json.dumps(out))
`;
  const res = await runCmd('/usr/bin/python3', ['-c', py, filePath]);
  if (res.exitCode !== 0) throw Error((res.stderr || 'Python AST parse failed').trim());
  return JSON.parse(res.stdout);
}

function findMatchingBraceEnd(lines, startIdx, startCol = 0, ext = '') {
  let depth = 0;
  let seenOpen = false;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inBlockComment = false;
  const isRust = ext === '.rs';

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    for (let j = i === startIdx ? startCol : 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1];
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; j++; }
        continue;
      }
      if (!inSingle && !inDouble && !inTemplate) {
        if (ch === '/' && next === '/') break;
        if (ch === '/' && next === '*') { inBlockComment = true; j++; continue; }
      }
      if (ch === '\\' && (inSingle || inDouble || inTemplate)) { j++; continue; }
      if (!inDouble && !inTemplate && ch === "'") {
        // In Rust, lifetimes like &'a or <'a> use bare single quotes.
        if (isRust && !inSingle) {
          const isCharLiteral = (next === '\\' && line[j + 3] === "'") || (next !== undefined && line[j + 2] === "'");
          if (!isCharLiteral) continue;
        }
        inSingle = !inSingle;
        continue;
      }
      if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
      if (!inSingle && !inDouble && ch === '`') { inTemplate = !inTemplate; continue; }
      if (inSingle || inDouble || inTemplate) continue;
      if (ch === '{') { depth++; seenOpen = true; }
      else if (ch === '}') {
        depth--;
        if (seenOpen && depth <= 0) return i + 1;
      }
    }
    if (!seenOpen && i > startIdx + 6) return startIdx + 1;
  }
  return startIdx + 1;
}

function extractBraceLangSymbols(content, ext) {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const symbols = [];
  if (ext === '.md' || ext === '.markdown') {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(#{1,6})\s+(.+?)\s*$/);
      if (m) {
        symbols.push({
          name: m[2],
          fullName: m[2],
          kind: `h${m[1].length}`,
          startLine: i + 1,
          endLine: i + 1,
          signature: lines[i].slice(0, 200)
        });
      }
    }
    return symbols;
  }

  const methodIdent = ext === '.swift' ? '[a-z_$][A-Za-z0-9_$]*' : '[A-Za-z_$][A-Za-z0-9_$]*';
  const patterns = [
    {kind: 'class', isContainer: true, re: /^\s*(?:export\s+(?:default\s+)?)?(?:(?:abstract|public|private|fileprivate|internal|protected|static|final|open|sealed|pub(?:\([^)]*\))?)\s+)*(?:class|struct|enum|protocol|interface|trait|actor|extension|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)/},
    {kind: 'class', isContainer: true, re: /^\s*impl(?:<(?:[^<>]|<[^<>]*>)*>)?\s+(?:.*?\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/},
    {kind: 'function', re: /^\s*(?:export\s+(?:default\s+)?)?(?:(?:public|private|fileprivate|internal|protected|static|override|mutating|nonmutating|final|open|pub(?:\([^)]*\))?|async)\s+)*(?:function\*?|func|fn|def)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*[<(]/},
    {kind: 'method', re: /^\s+(?:(?:public|private|fileprivate|internal|protected|static|override|required|convenience|async)\s+)*(init[?!]?)\s*[<(]/},
    {kind: 'function', isArrow: true, re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/},
    {kind: 'type', re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*[<=]/},
    {kind: 'method', re: new RegExp(`^(?:\\t|[ ]{2,})(?:(?:public|private|protected|static|override|async|get|set)\\s+)*(${methodIdent})(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?:(?::|->)\\s*[^{=]+)?\\{`)}
  ];
  const controlKeywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'try', 'do', 'guard', 'defer', 'repeat', 'match', 'foreach', 'using', 'unsafe', 'synchronized']);
  const scopeStack = [];
  let inBlockComment = false;
  let inTemplate = false;

  const updateLineState = raw => {
    let inSingle = false;
    let inDouble = false;
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      const next = raw[j + 1];
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; j++; }
        continue;
      }
      if (!inSingle && !inDouble && !inTemplate) {
        if (ch === '/' && next === '/') break;
        if (ch === '/' && next === '*') { inBlockComment = true; j++; continue; }
      }
      if (ch === '\\' && (inSingle || inDouble || inTemplate)) { j++; continue; }
      if (!inDouble && !inTemplate && ch === "'") {
        if (ext === '.rs' && !inSingle) {
          const isCharLiteral = (next === '\\' && raw[j + 3] === "'") || (next !== undefined && raw[j + 2] === "'");
          if (!isCharLiteral) continue;
        }
        inSingle = !inSingle;
        continue;
      }
      if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
      if (!inSingle && !inDouble && ch === '`') { inTemplate = !inTemplate; continue; }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const startedInCommentOrTemplate = inBlockComment || inTemplate;
    if (startedInCommentOrTemplate) {
      updateLineState(line);
      continue;
    }
    if (!line.trim() || line.trim().startsWith('//') || line.trim().startsWith('*')) {
      updateLineState(line);
      continue;
    }
    const lineNum = i + 1;
    while (scopeStack.length && scopeStack[scopeStack.length - 1].endLine < lineNum) {
      scopeStack.pop();
    }
    for (const {kind, isContainer, isArrow, re} of patterns) {
      const m = line.match(re);
      if (!m) continue;
      const name = m[1];
      if (controlKeywords.has(name)) break;
      let startCol;
      if (isContainer) {
        startCol = (m.index || 0) + m[0].length;
      } else if (isArrow) {
        const eqIdx = line.indexOf('=>', (m.index || 0) + name.length);
        startCol = eqIdx >= 0 ? eqIdx + 2 : 0;
      } else {
        const openIdx = line.indexOf('(', (m.index || 0) + name.length);
        let pDepth = 0;
        let closeIdx = -1;
        if (openIdx >= 0) {
          for (let k = openIdx; k < line.length; k++) {
            if (line[k] === '(') pDepth++;
            else if (line[k] === ')') {
              pDepth--;
              if (pDepth === 0) { closeIdx = k; break; }
            }
          }
        }
        startCol = closeIdx >= 0 ? closeIdx + 1 : 0;
        // Skip inline TS return type object literal `{ a: number }` when another `{` follows on the same line
        if (startCol > 0) {
          const tail = line.slice(startCol);
          const firstBrace = tail.indexOf('{');
          const lastBrace = tail.lastIndexOf('{');
          if (firstBrace >= 0 && lastBrace > firstBrace && /^\s*:\s*/.test(tail.slice(0, firstBrace))) {
            startCol += lastBrace;
          }
        }
      }
      const noBraceArrow = isArrow && !line.slice(startCol).includes('{');
      const endLine = (kind === 'type' && !line.includes('{')) || noBraceArrow
        ? lineNum
        : findMatchingBraceEnd(lines, i, startCol, ext);
      const fullName = scopeStack.length ? `${scopeStack[scopeStack.length - 1].fullName}.${name}` : name;
      const effectiveKind = kind === 'function' && scopeStack.length ? 'method' : kind;
      symbols.push({
        name,
        fullName,
        kind: effectiveKind,
        startLine: lineNum,
        endLine,
        signature: line.trim().slice(0, 200)
      });
      if (isContainer && endLine > lineNum) {
        scopeStack.push({fullName, startLine: lineNum, endLine});
      }
      break;
    }
    updateLineState(line);
  }
  return symbols;
}

async function extractSymbols(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.py') {
    try { return await extractPythonSymbols(filePath); } catch {}
  }
  const content = await fs.readFile(filePath, 'utf8');
  return extractBraceLangSymbols(content, ext);
}

async function walkCodeFiles(root, maxFiles = 2000, isPathReadDenied = async () => false) {
  const results = [];
  const exts = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.swift', '.rs', '.go', '.java', '.kt', '.c', '.cpp', '.h', '.hpp', '.md']);
  const stack = [root];
  while (stack.length && results.length < maxFiles) {
    const dir = stack.pop();
    if (await isPathReadDenied(dir)) continue;
    let entries;
    try { entries = await fs.readdir(dir, {withFileTypes: true}); } catch { continue; }
    for (const e of entries) {
      if (results.length >= maxFiles) break;
      if (e.name.startsWith('.') && e.name !== '.') continue;
      const full = path.join(dir, e.name);
      if (await isPathReadDenied(full)) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(full);
      } else if (e.isFile() && exts.has(path.extname(e.name).toLowerCase())) {
        results.push(full);
      }
    }
  }
  return results;
}

export function createMacCodeService({
  backupDir,
  resolveExistingPath,
  resolveWritePath,
  isPathReadDenied = async () => false,
  getDenyReadRoots = () => [],
  withPathLock = (_paths, fn) => fn()
}) {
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
  const symbolsOverview = async ({path: targetPath, paths: targetPaths}) => {
    if (Array.isArray(targetPaths) && targetPaths.length > 0) {
      const list = targetPaths.slice(0, 40);
      const files = await Promise.all(list.map(async (p) => {
        try {
          if (typeof p !== 'string' || !p.trim()) return {path: String(p || ''), error: 'Invalid path.'};
          const resolved = await resolveExistingPath(p);
          const stat = await fs.stat(resolved);
          if (!stat.isFile()) return {path: resolved, error: 'Not a file.'};
          const symbols = await extractSymbols(resolved);
          return {path: resolved, count: symbols.length, symbols};
        } catch (err) {
          return {path: String(p || ''), error: err?.message || String(err)};
        }
      }));
      const totalSymbols = files.reduce((acc, item) => acc + (item.count || 0), 0);
      return {count: files.length, totalSymbols, files};
    }
    if (!targetPath) throw Error('path or paths is required.');
    const resolved = await resolveExistingPath(targetPath);
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw Error('symbols_overview expects a file path (or pass paths array).');
    const symbols = await extractSymbols(resolved);
    return {path: resolved, count: symbols.length, symbols};
  };

  const findSymbol = async ({path: targetPath, name, kind = '', exact = false, maxResults = 100}) => {
    if (!targetPath) throw Error('path is required.');
    if (typeof name !== 'string' || !name.trim()) throw Error('name is required.');
    const resolved = await resolveExistingPath(targetPath);
    const stat = await fs.stat(resolved);
    const files = stat.isFile() ? [resolved] : await walkCodeFiles(resolved, 2000, isPathReadDenied);
    const needle = name.trim().toLowerCase();
    const matches = [];
    for (const file of files) {
      if (matches.length >= maxResults) break;
      let symbols;
      try { symbols = await extractSymbols(file); } catch { continue; }
      for (const sym of symbols) {
        if (kind && sym.kind !== kind) continue;
        const symName = sym.name.toLowerCase();
        const fullName = sym.fullName.toLowerCase();
        const hit = exact ? (symName === needle || fullName === needle) : (symName.includes(needle) || fullName.includes(needle));
        if (hit) {
          matches.push({path: file, ...sym});
          if (matches.length >= maxResults) break;
        }
      }
    }
    return {root: resolved, query: name, count: matches.length, matches};
  };

  const findReferences = async ({path: targetPath, name, maxResults = 150}) => {
    if (!targetPath) throw Error('path is required.');
    if (typeof name !== 'string' || !name.trim()) throw Error('name is required.');
    const resolved = await resolveExistingPath(targetPath);
    const symbol = name.trim();
    const rgPath = findRipgrep();
    if (rgPath) {
      const {globs: denyGlobs, isDeniedSync} = buildDenyReadHelpers(resolved);
      const rgArgs = ['--json', '--word-regexp', '--fixed-strings', '--no-messages'];
      for (const dir of SKIP_DIRS) rgArgs.push('--glob', `!${dir}/**`);
      if (denyGlobs.length) rgArgs.push(...denyGlobs);
      rgArgs.push('--', symbol, resolved);
      const res = await runCmd(rgPath, rgArgs, {timeoutMs: 15000});
      if (res.exitCode === 0 || res.exitCode === 1) {
        const matches = [];
        for (const line of res.stdout.split('\n')) {
          if (!line) continue;
          let evt;
          try { evt = JSON.parse(line); } catch { continue; }
          if (evt.type !== 'match') continue;
          const filePath = evt.data?.path?.text;
          if (filePath && isDeniedSync(filePath)) continue;
          const lineNum = evt.data?.line_number;
          const col = (evt.data?.submatches?.[0]?.start ?? 0) + 1;
          const preview = String(evt.data?.lines?.text || '').trim().slice(0, 240);
          if (filePath && lineNum) {
            matches.push({path: filePath, line: lineNum, column: col, preview});
            if (matches.length >= maxResults) break;
          }
        }
        return {root: resolved, symbol, engine: 'ripgrep', count: matches.length, matches};
      }
    }
    const stat = await fs.stat(resolved);
    const files = stat.isFile() ? [resolved] : await walkCodeFiles(resolved, 2000, isPathReadDenied);
    const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, ch => "\\" + ch);
    const re = new RegExp(`\\b${escaped}\\b`, 'g');
    const matches = [];
    for (const file of files) {
      if (matches.length >= maxResults) break;
      let content;
      try { content = await fs.readFile(file, 'utf8'); } catch { continue; }
      if (!content.includes(symbol)) continue;
      const lines = content.replace(/\r\n?/g, '\n').split('\n');
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        const m = re.exec(lines[i]);
        if (m) {
          matches.push({path: file, line: i + 1, column: m.index + 1, preview: lines[i].trim().slice(0, 240)});
          if (matches.length >= maxResults) break;
        }
      }
    }
    return {root: resolved, symbol, engine: 'node', count: matches.length, matches};
  };

  const mutateSymbol = async ({path: targetPath, name, mode, code, expectedSha256 = null, dryRun = false}) => {
    if (!targetPath) throw Error('path is required.');
    if (typeof name !== 'string' || !name.trim()) throw Error('name is required.');
    if (typeof code !== 'string') throw Error('code must be a string.');
    const readResolved = await resolveExistingPath(targetPath);
    const lstat = await fs.lstat(targetPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw Error('Refusing to mutate a symlink or non-regular file.');
    }
    const resolved = await resolveWritePath(targetPath);
    if (path.resolve(resolved) !== path.resolve(readResolved)) {
      throw Error('Resolved read and write paths differ.');
    }
    return withPathLock([resolved], async () => {
    const original = await fs.readFile(resolved, 'utf8');
    const beforeHash = sha256(original);
    if (expectedSha256 && beforeHash !== expectedSha256) {
      throw Error(`SHA256 mismatch: expected ${expectedSha256}, got ${beforeHash}.`);
    }
    const symbols = await extractSymbols(resolved);
    const target = name.trim();
    let matches = symbols.filter(s => s.fullName === target);
    if (!matches.length) matches = symbols.filter(s => s.name === target);
    if (!matches.length) throw Error(`Symbol "${name}" not found in ${resolved}.`);
    if (matches.length > 1) {
      const counts = new Map();
      for (const m of matches) counts.set(m.fullName, (counts.get(m.fullName) || 0) + 1);
      const candidates = matches.map(m => (counts.get(m.fullName) > 1 ? `${m.fullName}@L${m.startLine}` : m.fullName)).join(', ');
      throw Error(`Multiple symbols named "${name}" found (lines ${matches.map(m => m.startLine).join(', ')}); use fullName (${candidates}) or mac_files edit.`);
    }
    const sym = matches[0];
    const hadTrailingNewline = original.endsWith('\n');
    const lines = original.replace(/\r\n?/g, '\n').split('\n');
    if (hadTrailingNewline) lines.pop();
    const newLines = code.replace(/\r\n?/g, '\n').split('\n');
    if (mode === 'replace') {
      lines.splice(sym.startLine - 1, sym.endLine - sym.startLine + 1, ...newLines);
    } else if (mode === 'insert_before') {
      lines.splice(sym.startLine - 1, 0, ...newLines);
    } else if (mode === 'insert_after') {
      lines.splice(sym.endLine, 0, ...newLines);
    }
    const updated = lines.join('\n') + (hadTrailingNewline ? '\n' : '');
    const afterHash = sha256(updated);
    if (dryRun) {
      return {path: resolved, action: mode, symbol: sym, dryRun: true, beforeSha256: beforeHash, afterSha256: afterHash};
    }
    await fs.mkdir(backupDir, {recursive: true, mode: 0o700});
    const backup = path.join(backupDir, randomUUID());
    await fs.copyFile(resolved, backup);
    await fs.chmod(backup, 0o600);
    const stage = path.join(path.dirname(resolved), '.private-mcp-' + randomUUID());
    try {
      await fs.writeFile(stage, updated, {encoding: 'utf8', mode: 0o600, flag: 'wx'});
      await fs.rename(stage, resolved);
    } finally {
      await fs.unlink(stage).catch(() => {});
    }
    return {
      path: resolved,
      action: mode,
      symbol: sym,
      dryRun: false,
      beforeSha256: beforeHash,
      afterSha256: afterHash,
      bytes: Buffer.byteLength(updated),
      backup
    };
    });
  };

  const execute = async (args = {}) => {
    const action = typeof args.action === 'string' ? args.action : '';
    if (action === 'symbols_overview') return symbolsOverview(args);
    if (action === 'find_symbol') return findSymbol(args);
    if (action === 'find_references') return findReferences(args);
    if (action === 'replace_symbol') return mutateSymbol({...args, mode: 'replace'});
    if (action === 'insert_before_symbol') return mutateSymbol({...args, mode: 'insert_before'});
    if (action === 'insert_after_symbol') return mutateSymbol({...args, mode: 'insert_after'});
    throw Error('Unsupported mac_code action.');
  };

  return {execute};
}
