import test from 'node:test';
import assert from 'node:assert/strict';
import { createMacBrowserService } from '../mac-browser.mjs';

function makeMockBrowserRuntime({
  url = 'https://example.com/page',
  title = 'Test Page',
  axNodes = null,
  hoverRevealsMenu = false,
  mutateOnAction = false
} = {}) {
  const listeners = new Map();
  let hovered = false;
  let clickCount = 0;

  const baseNodes = axNodes || [
    {
      ignored: false,
      role: { value: 'button' },
      name: { value: 'Submit Order' },
      backendDOMNodeId: 101,
      properties: []
    },
    {
      ignored: false,
      role: { value: 'button' },
      name: { value: 'More Menu' },
      backendDOMNodeId: 102,
      properties: []
    }
  ];

  const menuNodes = [
    ...baseNodes,
    {
      ignored: false,
      role: { value: 'menuitem' },
      name: { value: 'Delete Item' },
      backendDOMNodeId: 201,
      properties: []
    }
  ];

  const state = {
    id: 'mock-browser',
    child: null,
    attachedExternal: true,
    targetId: 'tab-1',
    sessionId: 'sess-1',
    logs: [],
    network: [],
    networkById: new Map(),
    inflightRequests: new Set(),
    refs: new Map(),
    snapshotSeq: 0,
    nextRefSeq: 0,
    pageVer: 0,
    actionHistory: [],
    exited: false,
    client: {
      on(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      async send(method, params) {
        if (method === 'Accessibility.getFullAXTree') {
          return { nodes: hovered && hoverRevealsMenu ? menuNodes : baseNodes };
        }
        if (method === 'DOM.resolveNode') {
          return { object: { objectId: `obj-${params.backendNodeId}` } };
        }
        if (method === 'Runtime.callFunctionOn') {
          if (params.objectId === 'obj-101') {
            return { result: { value: { tag: 'button', text: 'Submit Order', rect: { x: 10, y: 10, width: 100, height: 32 } } } };
          }
          if (params.objectId === 'obj-102') {
            return { result: { value: { tag: 'button', text: 'More Menu', rect: { x: 120, y: 10, width: 80, height: 32 } } } };
          }
          return { result: { value: { tag: 'button', text: 'Unknown', rect: { x: 10, y: 10, width: 50, height: 20 } } } };
        }
        if (method === 'Input.dispatchMouseEvent') {
          if (params.type === 'mouseMoved' && hoverRevealsMenu && params.x >= 120) {
            hovered = true;
          }
          if (params.type === 'mouseReleased') {
            clickCount += 1;
          }
          return {};
        }
        if (method === 'Input.dispatchKeyEvent') {
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          // scanVisibleInteractiveScript detection
          if (expr.includes('menuitemcheckbox')) {
            const base = [
              { key: 'button|Submit Order|#submit|12|12', tag: 'button', role: 'button', text: 'Submit Order', selector: '#submit', rect: { x: 10, y: 10, width: 100, height: 32 } },
              { key: 'button|More Menu|#more|120|12', tag: 'button', role: 'button', text: 'More Menu', selector: '#more', rect: { x: 120, y: 10, width: 80, height: 32 } }
            ];
            if (hovered && hoverRevealsMenu) {
              base.push({ key: 'menuitem|Delete Item|#del|120|44', tag: 'div', role: 'menuitem', text: 'Delete Item', selector: '#del', rect: { x: 120, y: 44, width: 100, height: 28 } });
            }
            return { result: { value: base } };
          }
          // captureProgressSignature detection
          if (expr.includes('interactiveCount')) {
            return {
              result: {
                value: {
                  url,
                  title,
                  bodyLen: mutateOnAction ? 100 + clickCount : 100,
                  scrollY: 0,
                  activeTag: 'BODY',
                  interactiveCount: hovered && hoverRevealsMenu ? 3 : 2
                }
              }
            };
          }
          // pageInfo detection
          return {
            result: {
              value: {
                url,
                title,
                readyState: 'complete',
                viewport: { width: 1280, height: 800, devicePixelRatio: 2 },
                activeElement: null
              }
            }
          };
        }
        return {};
      },
      close() {}
    }
  };
  return state;
}

test('mac_browser V2.1 enforces expectedVer and tabId mismatch guards', async () => {
  const rt = makeMockBrowserRuntime();
  const browser = createMacBrowserService({ attachRuntime: rt });
  const snap = await browser.execute({ action: 'snapshot' });
  assert.equal(snap.tabId, 'tab-1');
  assert.equal(snap.ver, 0);
  assert.equal(snap.refCount, 2);

  await assert.rejects(
    () => browser.execute({ action: 'click', ref: '@e1', expectedVer: 99 }),
    /STALE_VER/
  );

  // Simulate ref belonging to a different tab
  const rec = rt.refs.get('@e1');
  rec.targetId = 'tab-other';
  await assert.rejects(
    () => browser.execute({ action: 'click', ref: '@e1' }),
    /STALE_TAB_REF/
  );
});

test('mac_browser V2.1 enforces expectedLabel mismatch guard before clicking', async () => {
  const rt = makeMockBrowserRuntime();
  const browser = createMacBrowserService({ attachRuntime: rt });
  await browser.execute({ action: 'snapshot' });

  await assert.rejects(
    () => browser.execute({ action: 'click', ref: '@e1', expectedLabel: 'Cancel' }),
    /LABEL_MISMATCH/
  );

  // Reverse substring ("Sub") should pass only when actual includes want;
  // a longer expectedLabel that happens to contain actual ("Submit Order Now") must NOT pass.
  await assert.rejects(
    () => browser.execute({ action: 'click', ref: '@e1', expectedLabel: 'Submit Order Now' }),
    /LABEL_MISMATCH/
  );

  const ok = await browser.execute({ action: 'click', ref: '@e1', expectedLabel: 'submit order' });
  assert.equal(ok.ref, '@e1');
  assert.equal(ok.ver, 0);
});

test('mac_browser V2.1 loop_breaker persists across snapshot and catches alternating no-progress loops', async () => {
  const rt = makeMockBrowserRuntime({ mutateOnAction: false });
  const browser = createMacBrowserService({ attachRuntime: rt });
  await browser.execute({ action: 'snapshot' });

  await browser.execute({ action: 'click', ref: '@e1' });
  // Taking a snapshot must NOT reset loop breaker history
  await browser.execute({ action: 'snapshot' });
  await browser.execute({ action: 'click', ref: '@e2' });
  await browser.execute({ action: 'click', ref: '@e1' });
  await assert.rejects(
    () => browser.execute({ action: 'click', ref: '@e1' }),
    /LOOP_BREAKER/
  );
});

test('mac_browser V2.1 press distinguishes modifiers in loop_breaker keys', async () => {
  const rt = makeMockBrowserRuntime({ mutateOnAction: false });
  const browser = createMacBrowserService({ attachRuntime: rt });
  await browser.execute({ action: 'press', key: 'Tab' });
  await browser.execute({ action: 'press', key: 'Tab', modifiers: ['SHIFT'] });
  await browser.execute({ action: 'press', key: 'Tab' });
  await assert.rejects(
    () => browser.execute({ action: 'press', key: 'Tab' }),
    /LOOP_BREAKER/
  );
});

test('mac_browser V2.1 loop_breaker trips on 2 same-action and 3 same-target no-progress attempts and resets cleanly', async () => {
  const rt = makeMockBrowserRuntime({ mutateOnAction: false });
  const browser = createMacBrowserService({ attachRuntime: rt });
  await browser.execute({ action: 'snapshot' });

  const r1 = await browser.execute({ action: 'click', ref: '@e1' });
  assert.equal(r1.progressed, false);
  const r2 = await browser.execute({ action: 'click', ref: '@e1' });
  assert.equal(r2.progressed, false);

  await assert.rejects(
    () => browser.execute({ action: 'click', ref: '@e1' }),
    /LOOP_BREAKER/
  );

  // Reset breaker and verify 3 mixed no-progress actions on same target also trip
  await browser.execute({ action: 'click', ref: '@e1', resetLoopBreaker: true });
  await browser.execute({ action: 'hover', ref: '@e1' });
  await browser.execute({ action: 'type', ref: '@e1', text: '' });
  await assert.rejects(
    () => browser.execute({ action: 'hover', ref: '@e1' }),
    /LOOP_BREAKER/
  );
});

test('mac_browser V2.1 hover returns visibleDelta.appeared with newly bound @eN refs and bumps ver', async () => {
  const rt = makeMockBrowserRuntime({ hoverRevealsMenu: true });
  const browser = createMacBrowserService({ attachRuntime: rt });
  const snap = await browser.execute({ action: 'snapshot' });
  assert.equal(snap.ver, 0);

  const res = await browser.execute({ action: 'hover', ref: '@e2', expectedLabel: 'More Menu' });
  assert.equal(res.progressed, true);
  assert.equal(res.ver, 1);
  assert.equal(res.visibleDelta.appearedCount, 1);
  assert.equal(res.visibleDelta.appeared[0].text, 'Delete Item');
  assert.equal(res.visibleDelta.appeared[0].ref, '@e3');
  assert.ok(rt.refs.has('@e3'));
  assert.equal(rt.refs.get('@e3').name, 'Delete Item');
});
