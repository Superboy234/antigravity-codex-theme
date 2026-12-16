/**
 * tests/runtime-guards-theme.test.mjs — Runtime 10-guards.js & 20-theme-sync.js Behavioral Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const RUNTIME_DIR = path.join(ROOT_DIR, 'core', 'runtime');

const PART_HEAD = fs.readFileSync(path.join(RUNTIME_DIR, '00-head.js'), 'utf8');
const PART_GUARDS = fs.readFileSync(path.join(RUNTIME_DIR, '10-guards.js'), 'utf8');
const PART_THEME = fs.readFileSync(path.join(RUNTIME_DIR, '20-theme-sync.js'), 'utf8');
const PART_TAIL = fs.readFileSync(path.join(RUNTIME_DIR, '90-tail.js'), 'utf8');

function createRuntimeHarness({
  platform = 'darwin',
  href = 'http://127.0.0.1/?foo=1',
  isSwarmFrame = false,
  bodyClasses = [],
  colorScheme = 'light',
  docTheme = '',
  prefersDark = false,
  initialStorage = {},
  hasDialog = false,
  computedVars = {},
  electronNative = null
} = {}) {
  const rawStorage = new Map(Object.entries(initialStorage));
  class MockStorage {
    getItem(k) {
      return rawStorage.has(k) ? rawStorage.get(k) : null;
    }
    setItem(k, v) {
      rawStorage.set(k, String(v));
    }
    removeItem(k) {
      rawStorage.delete(k);
    }
  }
  const localStorage = new MockStorage();

  const docAttrs = new Map();
  if (docTheme) docAttrs.set('data-theme', docTheme);
  const bodyClassSet = new Set(bodyClasses);
  const headChildren = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const replaceStateCalls = [];
  const overlayCalls = [];
  const observerCallbacks = [];
  const scheduledTimeouts = [];

  const parsedUrl = new URL(href);
  const locationObj = {
    href: parsedUrl.href,
    protocol: parsedUrl.protocol,
    hostname: parsedUrl.hostname,
    pathname: parsedUrl.pathname,
    search: parsedUrl.search
  };

  const headEl = {
    appendChild(el) {
      el.parentNode = headEl;
      headChildren.push(el);
    },
    insertBefore(el, ref) {
      const idx = headChildren.indexOf(ref);
      if (idx !== -1) headChildren.splice(idx, 0, el);
      else headChildren.push(el);
      el.parentNode = headEl;
    }
  };

  const bodyEl = {
    classList: {
      contains: (c) => bodyClassSet.has(c),
      add: (c) => bodyClassSet.add(c),
      remove: (c) => bodyClassSet.delete(c)
    },
    style: { removeProperty() {} }
  };

  let dialogOpen = hasDialog;
  const fakeDocument = {
    head: headEl,
    body: bodyEl,
    hidden: false,
    documentElement: {
      style: { colorScheme, removeProperty() {} },
      setAttribute: (k, v) => docAttrs.set(k, String(v)),
      getAttribute: (k) => (docAttrs.has(k) ? docAttrs.get(k) : null),
      removeAttribute: (k) => docAttrs.delete(k)
    },
    getElementById(id) {
      return headChildren.find((el) => el.id === id) || null;
    },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        id: '',
        textContent: '',
        style: {},
        setAttribute() {},
        getAttribute() { return null; },
        removeAttribute() {},
        hasAttribute() { return false; },
        addEventListener() {},
        querySelector: () => null,
        remove() {
          const idx = headChildren.indexOf(el);
          if (idx !== -1) headChildren.splice(idx, 1);
          el.parentNode = null;
        }
      };
      return el;
    },
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector: (sel) => (sel === '[role="dialog"]' && dialogOpen ? { role: 'dialog' } : null),
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => false }),
    addEventListener(type, fn, capture = false) {
      const list = docListeners.get(type) || [];
      list.push({ fn, capture: Boolean(capture) });
      docListeners.set(type, list);
    },
    removeEventListener(type, fn, capture = false) {
      const list = docListeners.get(type) || [];
      docListeners.set(
        type,
        list.filter((entry) => entry.fn !== fn || entry.capture !== Boolean(capture))
      );
    }
  };

  const defaultNative = electronNative || {
    setTitleBarOverlay(arg) {
      overlayCalls.push({ color: arg.color, symbolColor: arg.symbolColor });
    }
  };

  const sandbox = {
    URL,
    console,
    location: locationObj,
    navigator: {
      platform: platform === 'darwin' ? 'MacIntel' : platform === 'win32' ? 'Win32' : 'Linux x86_64',
      onLine: true
    },
    history: {
      state: { idx: 1 },
      pushState() {},
      replaceState(state, title, nextUrl) {
        replaceStateCalls.push({ state, title, url: nextUrl });
        const next = new URL(nextUrl, locationObj.href);
        locationObj.href = next.href;
        locationObj.search = next.search;
        locationObj.pathname = next.pathname;
      }
    },
    document: fakeDocument,
    Storage: MockStorage,
    localStorage,
    electronNative: defaultNative,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    MutationObserver: class {
      constructor(cb) {
        observerCallbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    },
    matchMedia: (q) => ({ matches: q.includes('dark') ? prefersDark : false }),
    getComputedStyle: () => ({
      getPropertyValue: (prop) => (Object.prototype.hasOwnProperty.call(computedVars, prop) ? computedVars[prop] : '')
    }),
    setInterval: () => 1,
    clearInterval() {},
    setTimeout(fn, ms) {
      scheduledTimeouts.push({ fn, ms });
      return scheduledTimeouts.length;
    },
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    addEventListener(type, fn, capture = false) {
      const list = winListeners.get(type) || [];
      list.push({ fn, capture: Boolean(capture) });
      winListeners.set(type, list);
    },
    removeEventListener(type, fn, capture = false) {
      const list = winListeners.get(type) || [];
      winListeners.set(
        type,
        list.filter((entry) => entry.fn !== fn || entry.capture !== Boolean(capture))
      );
    }
  };

  sandbox.window = sandbox;
  sandbox.top = isSwarmFrame ? { isTop: true } : sandbox;
  vm.createContext(sandbox);

  function boot({
    parts = [PART_HEAD, PART_GUARDS, PART_THEME, PART_TAIL],
    enabled = true,
    modules = { theme: true, i18n: false, metrics: false, deadlockHealer: true, zoomShortcuts: true },
    preset = 'codex-pure-white',
    bootPlatform = platform
  } = {}) {
    sandbox.__AG_BOOT_PAYLOAD__ = {
      version: '1.5.8-test',
      platform: bootPlatform,
      enabled,
      preset,
      cssText: 'body {}',
      customCss: '',
      themeVars: {},
      i18nDict: {},
      modules,
      selectors: {},
      userConfig: { modules },
      customJs: ''
    };
    const code = parts.join('\n');
    vm.runInContext(`var __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);
    return sandbox;
  }

  return {
    sandbox,
    boot,
    rawStorage,
    docAttrs,
    bodyClassSet,
    docListeners,
    winListeners,
    replaceStateCalls,
    overlayCalls,
    observerCallbacks,
    scheduledTimeouts,
    setDialogOpen: (val) => {
      dialogOpen = Boolean(val);
    },
    dispatchClick(target) {
      const listeners = docListeners.get('click') || [];
      const evt = { target };
      for (const l of listeners) l.fn(evt);
    },
    dispatchKeydown(overrides = {}) {
      const listeners = winListeners.get('keydown') || [];
      let defaultPrevented = false;
      let propagationStopped = false;
      const evt = {
        key: '',
        code: '',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {
          propagationStopped = true;
        },
        ...overrides
      };
      for (const l of listeners) l.fn(evt);
      return { defaultPrevented, propagationStopped };
    }
  };
}

test('10-guards.js deadlockHealer strips settingsOpen & settingsScreen only when no dialog is open and enabled', () => {
  const h = createRuntimeHarness({
    href: 'http://127.0.0.1/?foo=bar&settingsOpen=true&settingsScreen=general'
  });
  h.boot();

  const clickListeners = h.docListeners.get('click') || [];
  assert.equal(clickListeners.length, 1);
  assert.equal(clickListeners[0].capture, true);

  // Non-settings target does nothing
  h.dispatchClick({ closest: () => null });
  assert.equal(h.replaceStateCalls.length, 0);

  // When dialog is open, click does not strip query params
  h.setDialogOpen(true);
  h.dispatchClick({ closest: (sel) => (sel === '[data-testid="settings-button"]' ? {} : null) });
  assert.equal(h.replaceStateCalls.length, 0);

  // When no dialog is open, click strips settingsOpen & settingsScreen while keeping foo=bar
  h.setDialogOpen(false);
  h.dispatchClick({ closest: (sel) => (sel === '[data-testid="settings-button"]' ? {} : null) });
  assert.equal(h.replaceStateCalls.length, 1);
  assert.equal(h.replaceStateCalls[0].url, 'http://127.0.0.1/?foo=bar');

  // When MODULES.deadlockHealer === false, click is a no-op
  const hDisabled = createRuntimeHarness({
    href: 'http://127.0.0.1/?settingsOpen=true&settingsScreen=general'
  });
  hDisabled.boot({
    modules: { theme: true, i18n: false, metrics: false, deadlockHealer: false, zoomShortcuts: true }
  });
  hDisabled.dispatchClick({ closest: (sel) => (sel === '[data-testid="settings-button"]' ? {} : null) });
  assert.equal(hDisabled.replaceStateCalls.length, 0);
});

test('10-guards.js zoomShortcuts handles darwin/win32/linux, ignores composing/altKey, and is decoupled from deadlockHealer', () => {
  const makeNativeTracker = (useZoomResetFallback = false) => {
    const calls = [];
    const native = {
      tag: 'native-api',
      zoomIn() { calls.push('zoomIn'); },
      zoomOut() { calls.push('zoomOut'); },
      setTitleBarOverlay() {}
    };
    if (useZoomResetFallback) {
      native.zoomReset = function () {
        assert.equal(this, native);
        calls.push('zoomReset');
      };
    } else {
      native.resetZoom = function () {
        assert.equal(this, native);
        calls.push('resetZoom');
      };
    }
    return { native, calls };
  };

  // darwin: metaKey works even when deadlockHealer === false
  const macTracker = makeNativeTracker(false);
  const mac = createRuntimeHarness({ platform: 'darwin', electronNative: macTracker.native });
  mac.boot({
    modules: { theme: true, i18n: false, metrics: false, deadlockHealer: false, zoomShortcuts: true }
  });

  const rIn = mac.dispatchKeydown({ metaKey: true, key: '=', code: 'Equal' });
  assert.deepEqual([rIn.defaultPrevented, rIn.propagationStopped], [true, true]);
  const rOut = mac.dispatchKeydown({ metaKey: true, key: '-', code: 'Minus' });
  assert.deepEqual([rOut.defaultPrevented, rOut.propagationStopped], [true, true]);
  const rReset = mac.dispatchKeydown({ metaKey: true, key: '0', code: 'Digit0' });
  assert.deepEqual([rReset.defaultPrevented, rReset.propagationStopped], [true, true]);
  assert.deepEqual(macTracker.calls, ['zoomIn', 'zoomOut', 'resetZoom']);

  // Ignored modifiers/composing on darwin
  mac.dispatchKeydown({ ctrlKey: true, key: '=', code: 'Equal' });
  mac.dispatchKeydown({ metaKey: true, ctrlKey: true, key: '=', code: 'Equal' });
  mac.dispatchKeydown({ metaKey: true, altKey: true, key: '=', code: 'Equal' });
  mac.dispatchKeydown({ metaKey: true, isComposing: true, key: '=', code: 'Equal' });
  mac.dispatchKeydown({ metaKey: true, shiftKey: true, key: '-', code: 'Minus' });
  mac.dispatchKeydown({ metaKey: true, shiftKey: true, key: '0', code: 'Digit0' });
  assert.deepEqual(macTracker.calls, ['zoomIn', 'zoomOut', 'resetZoom']);

  // Shift+= ('+') still triggers zoomIn
  mac.dispatchKeydown({ metaKey: true, shiftKey: true, key: '+', code: 'Equal' });
  assert.deepEqual(macTracker.calls, ['zoomIn', 'zoomOut', 'resetZoom', 'zoomIn']);

  // win32 & linux: ctrlKey + zoomReset fallback
  for (const plat of ['win32', 'linux']) {
    const tracker = makeNativeTracker(true);
    const h = createRuntimeHarness({ platform: plat, electronNative: tracker.native });
    h.boot();
    h.dispatchKeydown({ metaKey: true, key: '=', code: 'Equal' }); // ignored on win32/linux
    h.dispatchKeydown({ ctrlKey: true, key: '+', code: 'NumpadAdd' });
    h.dispatchKeydown({ ctrlKey: true, key: '-', code: 'NumpadSubtract' });
    h.dispatchKeydown({ ctrlKey: true, key: '0', code: 'Numpad0' });
    assert.deepEqual(tracker.calls, ['zoomIn', 'zoomOut', 'zoomReset']);
  }

  // Disabled zoomShortcuts no-ops
  const disTracker = makeNativeTracker(false);
  const dis = createRuntimeHarness({ platform: 'darwin', electronNative: disTracker.native });
  dis.boot({ modules: { theme: true, i18n: false, metrics: false, deadlockHealer: true, zoomShortcuts: false } });
  dis.dispatchKeydown({ metaKey: true, key: '=', code: 'Equal' });
  assert.deepEqual(disTracker.calls, []);
});

test('10-guards.js skips installation in Swarm plugin sub-iframes and cleans up on sparse hot-reload', () => {
  // Swarm plugin iframe skips 10-guards.js listeners entirely
  const swarm = createRuntimeHarness({
    href: 'plugin://swarm--panel/index.html?settingsOpen=true',
    isSwarmFrame: true
  });
  swarm.boot();
  assert.equal((swarm.docListeners.get('click') || []).length, 0);
  assert.equal((swarm.winListeners.get('keydown') || []).length, 0);
  assert.equal(swarm.sandbox.__ag_settings_click_fn, undefined);
  assert.equal(swarm.sandbox.__ag_zoom_keydown_fn, undefined);
  assert.equal(swarm.docAttrs.get('data-ag-page-type'), 'plugin');

  // Hot-reload from full bundle to sparse bundle (without 10-guards.js) while ENABLED === true
  const calls = [];
  const h = createRuntimeHarness({
    platform: 'darwin',
    href: 'http://127.0.0.1/?settingsOpen=true&settingsScreen=keys',
    electronNative: {
      zoomIn() { calls.push('zoomIn'); },
      setTitleBarOverlay() {}
    }
  });
  h.boot({ parts: [PART_HEAD, PART_GUARDS, PART_THEME, PART_TAIL], enabled: true });
  assert.equal(typeof h.sandbox.__ag_settings_click_fn, 'function');
  assert.equal(typeof h.sandbox.__ag_zoom_keydown_fn, 'function');

  // Re-boot sparse bundle omitting 10-guards.js while enabled: true
  h.boot({
    parts: [PART_HEAD, PART_THEME, PART_TAIL],
    enabled: true,
    modules: { theme: true, i18n: false, metrics: false, deadlockHealer: false, zoomShortcuts: false }
  });
  assert.equal(h.sandbox.__ag_settings_click_fn, null);
  assert.equal(h.sandbox.__ag_zoom_keydown_fn, null);

  // Previously attached capture listeners are now harmless no-ops
  h.dispatchClick({ closest: (sel) => (sel === '[data-testid="settings-button"]' ? {} : null) });
  const keyRes = h.dispatchKeydown({ metaKey: true, key: '=', code: 'Equal' });
  assert.equal(h.replaceStateCalls.length, 0);
  assert.equal(keyRes.defaultPrevented, false);
  assert.deepEqual(calls, []);
});

test('20-theme-sync.js resolves light/dark priority and sets data-ag-preset & data-ag-theme-mode', () => {
  // 1. body.dark wins over localStorage['theme-mode']='light' and colorScheme='light'
  const h1 = createRuntimeHarness({
    bodyClasses: ['dark'],
    colorScheme: 'light',
    initialStorage: { 'theme-mode': 'light' }
  });
  h1.boot();
  assert.equal(h1.docAttrs.get('data-ag-theme-mode'), 'dark');
  assert.equal(h1.docAttrs.get('data-ag-preset'), 'codex-dark');

  // 2. body.light wins over localStorage['theme-mode']='dark' and colorScheme='dark'
  const h2 = createRuntimeHarness({
    bodyClasses: ['light'],
    colorScheme: 'dark',
    initialStorage: { 'theme-mode': 'dark' }
  });
  h2.boot();
  assert.equal(h2.docAttrs.get('data-ag-theme-mode'), 'light');
  assert.equal(h2.docAttrs.get('data-ag-preset'), 'codex-pure-white');

  // 3. localStorage['theme-mode']='light' wins over colorScheme='dark' when no explicit body class
  const h3 = createRuntimeHarness({
    colorScheme: 'dark',
    initialStorage: { 'theme-mode': 'light' }
  });
  h3.boot();
  assert.equal(h3.docAttrs.get('data-ag-theme-mode'), 'light');
  assert.equal(h3.docAttrs.get('data-ag-preset'), 'codex-pure-white');

  // 4. localStorage['theme-mode']='dark' wins over colorScheme='light'
  const h4 = createRuntimeHarness({
    colorScheme: 'light',
    initialStorage: { 'theme-mode': 'dark' }
  });
  h4.boot();
  assert.equal(h4.docAttrs.get('data-ag-theme-mode'), 'dark');
  assert.equal(h4.docAttrs.get('data-ag-preset'), 'codex-dark');

  // 5. Fallback to documentElement.style.colorScheme === 'dark'
  const h5 = createRuntimeHarness({ colorScheme: 'dark' });
  h5.boot();
  assert.equal(h5.docAttrs.get('data-ag-theme-mode'), 'dark');
  assert.equal(h5.docAttrs.get('data-ag-preset'), 'codex-dark');
});

test('20-theme-sync.js sanitizes custom preset names in localStorage getItem/setItem and on sync', () => {
  const h = createRuntimeHarness({
    initialStorage: {
      'theme-preset-light': 'codex-pure-white',
      'theme-preset-dark': 'codex-dark',
      'other-key': 'codex-dark'
    }
  });
  h.boot();

  // Initial sync rewrote stored custom preset names to native defaults
  assert.equal(h.rawStorage.get('theme-preset-light'), 'Default Light');
  assert.equal(h.rawStorage.get('theme-preset-dark'), 'Default Dark');
  assert.equal(h.rawStorage.get('other-key'), 'codex-dark');

  // Hooked localStorage.setItem sanitizes custom presets before persisting
  h.sandbox.localStorage.setItem('theme-preset-light', 'codex-pure-white');
  h.sandbox.localStorage.setItem('theme-preset-dark', 'onyx-dark');
  assert.equal(h.rawStorage.get('theme-preset-light'), 'Default Light');
  assert.equal(h.rawStorage.get('theme-preset-dark'), 'Default Dark');

  // Hooked localStorage.getItem sanitizes even if raw storage was mutated directly via prototype
  h.sandbox.Storage.prototype.setItem.call(h.sandbox.localStorage, 'theme-preset-light', 'codex-pure-white');
  h.sandbox.Storage.prototype.setItem.call(h.sandbox.localStorage, 'theme-preset-dark', 'codex-dark');
  assert.equal(h.sandbox.localStorage.getItem('theme-preset-light'), 'Default Light');
  assert.equal(h.sandbox.localStorage.getItem('theme-preset-dark'), 'Default Dark');
  assert.equal(h.sandbox.localStorage.getItem('other-key'), 'codex-dark');

  // Scheduled sync callback runs cleanly when theme-mode is written
  h.sandbox.localStorage.setItem('theme-mode', 'dark');
  assert.equal(h.scheduledTimeouts.length, 3);
  h.scheduledTimeouts[2].fn();
  assert.equal(h.docAttrs.get('data-ag-theme-mode'), 'dark');
});

test('20-theme-sync.js supports Swarm iframe host theme mode inheritance and titlebar overlay calls', () => {
  // Swarm iframe fallback + __ag_set_host_theme_mode('dark'|'light')
  const swarm = createRuntimeHarness({
    href: 'plugin://swarm--panel/index.html',
    isSwarmFrame: true,
    prefersDark: false,
    colorScheme: 'light'
  });
  swarm.boot();
  assert.equal(swarm.docAttrs.get('data-ag-theme-mode'), 'light');
  assert.equal(swarm.docAttrs.get('data-ag-preset'), 'codex-pure-white');
  assert.equal(swarm.sandbox.document.documentElement.style.colorScheme, 'light');

  swarm.sandbox.__ag_set_host_theme_mode('dark');
  assert.equal(swarm.docAttrs.get('data-ag-theme-mode'), 'dark');
  assert.equal(swarm.docAttrs.get('data-ag-preset'), 'codex-dark');
  assert.equal(swarm.sandbox.document.documentElement.style.colorScheme, 'dark');

  // Invalid mode is ignored
  swarm.sandbox.__ag_set_host_theme_mode('sepia');
  assert.equal(swarm.docAttrs.get('data-ag-theme-mode'), 'dark');

  swarm.sandbox.__ag_set_host_theme_mode('light');
  assert.equal(swarm.docAttrs.get('data-ag-theme-mode'), 'light');
  assert.equal(swarm.docAttrs.get('data-ag-preset'), 'codex-pure-white');
  assert.equal(swarm.sandbox.document.documentElement.style.colorScheme, 'light');

  // electronNative.setTitleBarOverlay uses CSS vars when available and defaults otherwise
  const withVars = createRuntimeHarness({
    computedVars: { '--sidebar': '#FAFAFB', '--foreground': '#111111' }
  });
  withVars.boot();
  assert.deepEqual(withVars.overlayCalls, [{ color: '#FAFAFB', symbolColor: '#111111' }]);

  const fallback = createRuntimeHarness();
  fallback.boot();
  assert.deepEqual(fallback.overlayCalls, [{ color: '#F9F9F9', symbolColor: '#0D0D0D' }]);

  // Toggling body.dark triggers MutationObserver -> updates overlay to dark fallback colors
  fallback.bodyClassSet.add('dark');
  assert.equal(fallback.observerCallbacks.length, 1);
  fallback.observerCallbacks[0]();
  assert.deepEqual(fallback.overlayCalls, [
    { color: '#F9F9F9', symbolColor: '#0D0D0D' },
    { color: '#232323', symbolColor: '#FFFFFF' }
  ]);
});

test('20-theme-sync.js cleans up __ag_sync_preset_fn and __ag_set_host_theme_mode on disable and sparse reload', () => {
  const h = createRuntimeHarness({ colorScheme: 'light' });
  h.boot({ enabled: true });
  const overlayBefore = h.overlayCalls.length;
  h.boot({ enabled: false });
  assert.equal(h.sandbox.__ag_sync_preset_fn, null);
  assert.equal(h.sandbox.__ag_set_host_theme_mode, null);
  const t0 = h.scheduledTimeouts.length;
  h.sandbox.localStorage.setItem('theme-mode', 'dark');
  for (let i = t0; i < h.scheduledTimeouts.length; i++) h.scheduledTimeouts[i].fn();
  assert.equal(h.docAttrs.get('data-ag-preset'), undefined);
  assert.equal(h.docAttrs.get('data-ag-theme-mode'), undefined);
  assert.equal(h.overlayCalls.length, overlayBefore);

  const hSparse = createRuntimeHarness({ colorScheme: 'light' });
  hSparse.boot({ parts: [PART_HEAD, PART_GUARDS, PART_THEME, PART_TAIL], enabled: true });
  const overlaySparse = hSparse.overlayCalls.length;
  hSparse.boot({
    parts: [PART_HEAD, PART_GUARDS, PART_TAIL],
    enabled: true,
    modules: { theme: false, i18n: false, metrics: false, deadlockHealer: true, zoomShortcuts: true }
  });
  assert.equal(hSparse.sandbox.__ag_sync_preset_fn, null);
  assert.equal(hSparse.sandbox.__ag_set_host_theme_mode, null);
  const t1 = hSparse.scheduledTimeouts.length;
  hSparse.sandbox.localStorage.setItem('theme-mode', 'dark');
  for (let i = t1; i < hSparse.scheduledTimeouts.length; i++) hSparse.scheduledTimeouts[i].fn();
  assert.equal(hSparse.docAttrs.get('data-ag-preset'), undefined);
  assert.equal(hSparse.overlayCalls.length, overlaySparse);
});
