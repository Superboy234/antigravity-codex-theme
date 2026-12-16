/**
 * tests/telemetry-toolbar-layout.test.mjs — Status bar toolbar discovery, dropdown stability & hysteresis tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

class FakeClassList {
  constructor(el) {
    this.el = el;
  }
  _list() {
    return String(this.el.className || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  }
  contains(cls) {
    return this._list().includes(cls);
  }
  add(...names) {
    const set = new Set(this._list());
    for (const n of names) if (n) set.add(n);
    this.el.className = Array.from(set).join(' ');
  }
  remove(...names) {
    const removeSet = new Set(names);
    this.el.className = this._list()
      .filter((c) => !removeSet.has(c))
      .join(' ');
  }
}

class FakeElement {
  constructor(tag, opts = {}) {
    this.nodeType = 1;
    this.tagName = String(tag || 'DIV').toUpperCase();
    this.id = opts.id || '';
    this.className = opts.className || '';
    this.attrs = new Map(Object.entries(opts.attrs || {}));
    if (this.id) this.attrs.set('id', this.id);
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.style = { display: '' };
    this._computedStyle = Object.assign(
      { display: 'block', flexDirection: 'row' },
      opts.computedStyle || {}
    );
    this._width = typeof opts.width === 'number' ? opts.width : 0;
    this._height = typeof opts.height === 'number' ? opts.height : 28;
    this._scrollWidth = typeof opts.scrollWidth === 'number' ? opts.scrollWidth : 0;
    this._innerHTML = '';
    this.textContent = opts.textContent || '';
    this._listeners = new Map();
    this.classList = new FakeClassList(this);
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur._isRoot) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  get firstElementChild() {
    return this.children[0] || null;
  }

  get lastElementChild() {
    return this.children[this.children.length - 1] || null;
  }

  get nextSibling() {
    return this.nextElementSibling;
  }

  get nextElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length
      ? this.parentElement.children[idx + 1]
      : null;
  }

  get scrollWidth() {
    return this._scrollWidth;
  }

  set scrollWidth(v) {
    this._scrollWidth = v;
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(html) {
    this._innerHTML = String(html || '');
    if (this.id === 'ag-live-metrics-pill' || this.classList.contains('ag-live-metrics-pill')) {
      const hasSpan = this.children.some((c) => c.classList.contains('ag-live-metrics-text'));
      if (!hasSpan && this._innerHTML.includes('ag-live-metrics-text')) {
        const span = new FakeElement('SPAN', {
          id: this.id === 'ag-live-metrics-pill' ? 'ag-live-metrics-text' : '',
          className: 'ag-live-metrics-text',
          scrollWidth: 190
        });
        this.appendChild(span);
      }
    }
  }

  appendChild(child) {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, refNode) {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    child.parentNode = this;
    if (!refNode) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(refNode);
    if (idx === -1) {
      this.children.push(child);
    } else {
      this.children.splice(idx, 0, child);
    }
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
    child.parentElement = null;
    child.parentNode = null;
    return child;
  }

  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
  }

  prepend(child) {
    return this.insertBefore(child, this.children[0] || null);
  }

  contains(target) {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  setAttribute(k, v) {
    const val = String(v);
    this.attrs.set(k, val);
    if (k === 'id') this.id = val;
    if (k === 'class') this.className = val;
  }

  getAttribute(k) {
    if (k === 'id') return this.id || null;
    if (k === 'class') return this.className || null;
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }

  hasAttribute(k) {
    return this.getAttribute(k) !== null;
  }

  removeAttribute(k) {
    this.attrs.delete(k);
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  }
  dispatchEvent(evt) {
    const list = this._listeners.get(evt.type) || [];
    for (const fn of list.slice()) fn(evt);
  }

  getBoundingClientRect() {
    return {
      width: this._width,
      height: this._height,
      top: 600,
      bottom: 600 + this._height,
      left: 0,
      right: this._width
    };
  }

  matches(selector) {
    const parts = String(selector || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sel of parts) {
      let rest = sel;
      let ok = true;
      while (rest.length > 0) {
        if (rest[0] === '.') {
          const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
          if (!m || !this.classList.contains(m[1])) {
            ok = false;
            break;
          }
          rest = rest.slice(m[0].length);
        } else if (rest[0] === '#') {
          const m = rest.match(/^#((?:\\.|[a-zA-Z0-9_-])+)/);
          if (!m || this.id !== m[1].replace(/\\/g, '')) {
            ok = false;
            break;
          }
          rest = rest.slice(m[0].length);
        } else if (rest[0] === '[') {
          const endIdx = rest.indexOf(']');
          if (endIdx === -1) {
            ok = false;
            break;
          }
          const inner = rest.slice(1, endIdx);
          const eq = inner.indexOf('=');
          if (eq === -1) {
            if (!this.hasAttribute(inner.trim())) {
              ok = false;
              break;
            }
          } else {
            const attrName = inner.slice(0, eq).trim();
            const attrVal = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
            if (this.getAttribute(attrName) !== attrVal) {
              ok = false;
              break;
            }
          }
          rest = rest.slice(endIdx + 1);
        } else {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      for (const ch of node.children) {
        if (ch.matches(selector)) out.push(ch);
        visit(ch);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function buildComposerDom({ withExplicitFooter = true, boxWidth = 768, footerWidth = 754, modelWidth = 174, rightWidth = 256 } = {}) {
  const body = new FakeElement('BODY');
  body._isRoot = true;

  const cid = '58b8db37-d172-4d42-b1dd-19915dba962e';
  const convView = new FakeElement('DIV', {
    attrs: { 'data-testid': 'conversation-view', 'data-cascade-id': cid }
  });
  body.appendChild(convView);

  const inputBox = new FakeElement('DIV', {
    id: 'antigravity.agentSidePanelInputBox',
    className: 'surface-composer relative flex flex-col',
    computedStyle: { display: 'flex', flexDirection: 'column' },
    width: boxWidth
  });
  convView.appendChild(inputBox);

  const card = new FakeElement('DIV', {
    className: 'surface-composer-card relative flex flex-col',
    computedStyle: { display: 'flex', flexDirection: 'column' },
    width: boxWidth - 4
  });
  inputBox.appendChild(card);

  const editorRow = new FakeElement('DIV', {
    className: 'relative w-full',
    computedStyle: { display: 'block' },
    width: footerWidth
  });
  card.appendChild(editorRow);

  const footer = new FakeElement('DIV', {
    className: withExplicitFooter
      ? 'agy-composer-footer flex w-full items-center justify-between gap-1 p-0.5'
      : 'flex w-full items-center justify-between gap-1 p-0.5',
    attrs: withExplicitFooter ? { 'data-agent-composer-root': '' } : {},
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: footerWidth
  });
  card.appendChild(footer);

  const leftGroup = new FakeElement('DIV', {
    className: 'flex min-w-0 flex-1 items-center gap-0',
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: footerWidth - rightWidth - 8
  });
  footer.appendChild(leftGroup);

  const plusBtn = new FakeElement('BUTTON', { width: 28 });
  const hiddenInput = new FakeElement('INPUT', { className: 'hidden', width: 0 });
  leftGroup.appendChild(plusBtn);
  leftGroup.appendChild(hiddenInput);

  // Antigravity 2.34.0's 4 nested wrappers around [data-testid="model-selector-trigger"]
  const depth4 = new FakeElement('DIV', {
    className: 'flex items-center gap-0 min-w-0',
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: modelWidth
  });
  const depth3 = new FakeElement('DIV', {
    className: 'flex items-center gap-1 min-w-0',
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: modelWidth
  });
  const depth2 = new FakeElement('DIV', {
    className: 'min-w-0 no-focus-agent-input',
    computedStyle: { display: 'block', flexDirection: 'row' },
    width: modelWidth
  });
  const depth1 = new FakeElement('DIV', {
    className: 'min-w-0',
    computedStyle: { display: 'block', flexDirection: 'row' },
    width: modelWidth
  });
  const modelTrigger = new FakeElement('BUTTON', {
    attrs: { 'data-testid': 'model-selector-trigger' },
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: modelWidth,
    textContent: 'Gemini 4 Neon Extra High'
  });

  leftGroup.appendChild(depth4);
  depth4.appendChild(depth3);
  depth3.appendChild(depth2);
  depth2.appendChild(depth1);
  depth1.appendChild(modelTrigger);

  const rightGroup = new FakeElement('DIV', {
    className: 'shrink-0 flex items-center gap-0.5',
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: rightWidth
  });
  footer.appendChild(rightGroup);

  return { body, cid, inputBox, card, footer, leftGroup, rightGroup, depth4, depth3, depth2, depth1, modelTrigger };
}

function mountTelemetryBundle(dom, bootOverrides = {}) {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const parts = ['00-head.js', '30-antigravity-probe.js', '40-status-machine.js', '50-telemetry-ui.js', '90-tail.js'];
  const head = new FakeElement('HEAD');
  head._isRoot = true;

  const fakeDocument = {
    head,
    body: dom.body,
    hidden: false,
    documentElement: new FakeElement('HTML'),
    getElementById(id) {
      if (head.id === id) return head;
      const inHead = head.querySelector('#' + id);
      if (inHead) return inHead;
      return dom.body.querySelector('#' + id);
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
    querySelector(sel) {
      return dom.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return dom.body.querySelectorAll(sel);
    },
    addEventListener() {},
    removeEventListener() {}
  };

  let roCallback = null;
  const roInstances = [];
  let rafQueue = [];
  const requestedMetricsSigs = [];
  const timers = new Map();
  let nextTimerId = 1;
  const winListeners = new Map();
  const dispatchedWinEvents = [];
  const bootPayload = Object.assign(
    {
      version: 'test',
      modules: { theme: false, i18n: false, metrics: true, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false },
      themeMode: 'auto',
      i18nLocale: 'zh-CN',
      telemetryLayout: 'compact',
      css: '',
      i18n: { exact: {}, prefix: [], substring: [] }
    },
    bootOverrides
  );

  const locationObj = { pathname: '/c/' + dom.cid };
  const fakeWindow = {
    document: fakeDocument,
    location: locationObj,
    navigator: { onLine: true },
    innerWidth: 1280,
    innerHeight: 800,
    history: {
      pushState(_state, _title, url) {
        if (typeof url === 'string' && url) locationObj.pathname = url.split('?')[0];
      },
      replaceState(_state, _title, url) {
        if (typeof url === 'string' && url) locationObj.pathname = url.split('?')[0];
      }
    },
    getComputedStyle: (el) => (el && el._computedStyle) || { display: 'block', flexDirection: 'row' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent(evt) {
      const type = typeof evt === 'string' ? evt : evt && evt.type;
      dispatchedWinEvents.push(type);
      const list = winListeners.get(type) || [];
      for (const fn of list.slice()) fn(evt);
      return true;
    },
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
    ResizeObserver: class {
      constructor(cb) {
        roCallback = cb;
        this.cb = cb;
        this.observed = [];
        this.disconnected = false;
        roInstances.push(this);
      }
      observe(el) {
        this.observed.push(el);
      }
      disconnect() {
        this.disconnected = true;
      }
    },
    __agRequestMetrics: (sig) => {
      requestedMetricsSigs.push(sig);
    },
    __ag_boot: bootPayload
  };
  fakeWindow.top = fakeWindow;

  const sandbox = {
    __AG_BOOT_PAYLOAD__: bootPayload,
    window: fakeWindow,
    document: fakeDocument,
    location: fakeWindow.location,
    navigator: fakeWindow.navigator,
    history: fakeWindow.history,
    Event: class {
      constructor(type) {
        this.type = type;
      }
    },
    getComputedStyle: fakeWindow.getComputedStyle,
    requestAnimationFrame: fakeWindow.requestAnimationFrame,
    cancelAnimationFrame: fakeWindow.cancelAnimationFrame,
    ResizeObserver: fakeWindow.ResizeObserver,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout: (fn, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    setInterval: () => 1,
    clearInterval: () => {},
    console
  };

  const code = parts.map((p) => fs.readFileSync(path.join(runtimeDir, p), 'utf8')).join('\n');
  const ctx = vm.createContext(sandbox);
  vm.runInContext(code, ctx);

  const flushRaf = () => {
    const q = rafQueue.slice();
    rafQueue = [];
    for (const fn of q) fn();
  };

  const flushTimers = () => {
    const entries = Array.from(timers.entries());
    timers.clear();
    for (const [, entry] of entries) entry.fn();
  };

  const reInject = (nextBootOverrides = {}) => {
    const nextBoot = Object.assign({}, bootPayload, nextBootOverrides);
    sandbox.__AG_BOOT_PAYLOAD__ = nextBoot;
    fakeWindow.__ag_boot = nextBoot;
    vm.runInContext(code, ctx);
  };

  return {
    win: fakeWindow,
    doc: fakeDocument,
    roInstances,
    requestedMetricsSigs,
    dispatchedWinEvents,
    timers,
    flushTimers,
    reInject,
    triggerResize: () => {
      if (roCallback) roCallback();
      flushRaf();
    }
  };
}

test('Opening model selector dropdown or tooltip never hijacks toolbar row or moves pill into inner wrappers', () => {
  const dom = buildComposerDom({ withExplicitFooter: true });
  const env = mountTelemetryBundle(dom, { telemetryLayout: 'compact' });

  env.win.__ag_on_route_change();
  const pill = env.doc.getElementById('ag-live-metrics-pill');
  assert.ok(pill, 'pill should be mounted');
  assert.equal(pill.parentElement, dom.leftGroup);
  assert.equal(pill.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'middle');

  // Simulate Base-UI opening the model selector menu / tooltip: siblings mount inside depth1 & depth3
  const focusGuard = new FakeElement('SPAN', { attrs: { 'data-base-ui-focus-guard': '' }, width: 0 });
  const agentBadge = new FakeElement('DIV', { className: 'agent-badge', width: 20 });
  dom.depth1.appendChild(focusGuard);
  dom.depth3.appendChild(agentBadge);

  for (let i = 0; i < 6; i++) {
    env.win.__ag_on_route_change();
    env.triggerResize();
  }

  assert.equal(pill.parentElement, dom.leftGroup, 'pill must stay inside canonical leftGroup');
  assert.equal(pill.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'middle');
  for (const wrapper of [dom.depth1, dom.depth2, dom.depth3, dom.depth4]) {
    assert.equal(wrapper.getAttribute('data-ag-row-mode'), null, 'inner wrapper must never get data-ag-row-mode');
  }
});

test('Bundle initialization heals stale data-ag-row-mode attributes left on inner model-selector wrappers', () => {
  const dom = buildComposerDom({ withExplicitFooter: true });
  // Simulate pre-existing corruption from v1.3.0
  for (const wrapper of [dom.depth1, dom.depth2, dom.depth3, dom.depth4]) {
    wrapper.setAttribute('data-ag-row-mode', 'bottom');
  }

  const env = mountTelemetryBundle(dom, { telemetryLayout: 'compact' });
  env.win.__ag_on_route_change();

  for (const wrapper of [dom.depth1, dom.depth2, dom.depth3, dom.depth4]) {
    assert.equal(wrapper.getAttribute('data-ag-row-mode'), null, 'stale inner data-ag-row-mode must be stripped');
  }
  const pill = env.doc.getElementById('ag-live-metrics-pill');
  assert.equal(pill.parentElement, dom.leftGroup);
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'middle');
});

test('Structural fallback skips inner flex-row wrappers even if canonical footer class/attr are renamed', () => {
  const dom = buildComposerDom({ withExplicitFooter: false });
  const focusGuard = new FakeElement('SPAN', { attrs: { 'data-base-ui-focus-guard': '' }, width: 0 });
  const agentBadge = new FakeElement('DIV', { width: 24 });
  dom.depth1.appendChild(focusGuard);
  dom.depth3.appendChild(agentBadge);

  const env = mountTelemetryBundle(dom, { telemetryLayout: 'compact' });
  env.win.__ag_on_route_change();

  const pill = env.doc.getElementById('ag-live-metrics-pill');
  assert.ok(pill);
  assert.equal(pill.parentElement, dom.leftGroup);
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'middle');
  for (const wrapper of [dom.depth1, dom.depth2, dom.depth3, dom.depth4]) {
    assert.equal(wrapper.getAttribute('data-ag-row-mode'), null);
  }
});

test('Both detailed and compact modes adapt dynamically between inline middle and bottom row with hysteresis', () => {
  const dom = buildComposerDom({ withExplicitFooter: true, boxWidth: 960, footerWidth: 946, modelWidth: 174, rightWidth: 256 });
  const env = mountTelemetryBundle(dom, { telemetryLayout: 'detailed' });

  env.win.__ag_on_route_change();
  const pill = env.doc.getElementById('ag-live-metrics-pill');
  const textEl = pill.querySelector('.ag-live-metrics-text');
  textEl.scrollWidth = 316; // neededWidth = 336, enter-middle = 360

  env.win.__ag_render_metrics({
    cid: dom.cid,
    hasData: true,
    inlineHtml: '<span class="ag-ctx-pending-dot ag-dot-idle"></span><span>115 tok/s · TTFT 6.2s · Ctx 66k/512k (13%) · Out 5.6k</span>',
    tooltipHtml: '<div>ok</div>'
  });

  // Wide composer: freeWidth = 946 - 202 - 256 - 16 = 472 >= 360 -> stays inline in middle
  assert.equal(pill.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(pill.parentElement, dom.leftGroup, 'detailed mode should stay inline when composer has enough width');

  // Narrower composer: freeWidth = 754 - 202 - 256 - 16 = 280 < 336 -> dynamically wraps to bottom row
  dom.inputBox._width = 768;
  dom.footer._width = 754;
  env.triggerResize();
  assert.equal(pill.getAttribute('data-ag-row-mode'), 'bottom');
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'bottom');
  assert.equal(pill.parentElement, dom.card, 'detailed mode must wrap to vertical card below footer when narrow');
  assert.equal(dom.footer.nextElementSibling, pill);

  // Hysteresis band for detailed mode (freeWidth = 348: >= 336 stay-middle, < 360 enter-middle) -> holds bottom
  dom.inputBox._width = 836;
  dom.footer._width = 822;
  env.triggerResize();
  assert.equal(pill.getAttribute('data-ag-row-mode'), 'bottom', 'detailed mode must hold bottom inside hysteresis band');

  // Widen past threshold (freeWidth = 376 >= 360) -> returns inline to middle
  dom.inputBox._width = 864;
  dom.footer._width = 850;
  env.triggerResize();
  assert.equal(pill.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(pill.parentElement, dom.leftGroup);

  // Compact mode adapts smoothly between middle and bottom with 24px hysteresis
  const compactDom = buildComposerDom({ withExplicitFooter: true, boxWidth: 768, footerWidth: 754, modelWidth: 174, rightWidth: 256 });
  const compactEnv = mountTelemetryBundle(compactDom, { telemetryLayout: 'compact' });
  compactEnv.win.__ag_on_route_change();
  const compactPill = compactEnv.doc.getElementById('ag-live-metrics-pill');
  const compactText = compactPill.querySelector('.ag-live-metrics-text');
  compactText.scrollWidth = 200; // neededWidth = 220

  // Wide composer: freeWidth = 754 - 202 - 256 - 16 = 280 >= 244 -> middle
  compactEnv.triggerResize();
  assert.equal(compactPill.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(compactPill.parentElement, compactDom.leftGroup);

  // Narrow sidebar: freeWidth = 650 - 202 - 256 - 16 = 176 < 220 -> bottom
  compactDom.inputBox._width = 664;
  compactDom.footer._width = 650;
  compactEnv.triggerResize();
  assert.equal(compactPill.getAttribute('data-ag-row-mode'), 'bottom');
  assert.equal(compactPill.parentElement, compactDom.card);

  // Slightly widen inside hysteresis band (freeWidth = 232: >= 220 stay-middle, < 244 enter-middle) -> holds bottom
  compactDom.inputBox._width = 720;
  compactDom.footer._width = 706;
  compactEnv.triggerResize();
  assert.equal(compactPill.getAttribute('data-ag-row-mode'), 'bottom', 'hysteresis must hold bottom mode until headroom >= needed+24');

  // Widen past threshold (freeWidth = 260 >= 244) -> returns to middle
  compactDom.inputBox._width = 748;
  compactDom.footer._width = 734;
  compactEnv.triggerResize();
  assert.equal(compactPill.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(compactPill.parentElement, compactDom.leftGroup);

  // Slightly narrow inside hysteresis band (freeWidth = 232 >= 220) -> holds middle
  compactDom.inputBox._width = 720;
  compactDom.footer._width = 706;
  compactEnv.triggerResize();
  assert.equal(compactPill.getAttribute('data-ag-row-mode'), 'middle', 'hysteresis must hold middle mode without flip-flopping');
});

function createConversationPane({
  cid,
  boxWidth = 520,
  footerWidth = 506,
  modelWidth = 174,
  rightWidth = 220,
  modelLabel = 'Gemini 4 Argon High'
} = {}) {
  const convAttrs = { 'data-testid': 'conversation-view' };
  if (cid) convAttrs['data-cascade-id'] = cid;
  const convView = new FakeElement('DIV', { attrs: convAttrs });

  const inputBox = new FakeElement('DIV', {
    id: 'antigravity.agentSidePanelInputBox',
    className: 'surface-composer relative flex flex-col',
    computedStyle: { display: 'flex', flexDirection: 'column' },
    width: boxWidth
  });
  convView.appendChild(inputBox);

  const card = new FakeElement('DIV', {
    className: 'surface-composer-card relative flex flex-col',
    computedStyle: { display: 'flex', flexDirection: 'column' },
    width: boxWidth - 4
  });
  inputBox.appendChild(card);

  const footer = new FakeElement('DIV', {
    className: 'agy-composer-footer flex w-full items-center justify-between gap-1 p-0.5',
    attrs: { 'data-agent-composer-root': '' },
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: footerWidth
  });
  card.appendChild(footer);

  const leftGroup = new FakeElement('DIV', {
    className: 'flex min-w-0 flex-1 items-center gap-0',
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: footerWidth - rightWidth - 8
  });
  footer.appendChild(leftGroup);

  const modelTrigger = new FakeElement('BUTTON', {
    attrs: { 'data-testid': 'model-selector-trigger' },
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: modelWidth,
    textContent: modelLabel
  });
  leftGroup.appendChild(modelTrigger);

  const rightGroup = new FakeElement('DIV', {
    className: 'shrink-0 flex items-center gap-0.5',
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: rightWidth
  });
  footer.appendChild(rightGroup);

  return { convView, inputBox, card, footer, leftGroup, rightGroup, modelTrigger };
}

test('Split-screen conversations mount independent telemetry pills, watch both cascade IDs, and reconcile cleanly on reorder or close', () => {
  const body = new FakeElement('BODY');
  body._isRoot = true;
  const cidA = '11111111-1111-4111-8111-111111111111';
  const cidB = '22222222-2222-4222-8222-222222222222';

  const paneA = createConversationPane({ cid: cidA, modelLabel: 'Gemini 4 Neon High' });
  const paneB = createConversationPane({ cid: cidB, modelLabel: 'Gemini 4 Argon High' });
  body.appendChild(paneA.convView);
  body.appendChild(paneB.convView);

  const env = mountTelemetryBundle({ body, cid: cidA }, { telemetryLayout: 'detailed' });
  env.win.__ag_on_route_change();

  // Both split conversations are discovered and requested from the daemon
  assert.deepEqual(Array.from(env.win.__ag_get_watched_cascade_ids()), [cidA, cidB]);
  assert.equal(env.requestedMetricsSigs[env.requestedMetricsSigs.length - 1], `${cidA},${cidB}`);

  // Both panes mount their own telemetry pill inside their own composer box
  const pillA = paneA.inputBox.querySelector('.ag-live-metrics-pill');
  const pillB = paneB.inputBox.querySelector('.ag-live-metrics-pill');
  assert.ok(pillA, 'left split pane should mount a telemetry pill');
  assert.ok(pillB, 'right split pane should mount a telemetry pill');
  assert.equal(pillA.id, 'ag-live-metrics-pill');
  assert.equal(pillB.id, 'ag-live-metrics-pill-1');
  assert.equal(pillA.getAttribute('data-ag-pane'), 'main');
  assert.equal(pillB.getAttribute('data-ag-pane'), 'main-1');
  assert.equal(pillA.parentElement, paneA.card);
  assert.equal(pillB.parentElement, paneB.card);

  // Pushing metrics for each conversation updates only its matching split pane
  const htmlA = '<span class="ag-ctx-pending-dot ag-dot-idle"></span><span>133 tok/s · Ctx 305k/512k (60%)</span>';
  const htmlB = '<span class="ag-ctx-pending-dot ag-dot-idle"></span><span>88 tok/s · Ctx 416k/512k (81%)</span>';
  env.win.__ag_render_metrics({
    cid: cidA,
    hasData: true,
    inlineHtml: htmlA,
    tooltipHtml: '<div class="ag-tt-wrap">Pane A stats</div>'
  });
  env.win.__ag_render_metrics({
    cid: cidB,
    hasData: true,
    inlineHtml: htmlB,
    tooltipHtml: '<div class="ag-tt-wrap">Pane B stats</div>'
  });

  assert.equal(pillA.querySelector('.ag-live-metrics-text').getAttribute('data-ag-raw-html'), htmlA);
  assert.equal(pillB.querySelector('.ag-live-metrics-text').getAttribute('data-ag-raw-html'), htmlB);
  assert.equal(pillA.style.display, 'inline-flex');
  assert.equal(pillB.style.display, 'inline-flex');

  // Clicking right split pane pill opens tooltip with Pane B data and owner key main-1
  pillB.dispatchEvent({ type: 'click', stopPropagation() {} });
  const tt = env.doc.getElementById('ag-live-metrics-tooltip');
  assert.ok(tt);
  assert.equal(tt.getAttribute('data-visible'), '1');
  assert.equal(tt.getAttribute('data-ag-owner-pane'), 'main-1');
  assert.ok(tt.innerHTML.includes('Pane B stats'));

  // Reordering split panes reconciles IDs without stealing pills or creating duplicate IDs
  body.appendChild(paneA.convView); // DOM order is now [paneB, paneA]
  env.win.__ag_on_route_change();
  assert.equal(paneB.inputBox.querySelector('.ag-live-metrics-pill'), pillB);
  assert.equal(paneA.inputBox.querySelector('.ag-live-metrics-pill'), pillA);
  assert.equal(pillB.id, 'ag-live-metrics-pill');
  assert.equal(pillB.getAttribute('data-ag-pane'), 'main');
  assert.equal(pillB.querySelector('.ag-live-metrics-text').id, 'ag-live-metrics-text');
  assert.equal(pillA.id, 'ag-live-metrics-pill-1');
  assert.equal(pillA.getAttribute('data-ag-pane'), 'main-1');
  assert.equal(pillA.querySelector('.ag-live-metrics-text').id, '');

  // Closing one split pane removes stale pane state, disconnects its ResizeObserver, and keeps remaining pane active
  paneA.convView.remove();
  env.win.__ag_on_route_change();
  assert.deepEqual(Array.from(env.win.__ag_get_watched_cascade_ids()), [cidB]);
  assert.equal(body.querySelectorAll('.ag-live-metrics-pill').length, 1);
  assert.equal(env.doc.getElementById('ag-live-metrics-pill'), pillB);
  assert.equal(pillB.querySelector('.ag-live-metrics-text').getAttribute('data-ag-raw-html'), htmlB);
  assert.equal(env.win.__ag_pane_states['main-1'], undefined);
  assert.ok(env.roInstances.some((ro) => ro.disconnected), 'closing split pane must disconnect stale ResizeObserver');

  // Opening a brand-new draft split pane (no data-cascade-id yet) does not inherit Pane B metrics
  const draftPane = createConversationPane({ cid: '' });
  body.appendChild(draftPane.convView);
  env.win.__ag_on_route_change();
  const draftPill = draftPane.inputBox.querySelector('.ag-live-metrics-pill');
  assert.ok(draftPill, 'draft split pane should still mount its own status pill');
  assert.equal(draftPill.id, 'ag-live-metrics-pill-1');
  assert.ok(draftPill.querySelector('.ag-live-metrics-text').innerHTML.includes('就绪'));
  assert.equal(pillB.querySelector('.ag-live-metrics-text').getAttribute('data-ag-raw-html'), htmlB);
});

test('Global-B & 16-D: cleanup sets disposed & clears __ag_on_route_change so route switch after disable never resurrects telemetry, while pushState dispatches ag-route-change', () => {
  const dom = buildComposerDom({ withExplicitFooter: true });
  const env = mountTelemetryBundle(dom, { telemetryLayout: 'compact' });

  // Active state: pill mounted and __ag_on_route_change is active
  const pillBefore = env.doc.getElementById('ag-live-metrics-pill');
  assert.ok(pillBefore, 'pill should be mounted while enabled');
  assert.equal(typeof env.win.__ag_on_route_change, 'function');
  const staleRouteFn = env.win.__ag_on_route_change;
  const hookedPush = env.win.history.pushState;

  // SPA pushState dispatches ag-route-change synchronously and schedules metrics sync
  const cid2 = '33333333-3333-4333-8333-333333333333';
  env.win.history.pushState({}, '', '/c/' + cid2);
  assert.ok(env.dispatchedWinEvents.includes('ag-route-change'), 'pushState must dispatch ag-route-change event');
  env.flushTimers();

  // Hot-reload while enabled must NOT double-wrap history.pushState
  env.reInject({ version: 'test-v2', enabled: true });
  assert.equal(env.win.history.pushState, hookedPush, 're-injection must not double-wrap history.pushState');

  // Now disable plugin (enabled: false) -> runs cleanup, removes pill, clears __ag_on_route_change
  const sigCountBeforeDisable = env.requestedMetricsSigs.length;
  env.reInject({ version: 'test-v3', enabled: false });
  assert.equal(env.win.__ag_on_route_change, null, 'cleanup must clear window.__ag_on_route_change');
  assert.equal(env.doc.getElementById('ag-live-metrics-pill'), null, 'pill must be removed when disabled');

  // Route switch via pushState AND direct invocation of stale callback MUST NOT resurrect telemetry!
  const cid3 = '44444444-4444-4444-8444-444444444444';
  env.win.history.pushState({}, '', '/c/' + cid3);
  env.flushTimers();
  staleRouteFn();
  env.triggerResize();

  assert.equal(env.doc.getElementById('ag-live-metrics-pill'), null, 'route change after disable must never resurrect telemetry pill');
  assert.equal(
    env.requestedMetricsSigs.length,
    sigCountBeforeDisable,
    'route change after disable must never trigger __agRequestMetrics'
  );
});

test('16-F: subagent-tab-composer is isolated as a dedicated subagent pane instead of misclassifying into mainEntries', () => {
  const body = new FakeElement('BODY');
  body._isRoot = true;
  const mainCid = '55555555-5555-4555-8555-555555555555';
  const subCid = '66666666-6666-4666-8666-666666666666';
  const subCid2 = '77777777-7777-4777-8777-777777777777';

  // Main conversation has NO data-cascade-id on DOM -> relies on route fallback (allowGlobalFallback = mainEntries.length === 1)
  const mainPane = createConversationPane({ cid: '', modelLabel: 'Gemini 4 Neon High' });
  body.appendChild(mainPane.convView);

  // Antigravity 2.35.2 subagent tab structure: [data-media-drop-scope="subpane"] with sibling conversation + composer
  const subpane = new FakeElement('DIV', { attrs: { 'data-media-drop-scope': 'subpane' } });
  const subConv = new FakeElement('DIV', {
    attrs: { 'data-testid': 'subagent-tab-conversation', 'data-cascade-id': subCid }
  });
  subpane.appendChild(subConv);

  const subComposer = new FakeElement('DIV', {
    attrs: { 'data-testid': 'subagent-tab-composer', 'data-side-panel-composer': '' }
  });
  const subBoxBundle = createConversationPane({ cid: '', modelLabel: 'Gemini 3.8 Flash Low' });
  subComposer.appendChild(subBoxBundle.inputBox);
  subpane.appendChild(subComposer);
  body.appendChild(subpane);

  const env = mountTelemetryBundle({ body, cid: mainCid }, { telemetryLayout: 'compact' });
  env.win.__ag_on_route_change();

  // Both mainCid (via route fallback!) and subCid (via subagent-tab-conversation) must be watched
  assert.deepEqual(Array.from(env.win.__ag_get_watched_cascade_ids()), [mainCid, subCid]);

  // Main pane keeps pillId 'ag-live-metrics-pill' / key 'main'; subagent gets dedicated 'ag-subagent-metrics-pill' / key 'subagent'
  const mainPill = mainPane.inputBox.querySelector('.ag-live-metrics-pill');
  const subPill = subBoxBundle.inputBox.querySelector('.ag-live-metrics-pill');
  assert.ok(mainPill, 'main pane should mount its telemetry pill');
  assert.ok(subPill, 'subagent pane should mount its telemetry pill');
  assert.equal(mainPill.id, 'ag-live-metrics-pill');
  assert.equal(mainPill.getAttribute('data-ag-pane'), 'main');
  assert.equal(subPill.id, 'ag-subagent-metrics-pill');
  assert.equal(subPill.getAttribute('data-ag-pane'), 'subagent');

  // Mount turn badges on both active panes, then switch ONLY the subagent tab's cascadeId
  const mainTurnBadge = new FakeElement('SPAN', { className: 'ag-turn-metrics' });
  const subTurnBadge = new FakeElement('SPAN', { className: 'ag-turn-metrics' });
  mainPane.convView.appendChild(mainTurnBadge);
  subConv.appendChild(subTurnBadge);

  // Switching subagent cascadeId wipes turn badges ONLY inside subpane, NEVER inside main conversation!
  subConv.setAttribute('data-cascade-id', subCid2);
  env.win.__ag_on_route_change();
  assert.equal(subConv.querySelector('.ag-turn-metrics'), null, 'subagent switch should clear subpane turn badges');
  assert.equal(mainPane.convView.querySelector('.ag-turn-metrics'), mainTurnBadge, 'subagent switch must never clear main conversation turn badges');
  assert.deepEqual(Array.from(env.win.__ag_get_watched_cascade_ids()), [mainCid, subCid2]);

  // Removing subagent pane cleans up subagent state & ResizeObserver without disturbing main pane
  subpane.remove();
  env.win.__ag_on_route_change();
  assert.equal(env.win.__ag_pane_states['subagent'], undefined);
  assert.equal(body.querySelectorAll('.ag-live-metrics-pill').length, 1);
  assert.equal(env.doc.getElementById('ag-live-metrics-pill'), mainPill);
});

test('Loading fallback guards curCid && !m so hasData:false sessions settle to 就绪 and route check discovers panes once', () => {
  const body = new FakeElement('BODY');
  body._isRoot = true;
  const activeCid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const emptyCid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const activePane = createConversationPane({ cid: activeCid });
  const draftPane = createConversationPane({ cid: '' });
  body.appendChild(activePane.convView);
  body.appendChild(draftPane.convView);

  const env = mountTelemetryBundle({ body, cid: activeCid }, { telemetryLayout: 'compact' });

  // 1) Uncached valid cascadeId shows 读取中..., draft pane shows 就绪, and discoverConversationPanes runs once
  let qsaInputBox = 0;
  const origDocQsa = env.doc.querySelectorAll.bind(env.doc);
  env.doc.querySelectorAll = (sel) => {
    if (String(sel).includes('agentSidePanelInputBox')) qsaInputBox++;
    return origDocQsa(sel);
  };
  env.win.__ag_on_route_change();
  assert.equal(qsaInputBox, 1, 'checkRouteAndMountMetrics should discover conversation panes once per tick');
  assert.ok(activePane.inputBox.querySelector('.ag-live-metrics-text').innerHTML.includes('读取中...'));
  assert.ok(draftPane.inputBox.querySelector('.ag-live-metrics-text').innerHTML.includes('就绪'));

  // 2) Daemon payload with hasData: false settles valid conversation to 就绪 instead of getting stuck on 读取中...
  env.win.__ag_render_metrics({ cid: activeCid, hasData: false });
  const activeText = activePane.inputBox.querySelector('.ag-live-metrics-text');
  assert.ok(activeText.innerHTML.includes('就绪'), 'hasData:false payload must display 就绪');
  assert.ok(!activeText.innerHTML.includes('读取中...'), 'hasData:false payload must not stay stuck on 读取中...');

  // 3) Switching away and back to a cached hasData:false conversation also stays on 就绪 immediately
  activePane.convView.setAttribute('data-cascade-id', emptyCid);
  env.win.__ag_on_route_change();
  assert.ok(activeText.innerHTML.includes('读取中...'), 'new uncached conversation shows 读取中...');
  activePane.convView.setAttribute('data-cascade-id', activeCid);
  env.win.__ag_on_route_change();
  assert.ok(activeText.innerHTML.includes('就绪'), 'returning to cached hasData:false conversation must show 就绪');
});
