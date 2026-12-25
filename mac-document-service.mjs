import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_PREVIEW_CHARS = 200000;

const textResult = value => ({
  content: [{type: 'text', text: JSON.stringify(value)}]
});
const sha256 = value => createHash('sha256').update(value).digest('hex');
const normalize = value => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : value);
const escapeHtml = value =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
const formatOf = (file, explicit) => {
  const requested = typeof explicit === 'string' ? explicit.toLowerCase().replace(/^\./, '') : '';
  if (requested) return requested === 'md' ? 'markdown' : requested;
  const extension = path.extname(file).toLowerCase().replace(/^\./, '');
  if (extension === 'md' || extension === 'markdown') return 'markdown';
  return extension || 'text';
};

function markdownToHtml(markdown) {
  const lines = normalize(markdown).split('\n');
  const output = [];
  let paragraph = [];
  let listType = null;
  let inCode = false;
  const flushParagraph = () => {
    if (!paragraph.length) return;
    output.push(`<p>${paragraph.join('<br>')}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (listType) {
      output.push(`</${listType}>`);
      listType = null;
    }
  };
  const inline = value => {
    let result = escapeHtml(value);
    result = result.replace(/`([^`]+)`/g, '<code>$1</code>');
    result = result.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    result = result.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    result = result.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
    return result;
  };
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    if (/^```/.test(line)) {
      flushParagraph();
      closeList();
      output.push(inCode ? '</code></pre>' : '<pre><code>');
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      output.push(escapeHtml(rawLine));
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushParagraph();
      closeList();
      const level = heading[1].length;
      output.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    const list = line.match(/^\s*[-*]\s+(.+)$/);
    if (list) {
      flushParagraph();
      if (listType !== 'ul') {
        closeList();
        listType = 'ul';
        output.push('<ul>');
      }
      output.push(`<li>${inline(list[1])}</li>`);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      closeList();
      continue;
    }
    closeList();
    paragraph.push(inline(line));
  }
  flushParagraph();
  closeList();
  if (inCode) output.push('</code></pre>');
  return output.join('\n');
}

function htmlDocument(title, body) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light;font-family:ui-sans-serif,system-ui,-apple-system,"PingFang SC",sans-serif}
body{margin:0;background:#f5f1e8;color:#20201d}
main{max-width:920px;margin:0 auto;padding:48px 24px}
article{background:#fffdf8;border:1px solid #d8d0c0;border-radius:18px;padding:32px;box-shadow:0 18px 60px #8b7e661f}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f0ece3;padding:18px;border-radius:12px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
a{color:#8a4d18}
</style>
</head>
<body><main><article><h1>${escapeHtml(title)}</h1>${body}</article></main></body>
</html>`;
}

async function readLimited(file, limit = MAX_TEXT_BYTES) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Error('Expected a regular file.');
    if (stat.size > limit) throw Error('Document exceeds the text limit.');
    const buffer = Buffer.alloc(stat.size);
    const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function atomicWrite(target, buffer, mode) {
  const stage = path.join(path.dirname(target), '.private-mcp-doc-' + randomUUID());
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

function rowsToText(rows) {
  return rows
    .map(row => (Array.isArray(row) ? row : []).map(value => value == null ? '' : String(value)).join('\t'))
    .join('\n');
}

export function createMacDocumentService({
  backupDir,
  resolveExistingPath,
  resolveWritePath,
  run,
  python = 'python3',
  helperPath,
  converter = 'textutil'
} = {}) {
  if (typeof resolveExistingPath !== 'function' || typeof resolveWritePath !== 'function') {
    throw Error('Document service requires path resolvers.');
  }
  if (typeof run !== 'function') throw Error('Document service requires a command runner.');
  if (typeof helperPath !== 'string' || !helperPath) {
    throw Error('Document service requires a document helper path.');
  }

  const runChecked = async (exe, args, options = {}) => {
    const result = await run(exe, args, {timeoutMs: 60000, ...options});
    if (result.exitCode !== 0) {
      throw Error(
        (result.stderr || result.stdout || 'Document command failed.').trim().slice(0, 1000)
      );
    }
    return result;
  };

  const backupExisting = async target => {
    let stat;
    try {
      stat = await fs.lstat(target);
    } catch (error) {
      if (error.code === 'ENOENT') return {backup: null, mode: 0o600};
      throw error;
    }
    if (!stat.isFile()) throw Error('Refusing to overwrite a symlink or non-regular file.');
    await fs.mkdir(backupDir, {recursive: true, mode: 0o700});
    const backup = path.join(backupDir, randomUUID());
    await fs.copyFile(target, backup);
    await fs.chmod(backup, 0o600);
    return {backup, mode: stat.mode & 0o777};
  };

  const extract = async args => {
    const target = await resolveExistingPath(args.path);
    const format = formatOf(target, args.format);
    let text;
    let rows = null;
    if (['text', 'txt', 'markdown', 'md', 'csv', 'tsv', 'json', 'html', 'htm'].includes(format)) {
      text = (await readLimited(target)).toString('utf8');
      if (format === 'html' || format === 'htm') {
        text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      }
    } else if (['docx', 'doc', 'rtf', 'odt', 'webarchive'].includes(format)) {
      const result = await runChecked(converter, ['-convert', 'txt', '-stdout', target]);
      text = result.stdout;
    } else if (format === 'pdf') {
      const result = await runChecked(python, [helperPath, 'pdf-extract', target]);
      const parsed = JSON.parse(result.stdout);
      text = parsed.text;
    } else if (format === 'xlsx') {
      const result = await runChecked(python, [helperPath, 'xlsx-extract', target]);
      const parsed = JSON.parse(result.stdout);
      rows = parsed.rows;
      text = rowsToText(rows);
    } else {
      throw Error('Unsupported document format: ' + format);
    }
    const limited = text.slice(0, MAX_PREVIEW_CHARS);
    return textResult({
      action: 'extract',
      path: target,
      format,
      text: limited,
      truncated: text.length > limited.length,
      ...(rows ? {rows} : {})
    });
  };

  const preview = async args => {
    const target = await resolveExistingPath(args.path);
    const format = formatOf(target, args.format);
    const extracted = JSON.parse((await extract({path: target, format})).content[0].text);
    const title = typeof args.title === 'string' && args.title.trim()
      ? args.title.trim().slice(0, 200)
      : path.basename(target);
    const body =
      format === 'markdown' || format === 'md'
        ? markdownToHtml(extracted.text)
        : `<pre>${escapeHtml(extracted.text)}</pre>`;
    return textResult({
      action: 'preview',
      path: target,
      format,
      title,
      text: extracted.text,
      truncated: extracted.truncated,
      previewHtml: htmlDocument(title, body)
    });
  };

  const create = async args => {
    const target = await resolveWritePath(args.path);
    const format = formatOf(target, args.format);
    const text = typeof args.text === 'string' ? args.text : '';
    const rows = Array.isArray(args.rows) ? args.rows : null;
    const backup = await backupExisting(target);
    const mode = backup.mode;
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'private-mcp-doc-'));
    try {
      if (['text', 'txt', 'markdown', 'md', 'csv', 'tsv', 'json', 'html', 'htm'].includes(format)) {
        await atomicWrite(target, Buffer.from(text, 'utf8'), mode);
      } else if (format === 'docx' || format === 'rtf' || format === 'odt') {
        const source = path.join(tempDir, 'source.txt');
        const output = path.join(tempDir, 'output.' + format);
        await fs.writeFile(source, text, {encoding: 'utf8', mode: 0o600});
        await runChecked(converter, ['-convert', format, '-output', output, source]);
        await atomicWrite(target, await fs.readFile(output), mode);
      } else if (format === 'pdf') {
        const source = path.join(tempDir, 'source.txt');
        const output = path.join(tempDir, 'output.pdf');
        await fs.writeFile(source, text, {encoding: 'utf8', mode: 0o600});
        await runChecked('/bin/zsh', [
          '-lc',
          'cupsfilter -m application/pdf "$1" > "$2"',
          '--',
          source,
          output
        ]);
        await atomicWrite(target, await fs.readFile(output), mode);
      } else if (format === 'xlsx') {
        if (!rows || !rows.length) throw Error('xlsx create requires a non-empty rows array.');
        const payload = path.join(tempDir, 'rows.json');
        const output = path.join(tempDir, 'output.xlsx');
        await fs.writeFile(
          payload,
          JSON.stringify({rows, sheetName: args.sheetName || 'Sheet1'}),
          {encoding: 'utf8', mode: 0o600}
        );
        await runChecked('/bin/zsh', [
          '-lc',
          `${python} "$1" xlsx-create "$2" < "$3"`,
          '--',
          helperPath,
          output,
          payload
        ]);
        await atomicWrite(target, await fs.readFile(output), mode);
      } else {
        throw Error('Unsupported document format: ' + format);
      }
    } finally {
      await fs.rm(tempDir, {recursive: true, force: true});
    }
    return textResult({
      action: 'create',
      path: target,
      format,
      bytes: (await fs.stat(target)).size,
      backup: backup.backup
    });
  };

  const convert = async args => {
    const target = await resolveExistingPath(args.path);
    const outputPath = await resolveWritePath(args.outputPath || args.path);
    const format = formatOf(outputPath, args.format);
    const backup = await backupExisting(outputPath);
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'private-mcp-convert-'));
    try {
      if (['docx', 'doc', 'rtf', 'odt', 'html', 'txt'].includes(format)) {
        const output = path.join(tempDir, 'output.' + format);
        await runChecked(converter, ['-convert', format, '-output', output, target]);
        await atomicWrite(outputPath, await fs.readFile(output), backup.mode);
      } else {
        throw Error('Conversion to ' + format + ' is not supported.');
      }
    } finally {
      await fs.rm(tempDir, {recursive: true, force: true});
    }
    return textResult({
      action: 'convert',
      path: target,
      outputPath,
      format,
      bytes: (await fs.stat(outputPath)).size,
      backup: backup.backup
    });
  };

  const markdownEdit = async args => {
    const target = await resolveExistingPath(args.path);
    const writeTarget = await resolveWritePath(args.path);
    if (path.resolve(target) !== path.resolve(writeTarget)) {
      throw Error('Resolved read and write paths differ.');
    }
    const before = await readLimited(target);
    const beforeSha256 = sha256(before);
    if (args.expectedSha256 && args.expectedSha256 !== beforeSha256) {
      throw Error('expectedSha256 does not match the current file.');
    }
    let content = normalize(new TextDecoder('utf-8', {fatal: true}).decode(before));
    const edits = Array.isArray(args.edits) ? args.edits : [];
    if (!edits.length || edits.length > 32) throw Error('markdown_edit requires 1 to 32 edits.');
    let replacements = 0;
    for (const item of edits) {
      if (!item || typeof item.find !== 'string' || !item.find || typeof item.replace !== 'string') {
        throw Error('Each edit requires non-empty find and replace strings.');
      }
      const find = normalize(item.find);
      const replace = normalize(item.replace);
      const count = content.split(find).length - 1;
      if (count === 0 || (item.all !== true && count !== 1)) {
        throw Error('Edit target must occur exactly once unless all is true.');
      }
      content = item.all === true ? content.split(find).join(replace) : content.replace(find, replace);
      replacements += count;
    }
    const after = Buffer.from(content, 'utf8');
    const afterSha256 = sha256(after);
    if (args.dryRun === true) {
      return textResult({
        action: 'markdown_edit',
        path: target,
        dryRun: true,
        changed: beforeSha256 !== afterSha256,
        replacements,
        beforeSha256,
        afterSha256,
        previewHtml: htmlDocument(path.basename(target), markdownToHtml(content))
      });
    }
    const backup = await backupExisting(target);
    await atomicWrite(target, after, backup.mode);
    return textResult({
      action: 'markdown_edit',
      path: target,
      dryRun: false,
      changed: beforeSha256 !== afterSha256,
      replacements,
      beforeSha256,
      afterSha256,
      bytes: after.length,
      backup: backup.backup,
      previewHtml: htmlDocument(path.basename(target), markdownToHtml(content))
    });
  };

  const execute = async args => {
    const action = typeof args?.action === 'string' ? args.action : '';
    if (action === 'extract') return extract(args);
    if (action === 'preview') return preview(args);
    if (action === 'create') return create(args);
    if (action === 'convert') return convert(args);
    if (action === 'markdown_edit') return markdownEdit(args);
    throw Error('Unsupported document action.');
  };

  return {execute};
}
