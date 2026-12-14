/**
 * tests/features-bundle.test.mjs — Selective Feature Selection & Bundle Isolation Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  parseFeatureSelection,
  getSparseCheckoutPaths,
  getExcludedCoreRelPaths
} from '../core/installer/features.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('parseFeatureSelection resolves --only and --without flags cleanly', () => {
  const defaultSel = parseFeatureSelection();
  assert.equal(defaultSel.explicit, false);
  assert.deepEqual(defaultSel.selected, {
    theme: true,
    i18n: true,
    metrics: true,
    fixes: true,
    suggest: false,
    activity: false,
    analytics: true
  });

  const onlyI18n = parseFeatureSelection({ onlyArg: 'i18n,metrics' });
  assert.equal(onlyI18n.explicit, true);
  assert.deepEqual(onlyI18n.selected, {
    theme: false,
    i18n: true,
    metrics: true,
    fixes: false,
    suggest: false,
    activity: false,
    analytics: false
  });
  assert.deepEqual(onlyI18n.modulesPatch, {
    theme: false,
    i18n: true,
    metrics: true,
    deadlockHealer: false,
    zoomShortcuts: false,
    promptSuggestions: false,
    activityView: false,
    usageAnalytics: false
  });

  const onlySuggest = parseFeatureSelection({ onlyArg: 'i18n,suggest' });
  assert.equal(onlySuggest.selected.suggest, true);
  assert.equal(onlySuggest.modulesPatch.promptSuggestions, true);
  assert.equal(onlySuggest.selected.activity, false);
  assert.equal(onlySuggest.modulesPatch.activityView, false);

  const onlyActivity = parseFeatureSelection({ onlyArg: 'theme,activity' });
  assert.equal(onlyActivity.selected.activity, true);
  assert.equal(onlyActivity.modulesPatch.activityView, true);

  const withoutMetrics = parseFeatureSelection({ withoutArg: 'metrics,fixes' });
  assert.equal(withoutMetrics.explicit, true);
  assert.deepEqual(withoutMetrics.selected, {
    theme: true,
    i18n: true,
    metrics: false,
    fixes: false,
    suggest: false,
    activity: false,
    analytics: true
  });

  assert.throws(() => parseFeatureSelection({ onlyArg: 'nonexistent' }), /Unknown feature/);
});

test('getSparseCheckoutPaths and getExcludedCoreRelPaths partition modules accurately', () => {
  const onlyI18n = parseFeatureSelection({ onlyArg: 'i18n' });
  const paths = getSparseCheckoutPaths(onlyI18n.selected);
  assert.ok(paths.includes('/core/i18n.json'));
  assert.ok(paths.includes('/core/runtime/60-i18n-engine.js'));
  assert.ok(paths.includes('/core/styles/45-settings-ui.css'));
  assert.ok(paths.includes('/core/runtime/75-settings-ui.js'));
  assert.ok(paths.includes('/core/daemon/updater.mjs'));
  assert.ok(!paths.includes('/core/styles/10-light-codex.css'));
  assert.ok(!paths.includes('/core/runtime/50-telemetry-ui.js'));

  const excluded = getExcludedCoreRelPaths(onlyI18n.selected);
  assert.ok(excluded.includes('styles/10-light-codex.css'));
  assert.ok(excluded.includes('runtime/50-telemetry-ui.js'));
  assert.ok(!excluded.includes('i18n.json'));

  const onlySuggest = parseFeatureSelection({ onlyArg: 'suggest' });
  const suggestSparse = getSparseCheckoutPaths(onlySuggest.selected);
  const suggestExcluded = getExcludedCoreRelPaths(onlySuggest.selected);
  assert.ok(suggestSparse.includes('/core/daemon/prompt-suggest.mjs'));
  assert.ok(suggestSparse.includes('/core/daemon/protobuf.mjs'));
  assert.ok(!suggestExcluded.includes('daemon/protobuf.mjs'));
});

test('analytics-only installs keep their SQLite parser and quota UI while other profiles omit analytics', () => {
  const { selected, modulesPatch } = parseFeatureSelection({ onlyArg: 'analytics' });
  assert.equal(modulesPatch.usageAnalytics, true);
  assert.equal(modulesPatch.metrics, false);
  const sparse = getSparseCheckoutPaths(selected);
  const excluded = getExcludedCoreRelPaths(selected);
  for (const rel of ['daemon/usage-analytics.mjs', 'daemon/protobuf.mjs',
    'runtime/68-usage-analytics.js', 'styles/42-usage-analytics.css',
    'runtime/55-quota-ui.js', 'styles/35-quota.css']) {
    assert.ok(sparse.includes('/core/' + rel), rel);
    assert.ok(!excluded.includes(rel), rel);
  }
  const metricsOnly = parseFeatureSelection({ onlyArg: 'metrics' });
  assert.equal(metricsOnly.modulesPatch.usageAnalytics, false);
  const metricsExcluded = getExcludedCoreRelPaths(metricsOnly.selected);
  assert.ok(metricsExcluded.includes('daemon/usage-analytics.mjs'));
  assert.ok(!metricsExcluded.includes('daemon/protobuf.mjs'));
});

function createBundleVmSandbox() {
  const docAttrs = new Map();
  const headChildren = [];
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
    classList: { contains: () => false },
    style: { removeProperty() {} }
  };
  const fakeDocument = {
    head: headEl,
    body: bodyEl,
    hidden: false,
    documentElement: {
      style: { colorScheme: 'light', removeProperty() {} },
      setAttribute: (k, v) => docAttrs.set(k, v),
      getAttribute: (k) => docAttrs.get(k) ?? null,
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
    querySelector: () => null,
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => false }),
    addEventListener() {},
    removeEventListener() {}
  };

  const fakeWindow = {
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    getComputedStyle: () => ({ getPropertyValue: () => '' })
  };
  fakeWindow.top = fakeWindow;
  fakeWindow.window = fakeWindow;
  fakeWindow.document = fakeDocument;
  fakeWindow.localStorage = { getItem: () => null, setItem() {} };
  fakeWindow.Storage = { prototype: fakeWindow.localStorage };
  fakeWindow.NodeFilter = { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
  fakeWindow.MutationObserver = class {
    observe() {}
    disconnect() {}
  };

  return { fakeWindow, docAttrs, headChildren };
}

test('Assembled partial runtime bundles execute without ReferenceError when optional parts are omitted', () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const readPart = (name) => fs.readFileSync(path.join(runtimeDir, name), 'utf8');

  const scenarios = [
    {
      name: 'i18n-only',
      parts: ['00-head.js', '60-i18n-engine.js', '90-tail.js'],
      modules: { theme: false, i18n: true, metrics: false, deadlockHealer: false, zoomShortcuts: false }
    },
    {
      name: 'theme-only',
      parts: ['00-head.js', '20-theme-sync.js', '90-tail.js'],
      modules: { theme: true, i18n: false, metrics: false, deadlockHealer: false, zoomShortcuts: false }
    },
    {
      name: 'metrics-only',
      parts: ['00-head.js', '30-antigravity-probe.js', '40-status-machine.js', '50-telemetry-ui.js', '90-tail.js'],
      modules: { theme: false, i18n: false, metrics: true, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false }
    },
    {
      name: 'suggest-only',
      parts: ['00-head.js', '70-prompt-suggestions.js', '90-tail.js'],
      modules: { theme: false, i18n: false, metrics: false, promptSuggestions: true, deadlockHealer: false, zoomShortcuts: false }
    },
    {
      name: 'activity-only',
      parts: ['00-head.js', '65-activity-view.js', '90-tail.js'],
      modules: { theme: false, i18n: false, metrics: false, activityView: true, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false }
    },
    {
      name: 'analytics-only',
      parts: ['00-head.js', '55-quota-ui.js', '68-usage-analytics.js', '75-settings-ui.js', '90-tail.js'],
      modules: { theme: false, i18n: false, metrics: false, quota: true, usageAnalytics: true }
    },
    {
      name: 'settings-ui',
      parts: ['00-head.js', '75-settings-ui.js', '90-tail.js'],
      modules: { theme: false, i18n: true, metrics: false, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false }
    }
  ];

  for (const sc of scenarios) {
    const { fakeWindow, docAttrs, headChildren } = createBundleVmSandbox();
    const code = sc.parts.map(readPart).join('\n');
    const boot = {
      version: '1.0.0-test',
      platform: 'darwin',
      enabled: true,
      preset: 'codex-pure-white',
      cssText: sc.modules.theme ? 'body { color: #000; }' : '',
      customCss: '',
      themeVars: {},
      i18nDict: sc.modules.i18n ? { Settings: '设置' } : {},
      modules: sc.modules,
      selectors: {},
      userConfig: { modules: sc.modules },
      customJs: ''
    };
    const sandbox = {
      ...fakeWindow,
      __AG_BOOT_PAYLOAD__: boot
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);
    assert.equal(sandbox.__ag_patch_version, '1.0.0-test', `${sc.name} should finish booting cleanly`);
    const mountedStyle = headChildren.find((el) => el.id === 'ag-codex-theme');
    assert.ok(mountedStyle && mountedStyle.textContent.length > 0, `${sc.name} should mount #ag-codex-theme style`);
    if (!sc.modules.theme) {
      assert.equal(docAttrs.get('data-ag-preset'), undefined, `${sc.name} must not set theme preset attr`);
    } else {
      assert.equal(docAttrs.get('data-ag-preset'), 'codex-pure-white');
    }
  }
});

test('10-guards.js handlers are present in full bundle and absent in --without fixes bundle', () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const allParts = fs
    .readdirSync(runtimeDir)
    .filter((f) => f.endsWith('.js'))
    .sort();

  const buildBundleCode = (selection) => {
    const excluded = new Set(getExcludedCoreRelPaths(selection.selected));
    const includedParts = allParts.filter((f) => !excluded.has(`runtime/${f}`));
    return {
      includedParts,
      code: includedParts.map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8')).join('\n')
    };
  };

  const fullSel = parseFeatureSelection();
  const fullBundle = buildBundleCode(fullSel);
  assert.ok(fullBundle.includedParts.includes('10-guards.js'));
  assert.ok(fullBundle.code.includes('window.__ag_settings_click_fn = (e) =>'));
  assert.ok(fullBundle.code.includes('window.__ag_zoom_keydown_fn = (e) =>'));

  const fullVm = createBundleVmSandbox();
  const fullSandbox = {
    ...fullVm.fakeWindow,
    URL,
    __AG_BOOT_PAYLOAD__: {
      version: '1.0.0-full',
      platform: 'darwin',
      enabled: true,
      preset: 'codex-pure-white',
      cssText: 'body {}',
      modules: fullSel.modulesPatch,
      userConfig: { modules: fullSel.modulesPatch }
    }
  };
  fullSandbox.window = fullSandbox;
  fullSandbox.top = fullSandbox;
  vm.createContext(fullSandbox);
  vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${fullBundle.code}`, fullSandbox);
  assert.equal(typeof fullSandbox.__ag_settings_click_fn, 'function');
  assert.equal(typeof fullSandbox.__ag_zoom_keydown_fn, 'function');
  assert.equal(fullSandbox.__ag_settings_guard_installed, true);
  assert.equal(fullSandbox.__ag_zoom_guard_installed, true);

  const withoutFixesSel = parseFeatureSelection({ withoutArg: 'fixes' });
  const withoutFixesBundle = buildBundleCode(withoutFixesSel);
  assert.equal(withoutFixesBundle.includedParts.includes('10-guards.js'), false);
  assert.equal(withoutFixesBundle.code.includes('window.__ag_settings_click_fn = (e) =>'), false);
  assert.equal(withoutFixesBundle.code.includes('window.__ag_zoom_keydown_fn = (e) =>'), false);

  const noFixesVm = createBundleVmSandbox();
  const noFixesSandbox = {
    ...noFixesVm.fakeWindow,
    URL,
    __AG_BOOT_PAYLOAD__: {
      version: '1.0.0-nofixes',
      platform: 'darwin',
      enabled: true,
      preset: 'codex-pure-white',
      cssText: 'body {}',
      modules: withoutFixesSel.modulesPatch,
      userConfig: { modules: withoutFixesSel.modulesPatch }
    }
  };
  noFixesSandbox.window = noFixesSandbox;
  noFixesSandbox.top = noFixesSandbox;
  vm.createContext(noFixesSandbox);
  vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${withoutFixesBundle.code}`, noFixesSandbox);
  assert.equal(noFixesSandbox.__ag_settings_click_fn, undefined);
  assert.equal(noFixesSandbox.__ag_zoom_keydown_fn, undefined);
  assert.equal(noFixesSandbox.__ag_settings_guard_installed, undefined);
  assert.equal(noFixesSandbox.__ag_zoom_guard_installed, undefined);
});

test('core/daemon.mjs loads cleanly in --only theme,i18n sparse copy without loading node:sqlite or emitting ExperimentalWarning', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sparse-test-'));
  try {
    const sparseSel = parseFeatureSelection({ onlyArg: 'theme,i18n' });
    const sparsePaths = getSparseCheckoutPaths(sparseSel.selected);
    for (const rel of sparsePaths) {
      const cleanRel = rel.replace(/^\/+/, '');
      const src = path.join(ROOT_DIR, cleanRel);
      const dst = path.join(tmpDir, cleanRel);
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
    }
    const { spawnSync } = await import('node:child_process');
    const { pathToFileURL } = await import('node:url');
    const childEnv = { ...process.env, AG_DAEMON_LIBRARY: '1' };
    if (childEnv.NODE_OPTIONS) {
      childEnv.NODE_OPTIONS = childEnv.NODE_OPTIONS.replace(/--disable-warning=\S+/g, '').trim();
    }
    const res = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const m = await import(${JSON.stringify(
          pathToFileURL(path.join(tmpDir, 'core', 'daemon.mjs')).href
        )}); console.log(JSON.stringify({ ok: true, emptyParse: m.parseConversationMetrics('x', '.') }));`
      ],
      { encoding: 'utf8', env: childEnv }
    );
    assert.equal(res.status, 0, `sparse daemon import failed: ${res.stderr}`);
    assert.equal(res.stderr.includes('SQLite is an experimental feature'), false, `unexpected SQLite ExperimentalWarning on stderr: ${res.stderr}`);
    assert.equal(res.stderr.includes('ExperimentalWarning'), false, `unexpected ExperimentalWarning on stderr: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.emptyParse, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
