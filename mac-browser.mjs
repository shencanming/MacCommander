import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import WebSocket from './vendor/ws/wrapper.mjs';

const DEFAULT_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MAX_LOG_ENTRIES = 500;
const MAX_NETWORK_ENTRIES = 500;
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
  'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'slider', 'spinbutton', 'treeitem', 'heading', 'img',
  'dialog', 'alertdialog', 'navigation', 'main', 'form', 'region'
]);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clamp = (value, minimum, maximum, fallback) =>
  Math.max(minimum, Math.min(Number.isFinite(Number(value)) ? Number(value) : fallback, maximum));

function remoteValue(value) {
  if (!value || typeof value !== 'object') return value;
  if ('value' in value) return value.value;
  if (typeof value.unserializableValue === 'string') return value.unserializableValue;
  return value.description ?? value.type ?? null;
}

function normalizeUrl(value, {allowBlank = false} = {}) {
  if (allowBlank && value === 'about:blank') return value;
  if (typeof value !== 'string' || !value.trim()) throw Error('url is required.');
  const url = new URL(value);
  if (!['http:', 'https:', 'file:', 'data:'].includes(url.protocol)) {
    throw Error('Only http, https, file, and data URLs are supported.');
  }
  return url.href;
}

class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    socket.on('error', () => {});
    socket.on('message', data => {
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(Error(message.error.message || 'Chrome DevTools command failed.'));
        else pending.resolve(message.result ?? {});
        return;
      }
      if (!message.method) return;
      for (const listener of this.listeners.get(message.method) || []) {
        try {
          listener(message.params ?? {}, message.sessionId);
        } catch {}
      }
    });
    socket.on('close', () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(Error('Chrome DevTools connection closed.'));
      }
      this.pending.clear();
    });
  }

  static async connect(url, timeoutMs = 10000) {
    const socket = new WebSocket(url, {
      perMessageDeflate: false,
      maxPayload: 32 * 1024 * 1024,
      handshakeTimeout: timeoutMs
    });
    const client = new CdpClient(socket);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { socket.close(); } catch {}
        reject(Error('Chrome DevTools connection timed out.'));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('open', onOpen);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      const onOpen = () => { cleanup(); resolve(); };
      const onError = error => { cleanup(); reject(error); };
      const onClose = () => { cleanup(); reject(Error('Chrome DevTools connection closed before opening.')); };
      socket.once('open', onOpen);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
    return client;
  }

  on(method, listener) {
    const listeners = this.listeners.get(method) || new Set();
    listeners.add(listener);
    this.listeners.set(method, listeners);
    return () => listeners.delete(listener);
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 30000) {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(Error('Chrome DevTools connection is not open.'));
    }
    const id = this.nextId++;
    const message = {id, method, params};
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(`Chrome DevTools command timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {resolve, reject, timer});
      this.socket.send(JSON.stringify(message));
    });
  }

  waitFor(method, predicate = () => true, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(Error(`Timed out waiting for ${method}.`));
      }, timeoutMs);
      const off = this.on(method, (params, sessionId) => {
        if (!predicate(params, sessionId)) return;
        clearTimeout(timer);
        off();
        resolve({params, sessionId});
      });
    });
  }

  close() {
    try { this.socket.close(); } catch {}
  }
}

const normalizeLabel = value =>
  String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

const MAX_ACTION_HISTORY = 12;

export function createMacBrowserService({
  dataDir = path.join(os.homedir(), 'Library/Application Support/Private MCP'),
  chromePath = process.env.PRIVATE_MCP_CHROME_PATH || DEFAULT_CHROME,
  attachRuntime = null
} = {}) {
  const profileDir = path.join(dataDir, 'browser-profile');
  let runtime = attachRuntime || null;
  if (runtime) {
    if (!Number.isInteger(runtime.pageVer)) runtime.pageVer = 0;
    if (!Array.isArray(runtime.actionHistory)) runtime.actionHistory = [];
    if (!Number.isInteger(runtime.nextRefSeq)) runtime.nextRefSeq = runtime.refs?.size || 0;
    if (!(runtime.refs instanceof Map)) runtime.refs = new Map();
  }

  const bumpPageVer = (state, {clearRefs = false, clearHistory = false} = {}) => {
    state.pageVer = (Number.isInteger(state.pageVer) ? state.pageVer : 0) + 1;
    if (clearRefs) state.refs.clear();
    if (clearHistory) state.actionHistory = [];
  };

  const assertVersionAndLabel = (state, {ref, expectedVer, expectedLabel, liveText} = {}) => {
    if (expectedVer !== undefined && expectedVer !== null) {
      const want = Number(expectedVer);
      if (!Number.isInteger(want) || want !== state.pageVer) {
        throw Error(`STALE_VER: Page version mismatch (expected ${expectedVer}, current ${state.pageVer}). Call mac_browser snapshot first.`);
      }
    }
    if (ref) {
      const key = String(ref).trim();
      const record = state.refs.get(key);
      if (!record) {
        throw Error(`Stale or unknown browser ref: ${key}. Call mac_browser snapshot first.`);
      }
      if (record.targetId && record.targetId !== state.targetId) {
        throw Error(`STALE_TAB_REF: Ref ${key} belongs to another tab. Call mac_browser snapshot first.`);
      }
    }
    if (typeof expectedLabel === 'string' && expectedLabel.trim()) {
      const record = ref ? state.refs.get(String(ref).trim()) : null;
      const actualRaw = liveText !== undefined && liveText !== null && String(liveText).trim()
        ? String(liveText)
        : String(record?.name || '');
      const wantNorm = normalizeLabel(expectedLabel);
      const actualNorm = normalizeLabel(actualRaw);
      if (!actualNorm || (actualNorm !== wantNorm && !actualNorm.includes(wantNorm))) {
        throw Error(`LABEL_MISMATCH: Target label "${actualRaw.trim()}" does not match expectedLabel "${expectedLabel}". Take a fresh snapshot.`);
      }
    }
  };

  const targetKeyFor = ({ref, selector, key, modifiers, value, label} = {}) => {
    if (ref) return `ref:${String(ref).trim()}`;
    if (selector) return `sel:${String(selector).trim()}`;
    if (key) {
      const mods = Array.isArray(modifiers) && modifiers.length
        ? [...new Set(modifiers.map(m => String(m).toUpperCase()))].sort().join('+') + '+'
        : '';
      return `key:${mods}${String(key).trim()}`;
    }
    if (value !== undefined) return `val:${String(value)}`;
    if (label !== undefined) return `lbl:${String(label)}`;
    return 'page';
  };

  const checkLoopBreaker = (state, {action, targetKey, resetLoopBreaker = false}) => {
    if (!Array.isArray(state.actionHistory)) state.actionHistory = [];
    if (resetLoopBreaker === true) {
      state.actionHistory = targetKey
        ? state.actionHistory.filter(entry => entry.targetKey !== targetKey)
        : [];
      return;
    }
    // Count no-progress attempts since the last progressed action (catches both repeated and alternating loops)
    let sameActionNoProgress = 0;
    let sameTargetNoProgress = 0;
    for (let i = state.actionHistory.length - 1; i >= 0; i--) {
      const entry = state.actionHistory[i];
      if (entry.progressed !== false) break;
      if (entry.targetKey === targetKey) {
        sameTargetNoProgress += 1;
        if (entry.action === action) sameActionNoProgress += 1;
      }
    }
    if (sameActionNoProgress >= 2) {
      throw Error(`LOOP_BREAKER: Repeated no-progress "${action}" on "${targetKey}" (2+ attempts with unchanged page state). Take a fresh snapshot or choose a different target.`);
    }
    if (sameTargetNoProgress >= 3) {
      throw Error(`LOOP_BREAKER: Repeated no-progress actions on "${targetKey}" (3+ attempts with unchanged page state). Take a fresh snapshot or try another strategy.`);
    }
  };

  const recordActionOutcome = (state, {action, targetKey, beforeSig, afterSig, extraProgressed = false}) => {
    if (!Array.isArray(state.actionHistory)) state.actionHistory = [];
    const urlChanged = Boolean(beforeSig && afterSig && beforeSig.url !== afterSig.url);
    const progressed = extraProgressed || !beforeSig || !afterSig || JSON.stringify(beforeSig) !== JSON.stringify(afterSig);
    if (urlChanged) {
      state.actionHistory = [];
    }
    state.actionHistory.push({action, targetKey, progressed, at: Date.now()});
    if (state.actionHistory.length > MAX_ACTION_HISTORY) {
      state.actionHistory.splice(0, state.actionHistory.length - MAX_ACTION_HISTORY);
    }
    return progressed;
  };

  const captureProgressSignature = async state => {
    try {
      return await evaluate(
        state,
        `(() => ({
          url: location.href,
          title: document.title,
          bodyLen: String(document.body?.innerText || '').length,
          scrollY: Math.round(window.scrollY || 0),
          activeTag: document.activeElement?.tagName || '',
          interactiveCount: document.querySelectorAll('button,a[href],input,select,textarea,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[contenteditable="true"]').length
        }))()`
      );
    } catch {
      return null;
    }
  };

  const scanVisibleInteractiveScript = `(() => {
    const clean = v => String(v || '').trim().replace(/\\s+/g, ' ').slice(0, 120);
    const escape = v => globalThis.CSS?.escape ? CSS.escape(String(v)) : String(v).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
    const selectorFor = el => {
      if (el.id) return '#' + escape(el.id);
      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && parts.length < 5) {
        let part = cur.tagName.toLowerCase();
        const cls = [...cur.classList].slice(0, 2);
        if (cls.length) part += '.' + cls.map(escape).join('.');
        const parent = cur.parentElement;
        if (parent) {
          const sibs = [...parent.children].filter(c => c.tagName === cur.tagName);
          if (sibs.length > 1) part += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
        }
        parts.unshift(part);
        if (cur.id) { parts[0] = '#' + escape(cur.id); break; }
        cur = parent;
      }
      return parts.join(' > ');
    };
    const nodes = [...document.querySelectorAll('button,a[href],input,select,textarea,[role="button"],[role="link"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="option"],[role="tab"],[contenteditable="true"]')];
    const items = [];
    for (const el of nodes) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
      const tag = el.tagName.toLowerCase();
      const role = String(el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag)).toLowerCase();
      const text = clean(el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.value);
      const selector = selectorFor(el);
      const key = role + '|' + text + '|' + selector;
      items.push({key, tag, role, text, selector, rect: {x: rect.x, y: rect.y, width: rect.width, height: rect.height}});
      if (items.length >= 400) break;
    }
    return items;
  })()`;

  const appendLog = (state, entry) => {
    state.logs.push({at: new Date().toISOString(), ...entry});
    if (state.logs.length > MAX_LOG_ENTRIES) state.logs.splice(0, state.logs.length - MAX_LOG_ENTRIES);
  };

  const recordNetworkRequest = (state, requestId, patch) => {
    let entry = state.networkById.get(requestId);
    if (!entry) {
      entry = {
        requestId,
        url: '',
        method: 'GET',
        resourceType: '',
        status: null,
        statusText: '',
        mimeType: '',
        startedAt: new Date().toISOString(),
        startMonoMs: performance.now(),
        durationMs: null,
        encodedDataLength: 0,
        failed: false,
        errorText: ''
      };
      state.networkById.set(requestId, entry);
      state.network.push(entry);
      if (state.network.length > MAX_NETWORK_ENTRIES) {
        const evicted = state.network.splice(0, state.network.length - MAX_NETWORK_ENTRIES);
        for (const item of evicted) state.networkById.delete(item.requestId);
      }
    }
    Object.assign(entry, patch);
    return entry;
  };

  const stateFor = () => {
    if (!runtime || runtime.exited) throw Error('The isolated browser is not running. Call mac_browser launch first.');
    return runtime;
  };

  const evaluate = async (state, expression, timeoutMs = 30000) => {
    const result = await state.client.send(
      'Runtime.evaluate',
      {expression, awaitPromise: true, returnByValue: true, userGesture: true},
      state.sessionId,
      timeoutMs
    );
    if (result.exceptionDetails) {
      const description =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        'Browser evaluation failed.';
      throw Error(description);
    }
    return result.result?.value;
  };

  const callOnRef = async (state, ref, fnDeclaration, args = []) => {
    const key = String(ref || '').trim();
    const record = state.refs.get(key);
    if (!record) {
      throw Error(`Stale or unknown browser ref: ${key}. Call mac_browser snapshot first.`);
    }
    if (record.targetId && record.targetId !== state.targetId) {
      throw Error(`STALE_TAB_REF: Ref ${key} belongs to another tab. Call mac_browser snapshot first.`);
    }
    const resolved = await state.client.send(
      'DOM.resolveNode',
      {backendNodeId: record.backendDOMNodeId},
      state.sessionId
    );
    const objectId = resolved?.object?.objectId;
    if (!objectId) throw Error(`Element for ref ${key} is no longer attached to the DOM. Take a new snapshot.`);
    const res = await state.client.send(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: fnDeclaration,
        arguments: args.map(value => ({value})),
        returnByValue: true,
        awaitPromise: true,
        userGesture: true
      },
      state.sessionId
    );
    if (res.exceptionDetails) {
      throw Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Element action failed.');
    }
    return res.result?.value;
  };

  const resolveElementBox = async (state, {ref, selector}) => {
    const fn = `function() {
      const el = this;
      if (!el || el.nodeType !== 1) throw new Error('Target is not an element.');
      el.scrollIntoView({block: 'center', inline: 'center'});
      const rect = el.getBoundingClientRect();
      const labelFromFor = el.id ? (document.querySelector('label[for="' + el.id.replace(/"/g, '\\"') + '"]')?.innerText || '') : '';
      return {
        tag: el.tagName.toLowerCase(),
        text: String(el.getAttribute?.('aria-label') || labelFromFor || el.innerText || el.getAttribute?.('title') || el.value || '').trim().slice(0, 300),
        rect: {x: rect.x, y: rect.y, width: rect.width, height: rect.height}
      };
    }`;
    if (ref) return callOnRef(state, ref, fn);
    if (typeof selector !== 'string' || !selector.trim()) throw Error('Either ref or selector is required.');
    return evaluate(
      state,
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('No element matched selector: ' + ${JSON.stringify(selector)});
        return (${fn}).call(el);
      })()`
    );
  };

  const pageInfo = async state =>
    evaluate(
      state,
      `(() => ({
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        viewport: {width: innerWidth, height: innerHeight, devicePixelRatio},
        activeElement: document.activeElement ? {
          tag: document.activeElement.tagName,
          id: document.activeElement.id || '',
          name: document.activeElement.getAttribute?.('name') || ''
        } : null
      }))()`
    );

  const enableSessionDomains = async (state, viewportWidth, viewportHeight) => {
    const calls = [
      state.client.send('Page.enable', {}, state.sessionId),
      state.client.send('Runtime.enable', {}, state.sessionId),
      state.client.send('Log.enable', {}, state.sessionId),
      state.client.send('Network.enable', {}, state.sessionId),
      state.client.send('DOM.enable', {}, state.sessionId),
      state.client.send('Accessibility.enable', {}, state.sessionId)
    ];
    if (viewportWidth && viewportHeight && !state.attachedExternal) {
      calls.push(
        state.client.send(
          'Emulation.setDeviceMetricsOverride',
          {width: viewportWidth, height: viewportHeight, deviceScaleFactor: 1, mobile: false},
          state.sessionId
        )
      );
    }
    await Promise.all(calls);
  };

  const wireSessionEvents = state => {
    state.client.on('Page.frameNavigated', (params, sessionId) => {
      if (sessionId !== state.sessionId) return;
      if (!params?.frame?.parentId) {
        bumpPageVer(state, {clearRefs: true, clearHistory: true});
      }
    });
    state.client.on('Page.navigatedWithinDocument', (_params, sessionId) => {
      if (sessionId !== state.sessionId) return;
      bumpPageVer(state, {clearRefs: false, clearHistory: true});
    });
    state.client.on('Runtime.consoleAPICalled', (params, sessionId) => {
      if (sessionId !== state.sessionId) return;
      appendLog(state, {
        type: 'console',
        level: params.type,
        text: (params.args || []).map(remoteValue).map(value => String(value ?? '')).join(' ')
      });
    });
    state.client.on('Page.javascriptDialogOpening', (params, sessionId) => {
      if (sessionId !== state.sessionId) return;
      const accept = state.dialogPolicy === 'accept';
      appendLog(state, {
        type: 'dialog',
        level: 'info',
        dialogType: params.type || 'alert',
        text: params.message || '',
        url: params.url || '',
        handled: accept ? 'accepted' : 'dismissed'
      });
      state.client
        .send(
          'Page.handleJavaScriptDialog',
          {accept, ...(accept && params.type === 'prompt' ? {promptText: state.dialogPromptText || ''} : {})},
          state.sessionId,
          5000
        )
        .catch(() => {});
    });
    state.client.on('Runtime.exceptionThrown', (params, sessionId) => {
      if (sessionId !== state.sessionId) return;
      const detail = params.exceptionDetails || {};
      appendLog(state, {
        type: 'exception',
        level: 'error',
        text: detail.exception?.description || detail.text || 'Uncaught exception'
      });
    });
    state.client.on('Log.entryAdded', (params, sessionId) => {
      if (sessionId !== state.sessionId) return;
      const entry = params.entry || {};
      appendLog(state, {
        type: 'log',
        level: entry.level || 'info',
        text: entry.text || '',
        source: entry.source || '',
        url: entry.url || '',
        lineNumber: entry.lineNumber ?? null
      });
    });
    state.client.on('Network.requestWillBeSent', (params, sessionId) => {
      if (sessionId !== state.sessionId) return;
      state.inflightRequests.add(params.requestId);
      recordNetworkRequest(state, params.requestId, {
        url: params.request?.url || '',
        method: params.request?.method || 'GET',
        resourceType: params.type || ''
      });
    });
    state.client.on('Network.responseReceived', (params, sessionId) => {
      if (sessionId !== state.sessionId) return;
      const response = params.response || {};
      const entry = recordNetworkRequest(state, params.requestId, {
        url: response.url || undefined,
        status: Number(response.status) || 0,
        statusText: response.statusText || '',
        mimeType: response.mimeType || '',
        resourceType: params.type || undefined
      });
      if (Number(response.status) >= 400) {
        appendLog(state, {
          type: 'network',
          level: 'error',
          text: `HTTP ${response.status} ${response.statusText || ''}`.trim(),
          url: response.url || entry.url,
          requestId: params.requestId || ''
        });
      }
    });
    state.client.on('Network.loadingFinished', (params, sessionId) => {
      if (sessionId !== state.sessionId) return;
      state.inflightRequests.delete(params.requestId);
      const entry = state.networkById.get(params.requestId);
      if (entry) {
        entry.durationMs = Math.round((performance.now() - entry.startMonoMs) * 100) / 100;
        entry.encodedDataLength = Number(params.encodedDataLength) || 0;
      }
    });
    state.client.on('Network.loadingFailed', (params, sessionId) => {
      if (sessionId !== state.sessionId) return;
      state.inflightRequests.delete(params.requestId);
      const entry = recordNetworkRequest(state, params.requestId, {
        failed: true,
        errorText: params.errorText || 'Network request failed',
        resourceType: params.type || undefined
      });
      entry.durationMs = Math.round((performance.now() - entry.startMonoMs) * 100) / 100;
      if (!params.canceled) {
        appendLog(state, {
          type: 'network',
          level: 'error',
          text: params.errorText || 'Network request failed',
          url: entry.url,
          requestId: params.requestId || '',
          resourceType: params.type || ''
        });
      }
    });
  };

  const navigate = async (state, value, timeoutMs = 15000) => {
    const url = normalizeUrl(value);
    bumpPageVer(state, {clearRefs: true, clearHistory: true});
    const wait = state.client.waitFor(
      'Page.loadEventFired',
      (_params, sessionId) => sessionId === state.sessionId,
      clamp(timeoutMs, 1000, 60000, 15000)
    );
    const navigation = await state.client.send('Page.navigate', {url}, state.sessionId);
    let loadTimedOut = false;
    try { await wait; } catch { loadTimedOut = true; }
    await sleep(50);
    return {
      ...(await pageInfo(state)),
      loadTimedOut,
      navigationError: navigation.errorText || null
    };
  };

  const resolveWsEndpoint = async cdpUrl => {
    if (cdpUrl.startsWith('ws://') || cdpUrl.startsWith('wss://')) return cdpUrl;
    const base = cdpUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/json/version`, {signal: AbortSignal.timeout(5000)});
    if (!res.ok) throw Error(`Failed to query CDP endpoint ${base}/json/version: HTTP ${res.status}`);
    const data = await res.json();
    if (!data.webSocketDebuggerUrl) throw Error('CDP endpoint did not return webSocketDebuggerUrl.');
    return data.webSocketDebuggerUrl;
  };

  const launch = async ({
    url = 'about:blank',
    width = 1440,
    height = 1000,
    timeoutMs = 15000,
    cdpUrl = null,
    headless = true,
    dialogPolicy = 'dismiss',
    dialogPromptText = ''
  } = {}) => {
    if (runtime && !runtime.exited) {
      runtime.dialogPolicy = dialogPolicy === 'accept' ? 'accept' : 'dismiss';
      runtime.dialogPromptText = String(dialogPromptText || '');
      const result = {running: true, reused: true, ...(await status())};
      if (url && url !== 'about:blank') return {...result, ...(await navigate(runtime, url, timeoutMs))};
      return result;
    }

    if (typeof cdpUrl === 'string' && cdpUrl.trim()) {
      const wsUrl = await resolveWsEndpoint(cdpUrl.trim());
      const client = await CdpClient.connect(wsUrl, clamp(timeoutMs, 1000, 30000, 10000));
      const {targetInfos = []} = await client.send('Target.getTargets');
      let target = targetInfos.find(t => t.type === 'page' && !t.url.startsWith('devtools://'));
      if (!target) {
        const created = await client.send('Target.createTarget', {url: 'about:blank'});
        target = {targetId: created.targetId};
      }
      const attached = await client.send('Target.attachToTarget', {targetId: target.targetId, flatten: true});
      const state = {
        id: randomUUID(),
        child: null,
        attachedExternal: true,
        cdpUrl: wsUrl,
        profileDir: null,
        port: null,
        client,
        targetId: target.targetId,
        sessionId: attached.sessionId,
        logs: [],
        network: [],
        networkById: new Map(),
        inflightRequests: new Set(),
        refs: new Map(),
        snapshotSeq: 0,
        nextRefSeq: 0,
        pageVer: 0,
        actionHistory: [],
        dialogPolicy: dialogPolicy === 'accept' ? 'accept' : 'dismiss',
        dialogPromptText: String(dialogPromptText || ''),
        stderr: '',
        exited: false,
        exitCode: null,
        signal: null,
        startedAt: new Date().toISOString()
      };
      runtime = state;
      client.socket.on('close', () => { state.exited = true; });
      wireSessionEvents(state);
      await enableSessionDomains(state);
      if (url && url !== 'about:blank') await navigate(state, url, timeoutMs);
      return {running: true, reused: false, attachedExternal: true, ...(await status())};
    }

    try {
      await fs.access(chromePath);
    } catch {
      throw Error('Google Chrome was not found at ' + chromePath);
    }
    await fs.mkdir(profileDir, {recursive: true, mode: 0o700});
    await Promise.all(['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie'].map(f => fs.rm(path.join(profileDir, f), {force: true})));
    const viewportWidth = clamp(width, 320, 3840, 1440);
    const viewportHeight = clamp(height, 240, 2160, 1000);
    const chromeArgs = [
      ...(headless !== false ? ['--headless=new'] : []),
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--use-mock-keychain',
      '--password-store=basic',
      '--disable-gpu',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--mute-audio',
      '--metrics-recording-only',
      '--no-service-autorun',
      `--window-size=${viewportWidth},${viewportHeight}`,
      'about:blank'
    ];
    const child = spawn(chromePath, chromeArgs, {
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: process.env
    });
    const state = {
      id: randomUUID(),
      child,
      attachedExternal: false,
      profileDir,
      port: null,
      client: null,
      targetId: null,
      sessionId: null,
      logs: [],
      network: [],
      networkById: new Map(),
      inflightRequests: new Set(),
      refs: new Map(),
      snapshotSeq: 0,
      nextRefSeq: 0,
      pageVer: 0,
      actionHistory: [],
      dialogPolicy: dialogPolicy === 'accept' ? 'accept' : 'dismiss',
      dialogPromptText: String(dialogPromptText || ''),
      stderr: '',
      exited: false,
      exitCode: null,
      signal: null,
      startedAt: new Date().toISOString()
    };
    runtime = state;
    child.stderr.on('data', chunk => {
      state.stderr = (state.stderr + chunk.toString()).slice(-65536);
    });
    child.on('exit', (code, signal) => {
      state.exited = true;
      state.exitCode = code;
      state.signal = signal;
      state.client?.close();
    });
    const deadline = Date.now() + clamp(timeoutMs, 1000, 30000, 15000);
    let portFile = '';
    let wsFromStderr = '';
    while (Date.now() < deadline) {
      if (state.exited) throw Error('Chrome exited before DevTools became ready: ' + state.stderr.slice(-2000));
      const m = state.stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { wsFromStderr = m[1]; break; }
      try {
        portFile = await fs.readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8');
        if (portFile.trim()) break;
      } catch {}
      await sleep(100);
    }
    let wsUrl = wsFromStderr;
    if (wsUrl) {
      try { state.port = Number(new URL(wsUrl).port); } catch {}
    } else {
      const [port, webSocketPath] = portFile.trim().split(/\r?\n/);
      if (!port || !webSocketPath) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        runtime = null;
        throw Error('Chrome DevTools port was not created: ' + state.stderr.slice(-2000));
      }
      state.port = Number(port);
      wsUrl = `ws://127.0.0.1:${state.port}${webSocketPath}`;
    }
    try {
      state.client = await CdpClient.connect(wsUrl, 10000);
      const {targetInfos = []} = await state.client.send('Target.getTargets');
      let existing = targetInfos.find(t => t.type === 'page' && !t.url.startsWith('devtools://'));
      if (existing) {
        state.targetId = existing.targetId;
      } else {
        const created = await state.client.send('Target.createTarget', {url: 'about:blank'});
        state.targetId = created.targetId;
      }
      const attached = await state.client.send('Target.attachToTarget', {
        targetId: state.targetId,
        flatten: true
      });
      state.sessionId = attached.sessionId;
      wireSessionEvents(state);
      await enableSessionDomains(state, viewportWidth, viewportHeight);
      if (url && url !== 'about:blank') await navigate(state, url, timeoutMs);
      return {running: true, reused: false, ...(await status())};
    } catch (error) {
      state.client?.close();
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      runtime = null;
      throw error;
    }
  };

  const status = async () => {
    if (!runtime) return {running: false};
    if (runtime.exited) {
      return {
        running: false,
        pid: runtime.child?.pid ?? null,
        exitCode: runtime.exitCode,
        signal: runtime.signal,
        stderr: runtime.stderr.slice(-2000)
      };
    }
    let page = null;
    try { page = await pageInfo(runtime); } catch {}
    return {
      running: true,
      attachedExternal: runtime.attachedExternal === true,
      pid: runtime.child?.pid ?? null,
      port: runtime.port,
      targetId: runtime.targetId,
      profileDir: runtime.profileDir,
      startedAt: runtime.startedAt,
      logCount: runtime.logs.length,
      networkCount: runtime.network.length,
      refCount: runtime.refs.size,
      tabId: runtime.targetId,
      ver: runtime.pageVer || 0,
      ...(page || {})
    };
  };

  // Playwright-MCP style Accessibility Tree Snapshot with deterministic @eN refs
  const snapshot = async ({maxNodes = 400, includeAll = false} = {}) => {
    const state = stateFor();
    const limit = clamp(maxNodes, 1, 2000, 400);
    const {nodes = []} = await state.client.send('Accessibility.getFullAXTree', {}, state.sessionId);
    state.refs.clear();
    state.snapshotSeq += 1;
    const snapshotId = `s${state.snapshotSeq}`;
    let refCounter = 0;
    const items = [];
    for (const node of nodes) {
      if (items.length >= limit) break;
      if (node.ignored) continue;
      const role = String(node.role?.value || '').toLowerCase();
      if (!role || role === 'none' || role === 'generic' || role === 'inlinetextbox') continue;
      const name = String(node.name?.value || '').trim().replace(/\s+/g, ' ').slice(0, 200);
      const val = node.value?.value !== undefined ? String(node.value.value).slice(0, 200) : '';
      const isInteractive = INTERACTIVE_ROLES.has(role);
      if (!includeAll && !isInteractive && !(role === 'statictext' && name.length >= 2)) continue;
      const entry = {role};
      if (name) entry.name = name;
      if (val) entry.value = val;
      if (Array.isArray(node.properties)) {
        for (const prop of node.properties) {
          if (['focused', 'disabled', 'checked', 'selected', 'expanded', 'required', 'level'].includes(prop.name)) {
            if (prop.value?.value !== undefined && prop.value.value !== false) {
              entry[prop.name] = prop.value.value;
            }
          }
        }
      }
      if (isInteractive && Number.isInteger(node.backendDOMNodeId)) {
        refCounter += 1;
        const ref = `@e${refCounter}`;
        entry.ref = ref;
        state.refs.set(ref, {
          backendDOMNodeId: node.backendDOMNodeId,
          role,
          name,
          targetId: state.targetId,
          ver: state.pageVer
        });
      }
      items.push(entry);
    }
    state.nextRefSeq = refCounter;
    return {
      snapshotId,
      tabId: state.targetId,
      ver: state.pageVer,
      ...(await pageInfo(state)),
      totalNodes: nodes.length,
      returnedNodes: items.length,
      refCount: state.refs.size,
      nodes: items
    };
  };

  const inspect = async ({maxResults = 300} = {}) => {
    const state = stateFor();
    const limit = clamp(maxResults, 1, 1000, 300);
    return evaluate(
      state,
      `(() => {
        const limit = ${limit};
        const escape = value => globalThis.CSS?.escape ? CSS.escape(String(value)) : String(value).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
        const selectorFor = element => {
          if (element.id) return '#' + escape(element.id);
          const parts = [];
          let current = element;
          while (current && current.nodeType === 1 && parts.length < 6) {
            let part = current.tagName.toLowerCase();
            const classes = [...current.classList].slice(0, 2);
            if (classes.length) part += '.' + classes.map(escape).join('.');
            const parent = current.parentElement;
            if (parent) {
              const siblings = [...parent.children].filter(item => item.tagName === current.tagName);
              if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')';
            }
            parts.unshift(part);
            if (current.id) { parts[0] = '#' + escape(current.id); break; }
            current = parent;
          }
          return parts.join(' > ');
        };
        const clean = value => String(value || '').trim().replace(/\\s+/g, ' ').slice(0, 300);
        const details = element => {
          const rect = element.getBoundingClientRect();
          return {
            tag: element.tagName.toLowerCase(),
            selector: selectorFor(element),
            id: element.id || '',
            role: element.getAttribute('role') || '',
            type: element.getAttribute('type') || '',
            name: element.getAttribute('name') || '',
            placeholder: element.getAttribute('placeholder') || '',
            ariaLabel: element.getAttribute('aria-label') || '',
            text: clean(element.innerText || element.value || element.getAttribute('aria-label') || element.getAttribute('title')),
            value: element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? String(element.value || '').slice(0, 300) : '',
            disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
            rect: {x: rect.x, y: rect.y, width: rect.width, height: rect.height},
            visible: rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== 'hidden'
          };
        };
        const all = [...document.querySelectorAll('button,a[href],input,select,textarea,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[contenteditable="true"]')];
        const interactive = all.filter(element => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }).slice(0, limit).map(details);
        const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')].slice(0, limit).map(element => ({
          tag: element.tagName.toLowerCase(),
          text: clean(element.innerText),
          level: Number(element.getAttribute('aria-level') || element.tagName.slice(1) || 0),
          rect: (() => { const rect = element.getBoundingClientRect(); return {x: rect.x, y: rect.y, width: rect.width, height: rect.height}; })()
        }));
        return {
          url: location.href,
          title: document.title,
          readyState: document.readyState,
          viewport: {width: innerWidth, height: innerHeight, devicePixelRatio},
          interactiveCount: all.length,
          interactive,
          headings,
          bodyText: String(document.body?.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 12000)
        };
      })()`
    );
  };

  const screenshot = async ({fullPage = false, ref = null, selector = null} = {}) => {
    const state = stateFor();
    const params = {format: 'png', fromSurface: true, captureBeyondViewport: Boolean(fullPage)};
    if (ref || selector) {
      const box = await resolveElementBox(state, {ref, selector});
      if (!box.rect.width || !box.rect.height) throw Error('Target element has zero size.');
      params.clip = {x: box.rect.x, y: box.rect.y, width: box.rect.width, height: box.rect.height, scale: 1};
    }
    const image = await state.client.send('Page.captureScreenshot', params, state.sessionId, 30000);
    return {
      dataBase64: image.data,
      meta: {
        ...(await pageInfo(state)),
        fullPage: Boolean(fullPage),
        mimeType: 'image/png',
        coordinateUnit: 'CSS pixels relative to the browser viewport',
        logCount: state.logs.length,
        networkCount: state.network.length
      }
    };
  };

  const click = async ({ref, selector, button = 'left', count = 1, expectedVer, expectedLabel, resetLoopBreaker = false}) => {
    const state = stateFor();
    const targetKey = targetKeyFor({ref, selector});
    assertVersionAndLabel(state, {ref, expectedVer});
    checkLoopBreaker(state, {action: 'click', targetKey, resetLoopBreaker});
    const target = await resolveElementBox(state, {ref, selector});
    assertVersionAndLabel(state, {ref, expectedLabel, liveText: target.text});
    if (!target.rect.width || !target.rect.height) throw Error('The selected element is not visible.');
    const beforeSig = await captureProgressSignature(state);
    const x = target.rect.x + target.rect.width / 2;
    const y = target.rect.y + target.rect.height / 2;
    const btn = button === 'right' ? 'right' : 'left';
    const clickCount = clamp(count, 1, 3, 1);
    await state.client.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y}, state.sessionId);
    for (let i = 1; i <= clickCount; i++) {
      await state.client.send('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: btn, buttons: btn === 'right' ? 2 : 1, clickCount: i}, state.sessionId);
      await state.client.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: btn, buttons: 0, clickCount: i}, state.sessionId);
    }
    await sleep(100);
    const afterSig = await captureProgressSignature(state);
    const progressed = recordActionOutcome(state, {action: 'click', targetKey, beforeSig, afterSig});
    return {clicked: target, ref: ref || null, ver: state.pageVer, progressed, ...(await pageInfo(state))};
  };

  const hover = async ({ref, selector, expectedVer, expectedLabel, resetLoopBreaker = false}) => {
    const state = stateFor();
    const targetKey = targetKeyFor({ref, selector});
    assertVersionAndLabel(state, {ref, expectedVer});
    checkLoopBreaker(state, {action: 'hover', targetKey, resetLoopBreaker});
    const target = await resolveElementBox(state, {ref, selector});
    assertVersionAndLabel(state, {ref, expectedLabel, liveText: target.text});
    if (!target.rect.width || !target.rect.height) throw Error('The selected element is not visible.');
    const beforeSig = await captureProgressSignature(state);
    let beforeKeys = new Set();
    try {
      const beforeItems = await evaluate(state, scanVisibleInteractiveScript);
      if (Array.isArray(beforeItems)) beforeKeys = new Set(beforeItems.map(i => i.key));
    } catch {}
    const x = target.rect.x + target.rect.width / 2;
    const y = target.rect.y + target.rect.height / 2;
    await state.client.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y}, state.sessionId);
    await sleep(120);
    let appeared = [];
    try {
      const afterItems = await evaluate(state, scanVisibleInteractiveScript);
      if (Array.isArray(afterItems)) {
        appeared = afterItems
          .filter(item => !beforeKeys.has(item.key))
          .slice(0, 30)
          .map(({key: _k, ...rest}) => rest);
      }
    } catch {}
    if (appeared.length > 0) {
      bumpPageVer(state);
      try {
        const {nodes = []} = await state.client.send('Accessibility.getFullAXTree', {}, state.sessionId);
        const existingBackendIds = new Set([...state.refs.values()].map(r => r.backendDOMNodeId));
        let seq = Number.isInteger(state.nextRefSeq) ? state.nextRefSeq : state.refs.size;
        for (const item of appeared) {
          const itemNorm = normalizeLabel(item.text);
          const itemRole = String(item.role || '').toLowerCase();
          const match = nodes.find(n => {
            if (n.ignored || !Number.isInteger(n.backendDOMNodeId)) return false;
            if (existingBackendIds.has(n.backendDOMNodeId)) return false;
            const nRole = String(n.role?.value || '').toLowerCase();
            if (!INTERACTIVE_ROLES.has(nRole)) return false;
            const nName = normalizeLabel(n.name?.value || '');
            if (itemNorm && nName) {
              return nName === itemNorm && (!itemRole || nRole === itemRole || nRole.includes(itemRole) || itemRole.includes(nRole));
            }
            return false;
          });
          if (match) {
            seq += 1;
            const newRef = `@e${seq}`;
            const rec = {
              backendDOMNodeId: match.backendDOMNodeId,
              role: String(match.role?.value || '').toLowerCase(),
              name: String(match.name?.value || '').trim().replace(/\s+/g, ' ').slice(0, 200),
              targetId: state.targetId,
              ver: state.pageVer
            };
            state.refs.set(newRef, rec);
            existingBackendIds.add(match.backendDOMNodeId);
            item.ref = newRef;
          }
        }
        state.nextRefSeq = seq;
      } catch {}
    }
    const afterSig = await captureProgressSignature(state);
    const progressed = recordActionOutcome(state, {
      action: 'hover',
      targetKey,
      beforeSig,
      afterSig,
      extraProgressed: appeared.length > 0
    });
    return {
      hovered: target,
      ref: ref || null,
      ver: state.pageVer,
      progressed,
      visibleDelta: {appearedCount: appeared.length, appeared},
      ...(await pageInfo(state))
    };
  };

  const selectOption = async ({ref, selector, value, label, expectedVer, expectedLabel, resetLoopBreaker = false}) => {
    const state = stateFor();
    const targetKey = targetKeyFor({ref, selector, value, label});
    assertVersionAndLabel(state, {ref, expectedVer});
    checkLoopBreaker(state, {action: 'select', targetKey, resetLoopBreaker});
    if (expectedLabel) {
      const box = await resolveElementBox(state, {ref, selector});
      assertVersionAndLabel(state, {ref, expectedLabel, liveText: box.text});
    }
    const beforeSig = await captureProgressSignature(state);
    const fn = `function(val, lbl) {
      const el = this;
      if (!(el instanceof HTMLSelectElement)) throw new Error('Target element is not a <select>.');
      const opts = [...el.options];
      const match = val !== null && val !== undefined
        ? opts.find(o => o.value === String(val))
        : opts.find(o => o.text.trim() === String(lbl || '').trim());
      if (!match) throw new Error('No matching option found.');
      el.value = match.value;
      el.dispatchEvent(new Event('input', {bubbles: true}));
      el.dispatchEvent(new Event('change', {bubbles: true}));
      return {value: match.value, label: match.text.trim()};
    }`;
    let selected;
    if (ref) {
      selected = await callOnRef(state, ref, fn, [value ?? null, label ?? null]);
    } else if (typeof selector === 'string' && selector.trim()) {
      selected = await evaluate(
        state,
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) throw new Error('No element matched selector: ' + ${JSON.stringify(selector)});
          return (${fn}).call(el, ${JSON.stringify(value ?? null)}, ${JSON.stringify(label ?? null)});
        })()`
      );
    } else {
      throw Error('Either ref or selector is required.');
    }
    const afterSig = await captureProgressSignature(state);
    const progressed = recordActionOutcome(state, {action: 'select', targetKey, beforeSig, afterSig});
    return {selected, ver: state.pageVer, progressed, ...(await pageInfo(state))};
  };

  const type = async ({ref, selector, text, replace = true, expectedVer, expectedLabel, resetLoopBreaker = false}) => {
    const state = stateFor();
    if (typeof text !== 'string') throw Error('text must be a string.');
    const targetKey = targetKeyFor({ref, selector});
    assertVersionAndLabel(state, {ref, expectedVer});
    checkLoopBreaker(state, {action: 'type', targetKey, resetLoopBreaker});
    if (expectedLabel) {
      const box = await resolveElementBox(state, {ref, selector});
      assertVersionAndLabel(state, {ref, expectedLabel, liveText: box.text});
    }
    const beforeSig = await captureProgressSignature(state);
    const focusFn = `function(shouldReplace) {
      const el = this;
      if (!el || el.nodeType !== 1) throw new Error('Target is not an element.');
      el.scrollIntoView({block: 'center', inline: 'center'});
      el.focus();
      const beforeVal = (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
        ? String(el.value || '')
        : (el.isContentEditable ? String(el.textContent || '') : '');
      if (shouldReplace) {
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, ''); else el.value = '';
          el.dispatchEvent(new Event('input', {bubbles: true}));
        } else if (el.isContentEditable) {
          el.textContent = '';
          el.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'deleteContentBackward'}));
        }
      }
      return {tag: el.tagName.toLowerCase(), id: el.id || '', name: el.getAttribute?.('name') || '', beforeVal};
    }`;
    const target = ref
      ? await callOnRef(state, ref, focusFn, [Boolean(replace)])
      : await (async () => {
          if (typeof selector !== 'string' || !selector.trim()) throw Error('Either ref or selector is required.');
          return evaluate(
            state,
            `(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (!el) throw new Error('No element matched selector: ' + ${JSON.stringify(selector)});
              return (${focusFn}).call(el, ${Boolean(replace)});
            })()`
          );
        })();
    if (text) await state.client.send('Input.insertText', {text}, state.sessionId);
    const changeFn = `function() {
      this?.dispatchEvent?.(new Event('change', {bubbles: true}));
      const afterVal = (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement)
        ? String(this.value || '')
        : (this?.isContentEditable ? String(this.textContent || '') : '');
      return {afterVal};
    }`;
    const afterRes = ref
      ? await callOnRef(state, ref, changeFn)
      : await evaluate(
          state,
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            return el ? (${changeFn}).call(el) : {afterVal: ''};
          })()`
        );
    const afterSig = await captureProgressSignature(state);
    const valueChanged = target?.beforeVal !== undefined && afterRes?.afterVal !== undefined && target.beforeVal !== afterRes.afterVal;
    const progressed = recordActionOutcome(state, {action: 'type', targetKey, beforeSig, afterSig, extraProgressed: valueChanged});
    return {typed: target, ref: ref || null, characters: [...text].length, ver: state.pageVer, progressed, ...(await pageInfo(state))};
  };

  const scroll = async ({dx = 0, dy = 400, ref = null, selector = null, expectedVer} = {}) => {
    const state = stateFor();
    assertVersionAndLabel(state, {ref, expectedVer});
    if (ref || selector) {
      const target = await resolveElementBox(state, {ref, selector});
      return {scrolledTo: target, ...(await pageInfo(state))};
    }
    const pos = await evaluate(
      state,
      `(() => { window.scrollBy(${Number(dx) || 0}, ${Number(dy) || 0}); return {scrollX: window.scrollX, scrollY: window.scrollY}; })()`
    );
    return {...pos, ...(await pageInfo(state))};
  };

  const press = async ({key, modifiers = [], expectedVer, resetLoopBreaker = false}) => {
    const state = stateFor();
    assertVersionAndLabel(state, {expectedVer});
    const targetKey = targetKeyFor({key, modifiers});
    checkLoopBreaker(state, {action: 'press', targetKey, resetLoopBreaker});
    const beforeSig = await captureProgressSignature(state);
    const definitions = {
      Enter: {key: 'Enter', code: 'Enter', keyCode: 13},
      Tab: {key: 'Tab', code: 'Tab', keyCode: 9},
      Escape: {key: 'Escape', code: 'Escape', keyCode: 27},
      Backspace: {key: 'Backspace', code: 'Backspace', keyCode: 8},
      Delete: {key: 'Delete', code: 'Delete', keyCode: 46},
      Space: {key: ' ', code: 'Space', keyCode: 32},
      ArrowLeft: {key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37},
      ArrowUp: {key: 'ArrowUp', code: 'ArrowUp', keyCode: 38},
      ArrowRight: {key: 'ArrowRight', code: 'ArrowRight', keyCode: 39},
      ArrowDown: {key: 'ArrowDown', code: 'ArrowDown', keyCode: 40},
      Home: {key: 'Home', code: 'Home', keyCode: 36},
      End: {key: 'End', code: 'End', keyCode: 35},
      PageUp: {key: 'PageUp', code: 'PageUp', keyCode: 33},
      PageDown: {key: 'PageDown', code: 'PageDown', keyCode: 34}
    };
    const definition = definitions[key];
    if (!definition) throw Error('Unsupported key: ' + key);
    const bits = {ALT: 1, CTRL: 2, META: 4, SHIFT: 8};
    const modifierBits = (modifiers || []).reduce((value, item) => value | (bits[String(item).toUpperCase()] || 0), 0);
    const params = {
      key: definition.key,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
      nativeVirtualKeyCode: definition.keyCode,
      modifiers: modifierBits
    };
    await state.client.send('Input.dispatchKeyEvent', {type: 'rawKeyDown', ...params}, state.sessionId);
    await state.client.send('Input.dispatchKeyEvent', {type: 'keyUp', ...params}, state.sessionId);
    const afterSig = await captureProgressSignature(state);
    const progressed = recordActionOutcome(state, {action: 'press', targetKey, beforeSig, afterSig});
    return {pressed: key, modifiers, ver: state.pageVer, progressed, ...(await pageInfo(state))};
  };

  const wait = async ({selector = null, text = null, networkIdleMs = null, ms = null, timeoutMs = 15000} = {}) => {
    const state = stateFor();
    const limit = clamp(timeoutMs, 200, 60000, 15000);
    if (Number.isFinite(Number(ms)) && Number(ms) > 0) {
      await sleep(Math.min(Number(ms), limit));
      return {waited: 'ms', ms: Math.min(Number(ms), limit), ...(await pageInfo(state))};
    }
    const deadline = Date.now() + limit;
    let idleSince = null;
    while (Date.now() < deadline) {
      if (selector) {
        const found = await evaluate(state, `Boolean(document.querySelector(${JSON.stringify(selector)}))`);
        if (found) return {waited: 'selector', selector, ...(await pageInfo(state))};
      } else if (text) {
        const found = await evaluate(state, `String(document.body?.innerText || '').includes(${JSON.stringify(text)})`);
        if (found) return {waited: 'text', text, ...(await pageInfo(state))};
      } else if (Number.isFinite(Number(networkIdleMs))) {
        const targetIdle = clamp(networkIdleMs, 100, 10000, 500);
        if (state.inflightRequests.size === 0) {
          if (idleSince === null) idleSince = Date.now();
          if (Date.now() - idleSince >= targetIdle) {
            return {waited: 'networkIdle', networkIdleMs: targetIdle, ...(await pageInfo(state))};
          }
        } else {
          idleSince = null;
        }
      } else {
        throw Error('wait requires selector, text, networkIdleMs, or ms.');
      }
      await sleep(100);
    }
    throw Error(`Browser wait timed out after ${limit}ms.`);
  };

  const network = ({limit = 100, clear = false, urlContains = '', resourceType = '', statusMin = null, statusMax = null, failedOnly = false} = {}) => {
    const state = stateFor();
    let entries = state.network.map(({startMonoMs: _m, ...rest}) => rest);
    if (urlContains) entries = entries.filter(e => e.url.includes(urlContains));
    if (resourceType) entries = entries.filter(e => e.resourceType.toLowerCase() === String(resourceType).toLowerCase());
    if (Number.isInteger(statusMin)) entries = entries.filter(e => Number(e.status) >= statusMin);
    if (Number.isInteger(statusMax)) entries = entries.filter(e => Number(e.status) <= statusMax);
    if (failedOnly) entries = entries.filter(e => e.failed || Number(e.status) >= 400);
    const count = clamp(limit, 1, MAX_NETWORK_ENTRIES, 100);
    const sliced = entries.slice(-count);
    if (clear) {
      state.network = [];
      state.networkById.clear();
    }
    return {count: sliced.length, totalCaptured: state.network.length, inflight: state.inflightRequests.size, requests: sliced};
  };

  const networkBody = async ({requestId}) => {
    const state = stateFor();
    if (typeof requestId !== 'string' || !requestId.trim()) throw Error('requestId is required.');
    const res = await state.client.send('Network.getResponseBody', {requestId}, state.sessionId);
    const body = typeof res.body === 'string' ? res.body : '';
    const truncated = body.length > 65536;
    return {
      requestId,
      base64Encoded: Boolean(res.base64Encoded),
      truncated,
      bytes: body.length,
      body: truncated ? body.slice(0, 65536) : body
    };
  };

  const tabs = async ({op = 'list', url = 'about:blank', targetId = null} = {}) => {
    const state = stateFor();
    if (op === 'list') {
      const {targetInfos = []} = await state.client.send('Target.getTargets');
      const pages = targetInfos
        .filter(t => t.type === 'page')
        .map(t => ({targetId: t.targetId, url: t.url, title: t.title, active: t.targetId === state.targetId}));
      return {count: pages.length, activeTargetId: state.targetId, tabs: pages};
    }
    if (op === 'new') {
      const targetUrl = normalizeUrl(url, {allowBlank: true});
      const created = await state.client.send('Target.createTarget', {url: targetUrl});
      const attached = await state.client.send('Target.attachToTarget', {targetId: created.targetId, flatten: true});
      state.targetId = created.targetId;
      state.sessionId = attached.sessionId;
      bumpPageVer(state, {clearRefs: true, clearHistory: true});
      await enableSessionDomains(state);
      return {created: true, targetId: state.targetId, ver: state.pageVer, ...(await pageInfo(state))};
    }
    if (op === 'switch') {
      if (!targetId) throw Error('tabs switch requires targetId.');
      const attached = await state.client.send('Target.attachToTarget', {targetId, flatten: true});
      state.targetId = targetId;
      state.sessionId = attached.sessionId;
      bumpPageVer(state, {clearRefs: true, clearHistory: true});
      await enableSessionDomains(state);
      return {switched: true, targetId: state.targetId, ver: state.pageVer, ...(await pageInfo(state))};
    }
    if (op === 'close') {
      const idToClose = targetId || state.targetId;
      await state.client.send('Target.closeTarget', {targetId: idToClose});
      if (idToClose === state.targetId) {
        bumpPageVer(state, {clearRefs: true, clearHistory: true});
        state.targetId = null;
        state.sessionId = null;
      }
      return {closed: true, targetId: idToClose, ver: state.pageVer};
    }
    throw Error('Unsupported tabs op. Use list, new, switch, or close.');
  };

  const cookies = async ({op = 'get', urls = undefined, cookie = null} = {}) => {
    const state = stateFor();
    if (op === 'get') {
      const params = Array.isArray(urls) && urls.length ? {urls} : {};
      const res = await state.client.send('Network.getCookies', params, state.sessionId);
      return {count: (res.cookies || []).length, cookies: res.cookies || []};
    }
    if (op === 'set') {
      if (!cookie || typeof cookie !== 'object' || !cookie.name || cookie.value === undefined) {
        throw Error('cookies set requires cookie object with name and value.');
      }
      const res = await state.client.send('Network.setCookie', cookie, state.sessionId);
      return {success: Boolean(res.success)};
    }
    if (op === 'clear') {
      await state.client.send('Network.clearBrowserCookies', {}, state.sessionId);
      return {cleared: true};
    }
    throw Error('Unsupported cookies op. Use get, set, or clear.');
  };

  const resize = async ({width = 1440, height = 1000, mobile = false, deviceScaleFactor = 1} = {}) => {
    const state = stateFor();
    const w = clamp(width, 320, 3840, 1440);
    const h = clamp(height, 240, 2160, 1000);
    await state.client.send(
      'Emulation.setDeviceMetricsOverride',
      {width: w, height: h, deviceScaleFactor: clamp(deviceScaleFactor, 1, 3, 1), mobile: Boolean(mobile)},
      state.sessionId
    );
    return {resized: true, ...(await pageInfo(state))};
  };

  const consoleLogs = ({limit = 200, clear = false} = {}) => {
    const state = stateFor();
    const count = clamp(limit, 1, MAX_LOG_ENTRIES, 200);
    const logs = state.logs.slice(-count);
    if (clear) state.logs = [];
    return {count: logs.length, logs};
  };

  const close = async () => {
    if (!runtime) return {closed: false, running: false};
    const state = runtime;
    runtime = null;
    if (state.attachedExternal) {
      state.client?.close();
      return {closed: true, detachedExternal: true, running: false};
    }
    try { await state.client?.send('Browser.close', {}, undefined, 3000); } catch {}
    try { process.kill(-state.child.pid, 'SIGTERM'); } catch {
      try { state.child.kill('SIGTERM'); } catch {}
    }
    await sleep(300);
    if (!state.exited) {
      try { process.kill(-state.child.pid, 'SIGKILL'); } catch {}
    }
    return {closed: true, running: false, pid: state.child.pid};
  };

  const closeSync = () => {
    if (!runtime) return;
    const state = runtime;
    runtime = null;
    if (!state.attachedExternal && state.child) {
      try { process.kill(-state.child.pid, 'SIGKILL'); } catch {
        try { state.child.kill('SIGKILL'); } catch {}
      }
    }
    state.client?.close();
  };

  const execute = async args => {
    const action = typeof args?.action === 'string' ? args.action : '';
    if (action === 'launch') return launch(args);
    if (action === 'status') return status();
    if (action === 'navigate') return navigate(stateFor(), args.url, args.timeoutMs);
    if (action === 'snapshot') return snapshot(args);
    if (action === 'inspect') return inspect(args);
    if (action === 'screenshot') return screenshot(args);
    if (action === 'click') return click(args);
    if (action === 'hover') return hover(args);
    if (action === 'select') return selectOption(args);
    if (action === 'type') return type(args);
    if (action === 'scroll') return scroll(args);
    if (action === 'press') return press(args);
    if (action === 'wait') return wait(args);
    if (action === 'network') return network(args);
    if (action === 'network_body') return networkBody(args);
    if (action === 'tabs') return tabs(args);
    if (action === 'cookies') return cookies(args);
    if (action === 'resize') return resize(args);
    if (action === 'eval') {
      const expression = typeof args.expression === 'string' ? args.expression : '';
      if (!expression.trim()) throw Error('expression is required.');
      return {value: await evaluate(stateFor(), expression, args.timeoutMs || 30000)};
    }
    if (action === 'console') return consoleLogs(args);
    if (action === 'close') return close();
    throw Error('Unsupported mac_browser action.');
  };

  return {execute, status, close, closeSync};
}
