import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AX_ACTION_BIN = process.env.PRIVATE_MCP_AX_ACTION_BIN || path.join(__dirname, 'vendor', 'ax-action');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clamp = (v, lo, hi, fb) => Math.max(lo, Math.min(Number.isFinite(Number(v)) ? Number(v) : fb, hi));

function runCmd(exe, args, {input = null, timeoutMs = 15000} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      stdio: [input !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: {...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8'}
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(Error(`Command timed out: ${exe}`));
    }, timeoutMs);
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({exitCode: code, stdout, stderr});
    });
    if (input !== null) {
      child.stdin.write(input);
      child.stdin.end();
    }
  });
}

async function runJxa(script, timeoutMs = 15000) {
  const res = await runCmd('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {timeoutMs});
  if (res.exitCode !== 0) {
    throw Error((res.stderr || res.stdout || 'osascript failed').trim());
  }
  const out = res.stdout.trim();
  if (!out) return {};
  try { return JSON.parse(out); } catch { return {output: out}; }
}

function extractFrame(node) {
  const f = node?.frame || node?.bounds || node?.rect;
  if (!f || typeof f !== 'object') return null;
  const x = Number(f.x);
  const y = Number(f.y);
  const width = Number(f.width ?? f.w);
  const height = Number(f.height ?? f.h);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return {x, y, width, height};
}

export function createMacDesktopService({helperPath, runHelper, axActionBin = AX_ACTION_BIN, callNative = null, runJxa: jxaRunner = runJxa}) {
  const snapshots = new Map();
  let lastSnapshotId = null;

  const execHelper = async (cmd, payload = {}, timeoutMs = 10000) => {
    if (typeof callNative === 'function') {
      const ipcRes = await callNative(cmd, payload, timeoutMs);
      if (ipcRes?.available) return ipcRes.result;
    }
    let timer;
    try {
      const r = await Promise.race([
        runHelper(helperPath, [cmd, JSON.stringify(payload)]),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(Error(`Desktop helper ${cmd} timed out after ${timeoutMs}ms`)), timeoutMs);
        })
      ]);
      if (r.exitCode !== 0) throw Error((r.stderr || r.stdout || `Desktop helper ${cmd} failed.`).trim());
      return JSON.parse(r.stdout);
    } catch (e) {
      if (e?.code === 'ENOENT') {
        const err = Error(`Optional macOS desktop helper binary was not found at "${helperPath}". Install "Private MCP Desktop.app" into your data directory and grant macOS Accessibility and Screen Recording permissions. See README.md for setup instructions.`);
        err.code = 'ENOENT';
        throw err;
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };

  // agent-desktop style AX snapshot with deterministic @s<id>:e<n> refs
  const snapshot = async ({app, windowId, windowTitle, pid, maxDepth = 10, maxNodes = 600, includeValues = true, interactiveOnly = true} = {}) => {
    const tree = await execHelper('ui_tree', {
      ...(app ? {app} : {}),
      ...(windowId !== undefined ? {windowId} : {}),
      ...(windowTitle ? {windowTitle} : {}),
      ...(pid !== undefined ? {pid} : {}),
      maxDepth: clamp(maxDepth, 1, 12, 10),
      maxNodes: clamp(maxNodes, 1, 2000, 600),
      includeValues: Boolean(includeValues)
    });
    const snapshotId = 's' + randomBytes(4).toString('hex');
    const refMap = new Map();
    const elements = [];
    let counter = 0;

    const interactiveRoles = new Set([
      'AXButton', 'AXTextField', 'AXTextArea', 'AXCheckBox', 'AXRadioButton',
      'AXPopUpButton', 'AXComboBox', 'AXMenuItem', 'AXMenuButton', 'AXLink',
      'AXTab', 'AXSlider', 'AXRow', 'AXOutlineRow', 'AXCell', 'AXIncrementor',
      'AXDisclosureTriangle', 'AXSwitch', 'AXSearchField', 'AXSegmentedControl'
    ]);

    // Track nearest AXTable bounds for Java Swing JTable rows whose AXPosition reports (0, 0)
    const tableStateByDepth = new Map();

    const visitNode = (node, depth = 0) => {
      if (!node || typeof node !== 'object') return;
      const role = String(node.role || '');
      const label = String(node.title || node.label || node.description || node.name || '').trim().slice(0, 200);
      const value = node.value !== undefined && node.value !== null ? String(node.value).slice(0, 200) : '';
      const actions = Array.isArray(node.actions) ? node.actions : [];
      let frame = extractFrame(node);
      const nodeDepth = Number.isFinite(Number(node.depth)) ? Number(node.depth) : depth;

      for (const d of Array.from(tableStateByDepth.keys())) {
        if (d >= nodeDepth) tableStateByDepth.delete(d);
      }
      if (role === 'AXTable' && frame && (frame.x !== 0 || frame.y !== 0)) {
        tableStateByDepth.set(nodeDepth, {frame, rowIndex: 0, lastRowFrame: null});
      } else if (role === 'AXRow' && frame && frame.x === 0 && frame.y === 0) {
        const parentTable = tableStateByDepth.get(nodeDepth - 1);
        if (parentTable) {
          const idx = parentTable.rowIndex++;
          const rowStep = frame.height + 2;
          frame = {
            x: parentTable.frame.x,
            y: parentTable.frame.y + idx * rowStep,
            width: Math.min(frame.width, parentTable.frame.width),
            height: frame.height
          };
          parentTable.lastRowFrame = frame;
        }
      } else if ((role === 'AXCell' || role === 'AXStaticText') && frame && frame.x === 0 && frame.y === 0) {
        const parentTable = tableStateByDepth.get(nodeDepth - 2) || tableStateByDepth.get(nodeDepth - 3);
        if (parentTable?.lastRowFrame) {
          frame = {...parentTable.lastRowFrame, width: Math.min(frame.width, parentTable.lastRowFrame.width)};
        }
      }

      const isInteractive = interactiveRoles.has(role) || actions.includes('AXPress') || actions.includes('AXConfirm');

      if ((!interactiveOnly || isInteractive || (label && frame)) && (label || value || isInteractive)) {
        counter += 1;
        const ref = `@${snapshotId}:e${counter}`;
        const item = {ref, role, depth: nodeDepth};
        if (node.subrole) item.subrole = String(node.subrole);
        if (node.identifier) item.identifier = String(node.identifier);
        if (label) item.label = label;
        if (value) item.value = value;
        if (actions.length) item.actions = actions;
        if (frame) item.frame = frame;
        elements.push(item);
        refMap.set(ref, item);
      }
    };

    const walkNested = (node, depth = 0) => {
      if (!node || typeof node !== 'object') return;
      visitNode(node, depth);
      const children = Array.isArray(node.children) ? node.children : [];
      for (const child of children) walkNested(child, depth + 1);
    };

    if (Array.isArray(tree.nodes)) {
      for (const node of tree.nodes) visitNode(node, Number(node?.depth) || 0);
    } else {
      const rootNode = tree.root || tree.tree || tree;
      if (Array.isArray(rootNode)) {
        for (const item of rootNode) walkNested(item, 0);
      } else {
        walkNested(rootNode, 0);
      }
    }

    const resolvedApp = app || tree.app || tree.window?.ownerName || null;
    const resolvedPid = pid ?? tree.pid ?? tree.window?.ownerPID ?? null;
    const resolvedWindowTitle = tree.window?.title || tree.windowTitle || windowTitle || null;

    snapshots.set(snapshotId, {
      createdAt: Date.now(),
      app: resolvedApp,
      pid: resolvedPid,
      windowTitle: resolvedWindowTitle,
      refMap
    });
    lastSnapshotId = snapshotId;
    if (snapshots.size > 10) {
      const oldest = snapshots.keys().next().value;
      snapshots.delete(oldest);
    }

    return {
      snapshotId,
      app: resolvedApp,
      pid: resolvedPid,
      windowTitle: resolvedWindowTitle,
      refCount: elements.length,
      elements
    };
  };

  const resolveRef = ref => {
    const key = String(ref || '').trim();
    const match = key.match(/^@(s[a-f0-9]+):e\d+$/);
    if (!match) {
      throw Error(`Invalid ref format "${key}". Expected @s<snapshotId>:e<n> from mac_desktop snapshot.`);
    }
    const snap = snapshots.get(match[1]);
    if (!snap) throw Error(`STALE_REF: Snapshot ${match[1]} expired. Take a fresh mac_desktop snapshot.`);
    const item = snap.refMap.get(key);
    if (!item) throw Error(`STALE_REF: Ref ${key} not found in snapshot ${match[1]}.`);
    if (!item.frame) throw Error(`Element ${key} (${item.role}) has no screen frame coordinates.`);
    return {item, snap};
  };

  const runAxHelper = async (payloadObj, timeoutMs = 15000) => {
    try {
      const res = await runCmd(axActionBin, [JSON.stringify(payloadObj)], {timeoutMs});
      const out = (res.stdout || '').trim();
      let parsed = null;
      try { parsed = out ? JSON.parse(out) : null; } catch {}
      if (res.exitCode === 0 && parsed?.ok) return parsed;
      return {ok: false, error: parsed?.error || (res.stderr || out || `ax-action exited ${res.exitCode}`).trim()};
    } catch (e) {
      if (e?.code === 'ENOENT') {
        return {
          ok: false,
          error: `Compiled ax-action binary not found at "${axActionBin}". Compile it first with: swiftc -O -framework Foundation -framework ApplicationServices -framework AppKit vendor/ax-action.swift -o vendor/ax-action`
        };
      }
      return {ok: false, error: e?.message || String(e)};
    }
  };

  const tryBackgroundAxAction = async ({app, pid = null, label = '', role, frame = null, actionName = 'AXPress', setValue = null}) => {
    if ((!app && !pid) || (!label && !frame)) return {ok: false, error: 'Missing app/pid or target label/frame'};
    return runAxHelper({
      mode: 'ax',
      pid: pid ? Number(pid) : null,
      app: app || null,
      label: label || null,
      role: role || null,
      frame: frame || null,
      actionName,
      setValue,
      scrollFirst: false
    }, 6000);
  };

  const clickRef = async ({ref, button = 'left', count = 1, mode = 'auto'}) => {
    const {item, snap} = resolveRef(ref);
    const x = Math.round(item.frame.x + item.frame.width / 2);
    const y = Math.round(item.frame.y + item.frame.height / 2);
    const safeButton = button === 'right' ? 'right' : 'left';
    const safeCount = clamp(count, 1, 2, 1);

    if (mode !== 'pointer' && (snap.app || snap.pid)) {
      const supportsAxPress = Array.isArray(item.actions) && item.actions.includes('AXPress');
      if (safeButton === 'left' && safeCount === 1 && supportsAxPress && (item.label || item.frame)) {
        const axRes = await tryBackgroundAxAction({
          app: snap.app,
          pid: snap.pid,
          label: item.label || '',
          role: item.role,
          frame: item.frame,
          actionName: 'AXPress'
        });
        if (axRes?.ok) {
          return {clicked: ref, method: axRes.method, background: true, role: item.role, label: item.label || '', dist: axRes.dist};
        }
      }
      // Fallback for Java Swing / Electron / double-click / right-click: process-scoped virtual CGEvent (zero physical cursor movement)
      const pidRes = await runAxHelper({
        mode: 'pid_click',
        pid: snap.pid ? Number(snap.pid) : null,
        app: snap.app || null,
        label: item.label || null,
        role: item.role || null,
        x,
        y,
        button: safeButton,
        count: safeCount
      }, 6000);
      if (pidRes?.ok) {
        return {clicked: ref, method: pidRes.method, background: true, role: item.role, label: item.label || '', x, y, count: safeCount, ...(pidRes.axInfo ? {axInfo: pidRes.axInfo} : {})};
      }
      if (mode === 'ax') throw Error(`Background click failed for ${ref} (${item.label || item.role}): ${pidRes?.error || 'unknown error'}`);
    }
    const res = await execHelper('click', {x, y, button: safeButton, count: safeCount});
    return {clicked: ref, method: 'pointer', background: false, role: item.role, label: item.label || '', x, y, ...res};
  };

  const typeRef = async ({ref, text, replace = false, mode = 'auto'}) => {
    if (typeof text !== 'string') throw Error('text must be a string.');
    const {item, snap} = resolveRef(ref);
    if (mode !== 'pointer' && (snap.app || snap.pid)) {
      if (replace && (item.label || item.frame)) {
        const axRes = await tryBackgroundAxAction({
          app: snap.app,
          pid: snap.pid,
          label: item.label || '',
          role: item.role,
          frame: item.frame,
          setValue: text
        });
        if (axRes?.ok) {
          return {ref, method: axRes.method, background: true, role: item.role, label: item.label || '', dist: axRes.dist};
        }
      }
      // Background virtual click + process-scoped NSEvent/SkyLight virtual typing in one activation lease
      const x = Math.round(item.frame.x + item.frame.width / 2);
      const y = Math.round(item.frame.y + item.frame.height / 2);
      let bgError = null;
      if (replace) {
        const clickRes = await runAxHelper({mode: 'pid_click', pid: snap.pid ? Number(snap.pid) : null, app: snap.app || null, x, y, button: 'left', count: 1}, 4000);
        if (!clickRes?.ok) {
          bgError = clickRes?.error || 'pid_click failed before replace';
        } else {
          await sleep(50);
          const selectRes = await runAxHelper({mode: 'pid_key', pid: snap.pid ? Number(snap.pid) : null, app: snap.app || null, keys: ['CMD', 'a']}, 3000);
          if (!selectRes?.ok) {
            bgError = selectRes?.error || 'pid_key CMD+a failed before replace';
          } else {
            await sleep(30);
            const delRes = await runAxHelper({mode: 'pid_key', pid: snap.pid ? Number(snap.pid) : null, app: snap.app || null, keys: ['DELETE']}, 3000);
            if (!delRes?.ok) {
              bgError = delRes?.error || 'pid_key DELETE failed before replace';
            } else {
              await sleep(30);
            }
          }
        }
      }
      if (!bgError) {
        const typed = await runAxHelper({
          mode: 'pid_type',
          pid: snap.pid ? Number(snap.pid) : null,
          app: snap.app || null,
          x: replace ? null : x,
          y: replace ? null : y,
          text
        }, clamp(Math.max(8000, text.length * 80), 8000, 15000, 12000));
        if (typed?.ok) {
          return {ref, method: typed.method, background: true, role: item.role, label: item.label || '', chars: typed.chars};
        }
        bgError = typed?.error || 'unknown error';
      }
      if (mode === 'ax') throw Error(`Background type failed for ${ref} (${item.label || item.role}): ${bgError}`);
    }
    const clicked = await clickRef({ref, button: 'left', count: 1, mode: 'pointer'});
    await sleep(60);
    if (replace) {
      await execHelper('key', {keys: ['CMD', 'a']});
      await sleep(30);
      await execHelper('key', {keys: ['DELETE']});
      await sleep(30);
    }
    const typed = await execHelper('type', {text});
    return {ref, method: 'pointer', background: false, clicked, typed};
  };

  const apps = async () =>
    runJxa(`
      ObjC.import('AppKit');
      const arr = ObjC.unwrap($.NSWorkspace.sharedWorkspace.runningApplications);
      const list = arr
        .filter(a => Number(a.activationPolicy) === 0)
        .map(a => ({
          name: ObjC.unwrap(a.localizedName) || '',
          bundleId: ObjC.unwrap(a.bundleIdentifier) || '',
          pid: Number(a.processIdentifier),
          frontmost: Boolean(a.active),
          visible: !Boolean(a.hidden)
        }));
      JSON.stringify({count: list.length, apps: list});
    `);

  const launchApp = async ({app}) => {
    if (typeof app !== 'string' || !app.trim()) throw Error('app is required.');
    const res = await runCmd('/usr/bin/open', ['-a', app.trim()]);
    if (res.exitCode !== 0) throw Error((res.stderr || res.stdout || 'Failed to launch app.').trim());
    return {launched: true, app: app.trim()};
  };

  const focusApp = async ({app}) => {
    if (typeof app !== 'string' || !app.trim()) throw Error('app is required.');
    return runJxa(`
      const target = Application(${JSON.stringify(app.trim())});
      target.activate();
      JSON.stringify({focused: true, app: ${JSON.stringify(app.trim())}});
    `);
  };

  const closeApp = async ({app}) => {
    if (typeof app !== 'string' || !app.trim()) throw Error('app is required.');
    return runJxa(`
      const target = Application(${JSON.stringify(app.trim())});
      target.quit();
      JSON.stringify({closed: true, app: ${JSON.stringify(app.trim())}});
    `);
  };

  // Peekaboo-style semantic menu bar click: path = ["File", "Export..."]
  const menuClick = async ({app, menuPath}) => {
    if (typeof app !== 'string' || !app.trim()) throw Error('app is required.');
    if (!Array.isArray(menuPath) || menuPath.length < 2) {
      throw Error('menuPath must be an array of at least 2 items, e.g. ["File", "New Window"].');
    }
    return runJxa(`
      const se = Application('System Events');
      const proc = se.processes.byName(${JSON.stringify(app.trim())});
      if (!proc.exists()) throw new Error('Process not running: ' + ${JSON.stringify(app.trim())});
      const path = ${JSON.stringify(menuPath.map(String))};
      const bar = proc.menuBars[0];
      let item = bar.menuBarItems.byName(path[0]);
      for (let i = 1; i < path.length; i++) {
        item = item.menus[0].menuItems.byName(path[i]);
      }
      item.click();
      JSON.stringify({clicked: true, app: ${JSON.stringify(app.trim())}, menuPath: path});
    `);
  };

  const windowManage = async ({app, op, x, y, width, height, windowIndex = 0}) => {
    if (typeof app !== 'string' || !app.trim()) throw Error('app is required.');
    if (!['move', 'resize', 'bounds', 'minimize', 'restore', 'raise'].includes(op)) {
      throw Error('windowManage op must be move, resize, bounds, minimize, restore, or raise.');
    }
    const parseOptionalNumber = (value, label) => {
      if (value === undefined || value === null) return null;
      if (typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) {
        throw Error(`window_manage ${label} must be a finite number.`);
      }
      const n = Number(value);
      if (!Number.isFinite(n)) throw Error(`window_manage ${label} must be a finite number.`);
      return n;
    };
    const parsePositiveNumber = (value, label) => {
      const n = parseOptionalNumber(value, label);
      if (n !== null && n <= 0) throw Error(`window_manage ${label} must be > 0.`);
      return n;
    };
    const nx = parseOptionalNumber(x, 'x');
    const ny = parseOptionalNumber(y, 'y');
    const nw = parsePositiveNumber(width, 'width');
    const nh = parsePositiveNumber(height, 'height');

    if (op === 'move' && (nx === null || ny === null)) {
      throw Error('window_manage op="move" requires finite numeric x and y.');
    }
    if (op === 'resize' && (nw === null || nh === null)) {
      throw Error('window_manage op="resize" requires positive numeric width and height.');
    }

    const wantMove = op === 'move' || (op === 'bounds' && (nx !== null || ny !== null));
    const wantResize = op === 'resize' || (op === 'bounds' && (nw !== null || nh !== null));
    const readOnlyBounds = op === 'bounds' && !wantMove && !wantResize;
    const safeIdx = Number.isInteger(windowIndex) && windowIndex >= 0 ? windowIndex : 0;

    return jxaRunner(`
      const se = Application('System Events');
      const proc = se.processes.byName(${JSON.stringify(app.trim())});
      if (!proc.exists()) throw new Error('Process not running: ' + ${JSON.stringify(app.trim())});
      const win = proc.windows[${safeIdx}];
      if (!win.exists()) throw new Error('Target window does not exist.');
      const op = ${JSON.stringify(op)};
      const nx = ${JSON.stringify(nx)};
      const ny = ${JSON.stringify(ny)};
      const nw = ${JSON.stringify(nw)};
      const nh = ${JSON.stringify(nh)};
      const wantMove = ${JSON.stringify(wantMove)};
      const wantResize = ${JSON.stringify(wantResize)};
      const readOnlyBounds = ${JSON.stringify(readOnlyBounds)};
      if (wantMove || wantResize) {
        let euiAttr = null;
        let restoredEui = false;
        try {
          const candidate = proc.attributes.byName('AXEnhancedUserInterface');
          if (candidate.exists() && candidate.settable() && candidate.value() === true) {
            euiAttr = candidate;
            euiAttr.value = false;
            restoredEui = true;
          }
        } catch (e) {
          euiAttr = null;
        }
        try {
          const curPos = win.position();
          const curSize = win.size();
          const targetX = nx !== null ? nx : curPos[0];
          const targetY = ny !== null ? ny : curPos[1];
          const targetW = nw !== null ? nw : curSize[0];
          const targetH = nh !== null ? nh : curSize[1];
          if (wantMove && wantResize) {
            win.size = [targetW, targetH];
            win.position = [targetX, targetY];
            const p1 = win.position();
            const s1 = win.size();
            if (Math.abs(s1[0] - targetW) > 1 || Math.abs(s1[1] - targetH) > 1) {
              win.size = [targetW, targetH];
              win.position = [targetX, targetY];
            } else if (Math.abs(p1[0] - targetX) > 1 || Math.abs(p1[1] - targetY) > 1) {
              win.position = [targetX, targetY];
            }
          } else if (wantMove) {
            win.position = [targetX, targetY];
          } else if (wantResize) {
            win.size = [targetW, targetH];
          }
        } finally {
          if (euiAttr && restoredEui) {
            try { euiAttr.value = true; } catch (e) {}
          }
        }
      }
      if (op === 'minimize') win.attributes.byName('AXMinimized').value = true;
      if (op === 'restore') win.attributes.byName('AXMinimized').value = false;
      if (op === 'raise') { proc.frontmost = true; win.actions.byName('AXRaise').perform(); }
      const finalPos = win.position();
      const finalSize = win.size();
      JSON.stringify({
        ok: true,
        app: ${JSON.stringify(app.trim())},
        op,
        ...(op === 'bounds' ? { readOnly: readOnlyBounds } : {}),
        title: win.name(),
        position: finalPos,
        size: finalSize,
        bounds: { x: finalPos[0], y: finalPos[1], width: finalSize[0], height: finalSize[1] }
      });
    `);
  };

  const clipboardGet = async () => {
    const res = await runCmd('/usr/bin/pbpaste', []);
    if (res.exitCode !== 0) throw Error((res.stderr || 'pbpaste failed').trim());
    const text = res.stdout;
    const truncated = text.length > 65536;
    return {bytes: Buffer.byteLength(text), truncated, text: truncated ? text.slice(0, 65536) : text};
  };

  const clipboardSet = async ({text}) => {
    if (typeof text !== 'string') throw Error('text must be a string.');
    const res = await runCmd('/usr/bin/pbcopy', [], {input: text});
    if (res.exitCode !== 0) throw Error((res.stderr || 'pbcopy failed').trim());
    return {set: true, bytes: Buffer.byteLength(text)};
  };

  const waitFor = async ({app, labelContains, role = null, timeoutMs = 10000}) => {
    if (typeof labelContains !== 'string' || !labelContains.trim()) {
      throw Error('wait_for requires labelContains.');
    }
    const needle = labelContains.toLowerCase();
    const deadline = Date.now() + clamp(timeoutMs, 500, 60000, 10000);
    while (Date.now() < deadline) {
      const snap = await snapshot({app, interactiveOnly: false});
      const match = snap.elements.find(el => {
        if (role && el.role !== role) return false;
        return String(el.label || '').toLowerCase().includes(needle) || String(el.value || '').toLowerCase().includes(needle);
      });
      if (match) return {found: true, snapshotId: snap.snapshotId, match};
      await sleep(300);
    }
    throw Error(`Timed out waiting for UI element containing "${labelContains}".`);
  };

  const drag = async ({fromX, fromY, toX, toY, button = 'left', dragSteps, steps, durationMs, restoreCursor = true, yieldToUser = true} = {}) => {
    const resolvedSteps = dragSteps ?? steps;
    return execHelper('drag', {
      fromX,
      fromY,
      toX,
      toY,
      button: button === 'right' ? 'right' : 'left',
      ...(resolvedSteps !== undefined ? {dragSteps: clamp(resolvedSteps, 4, 40, 12)} : {}),
      ...(durationMs !== undefined ? {durationMs: clamp(durationMs, 40, 2000, 180)} : {}),
      restoreCursor: restoreCursor !== false,
      yieldToUser: yieldToUser !== false
    }, 15000);
  };

  const batch = async ({steps, stopOnError = true} = {}) => {
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > 24) {
      throw Error('batch requires 1..24 step objects.');
    }
    const timeoutMs = clamp(steps.length * 4000, 15000, 60000, 30000);
    return execHelper('batch', {steps, stopOnError: stopOnError !== false}, timeoutMs);
  };

  const execute = async (args = {}) => {
    const action = typeof args.action === 'string' ? args.action : '';
    if (action === 'snapshot') return snapshot(args);
    if (action === 'click_ref') return clickRef(args);
    if (action === 'type_ref') return typeRef(args);
    if (action === 'drag') return drag(args);
    if (action === 'batch') return batch(args);
    if (action === 'apps') return apps();
    if (action === 'launch_app') return launchApp(args);
    if (action === 'focus_app') return focusApp(args);
    if (action === 'close_app') return closeApp(args);
    if (action === 'menu_click') return menuClick(args);
    if (action === 'window_manage') return windowManage(args);
    if (action === 'clipboard_get') return clipboardGet();
    if (action === 'clipboard_set') return clipboardSet(args);
    if (action === 'clipboard_clear') return clipboardSet({text: ''});
    if (action === 'wait_for') return waitFor(args);
    throw Error('Unsupported mac_desktop action.');
  };

  return {execute, getLastSnapshotId: () => lastSnapshotId};
}
