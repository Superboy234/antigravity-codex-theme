/**
 * tests/cdp-target-backoff.test.mjs — Bounded Backoff, Cold-Start Retry & Event-Driven Target Discovery Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SKIPPED_TARGET_BACKOFF_MS,
  getNextSkippedTargetEntry,
  isSkippedTargetCoolingDown,
  shouldTriggerImmediateTargetDiscovery,
  isColdStartTriggerFile,
  trimLogFileIfOversized,
  createCdpManager
} from '../core/daemon/cdp-bridge.mjs';
import { readRecentLsRetryInfo } from '../core/daemon/ls-log.mjs';
import {
  createMockCdpServer,
  createMockWebSocketHarness,
  createMockWatchDir,
  waitUntil
} from './helpers/cdp-mock.mjs';

test('getNextSkippedTargetEntry backs off 4s -> 10s -> 25s and exhausts genuine non-host targets', () => {
  const origin = 'http://127.0.0.1:49152';
  let entry = null;
  let t = 1_000_000;

  for (let i = 0; i < SKIPPED_TARGET_BACKOFF_MS.length; i++) {
    entry = getNextSkippedTargetEntry(entry, { origin, nowMs: t, timedOut: false });
    assert.equal(entry.attempts, i + 1);
    assert.equal(entry.exhausted, false);
    assert.equal(entry.nextRetryAtMs, t + SKIPPED_TARGET_BACKOFF_MS[i]);
    assert.equal(isSkippedTargetCoolingDown(entry, origin, t + SKIPPED_TARGET_BACKOFF_MS[i] - 1), true);
    assert.equal(isSkippedTargetCoolingDown(entry, origin, t + SKIPPED_TARGET_BACKOFF_MS[i]), false);
    t = entry.nextRetryAtMs;
  }

  // 4th consecutive confirmed non-host probe stops infinite retries for the same origin
  entry = getNextSkippedTargetEntry(entry, { origin, nowMs: t, timedOut: false });
  assert.equal(entry.exhausted, true);
  assert.equal(isSkippedTargetCoolingDown(entry, origin, t + 60 * 60 * 1000), true);

  // Origin navigation immediately clears cooldown
  assert.equal(isSkippedTargetCoolingDown(entry, 'http://127.0.0.1:49999', t), false);
});

test('Transient Runtime.evaluate timeouts retry quickly without exhausting non-host retry budget', () => {
  const origin = 'http://127.0.0.1:49152';
  let entry = null;
  let t = 2_000_000;

  for (let i = 0; i < 4; i++) {
    entry = getNextSkippedTargetEntry(entry, { origin, nowMs: t, timedOut: true });
    assert.equal(entry.exhausted, false);
    assert.equal(entry.attempts, 0);
    assert.equal(entry.timeoutCount, i + 1);
    const expectedDelay = i < 3 ? 3000 : 12000;
    assert.equal(entry.nextRetryAtMs, t + expectedDelay);
    assert.equal(isSkippedTargetCoolingDown(entry, origin, t + expectedDelay - 1), true);
    assert.equal(isSkippedTargetCoolingDown(entry, origin, t + expectedDelay), false);
    t = entry.nextRetryAtMs;
  }
});

test('shouldTriggerImmediateTargetDiscovery matches Swarm iframes, new host pages, and child frame events while rejecting noise', () => {
  const attachedSet = new Set(['PAGE_ATTACHED', 'SWARM_ATTACHED']);
  const attachedMap = new Map([
    ['PAGE_ATTACHED', {}],
    ['SWARM_ATTACHED', {}]
  ]);

  // 1. Target.targetCreated / Target.targetInfoChanged for Swarm OOPIF iframes
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetCreated',
        params: {
          targetInfo: {
            targetId: 'SWARM_NEW_1',
            type: 'iframe',
            url: 'plugin://swarm--swarm_board-56665/?token=abc&conversationId=123'
          }
        }
      },
      attachedSet
    ),
    true
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetInfoChanged',
        params: {
          targetInfo: {
            targetId: 'SWARM_NEW_2',
            type: 'iframe',
            url: 'plugin://swarm--swarm_board-56665/?token=def'
          }
        }
      },
      attachedMap
    ),
    true
  );

  // Already-attached Swarm iframe is deduplicated
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetCreated',
        params: {
          targetInfo: {
            targetId: 'SWARM_ATTACHED',
            type: 'iframe',
            url: 'plugin://swarm--swarm_board-56665/?token=abc'
          }
        }
      },
      attachedMap
    ),
    false
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetInfoChanged',
        params: {
          targetInfo: {
            targetId: 'SWARM_ATTACHED',
            type: 'iframe',
            url: 'plugin://swarm--swarm_board-56665/?token=abc'
          }
        }
      },
      attachedSet
    ),
    false
  );

  // Non-swarm iframes are rejected on Target.*
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetCreated',
        params: {
          targetInfo: {
            targetId: 'IFRAME_OTHER',
            type: 'iframe',
            url: 'https://127.0.0.1:56622/preview'
          }
        }
      },
      attachedSet
    ),
    false
  );

  // 2. Newly opened Antigravity page targets
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetCreated',
        params: {
          targetInfo: {
            targetId: 'PAGE_NEW_1',
            type: 'page',
            title: 'Antigravity',
            url: 'https://127.0.0.1:56622/c/new-conv'
          }
        }
      },
      attachedSet
    ),
    true
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetInfoChanged',
        params: {
          targetInfo: {
            targetId: 'PAGE_NEW_VSCODE',
            type: 'page',
            title: 'Workspace - Antigravity',
            url: 'vscode-file://vscode-app/index.html'
          }
        }
      },
      attachedSet
    ),
    true
  );

  // Reject already-attached page, devtools, Launchpad, data: splash pages, external pages, workers, and cooling-down skipped targets
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetInfoChanged',
        params: {
          targetInfo: {
            targetId: 'PAGE_ATTACHED',
            type: 'page',
            title: 'Antigravity',
            url: 'https://127.0.0.1:56622/c/abc'
          }
        }
      },
      attachedSet
    ),
    false
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetCreated',
        params: {
          targetInfo: {
            targetId: 'DEVTOOLS_1',
            type: 'page',
            title: 'DevTools',
            url: 'devtools://devtools/bundled/inspector.html'
          }
        }
      },
      attachedSet
    ),
    false
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetCreated',
        params: {
          targetInfo: {
            targetId: 'LAUNCHPAD_1',
            type: 'page',
            title: 'Antigravity Launchpad',
            url: 'https://127.0.0.1:56622/'
          }
        }
      },
      attachedSet
    ),
    false
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetCreated',
        params: {
          targetInfo: {
            targetId: 'SPLASH_1',
            type: 'page',
            title: 'data:text/html,...',
            url: 'data:text/html,<!doctype html><html></html>'
          }
        }
      },
      attachedSet
    ),
    false
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetCreated',
        params: {
          targetInfo: {
            targetId: 'EXTERNAL_1',
            type: 'page',
            title: 'Example',
            url: 'https://example.com/'
          }
        }
      },
      attachedSet
    ),
    false
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetCreated',
        params: {
          targetInfo: {
            targetId: 'WORKER_1',
            type: 'worker',
            url: 'https://127.0.0.1:56622/worker.js'
          }
        }
      },
      attachedSet
    ),
    false
  );
  const skippedTargets = new Map([
    [
      'PAGE_NON_HOST',
      getNextSkippedTargetEntry(null, { origin: 'http://127.0.0.1:9999', nowMs: 1000, timedOut: false })
    ]
  ]);
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Target.targetInfoChanged',
        params: {
          targetInfo: {
            targetId: 'PAGE_NON_HOST',
            type: 'page',
            title: 'Other Local App',
            url: 'http://127.0.0.1:9999/dashboard'
          }
        }
      },
      attachedSet,
      { skippedTargets, nowMs: 2000 }
    ),
    false
  );

  // 3. Page.frameNavigated: only child Swarm frames trigger immediate discovery
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Page.frameNavigated',
        params: {
          frame: {
            id: 'SWARM_FRAME_NEW',
            parentId: 'PAGE_ATTACHED',
            url: 'plugin://swarm--swarm_board-56665/?token=xyz'
          }
        }
      },
      attachedSet
    ),
    true
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Page.frameNavigated',
        params: {
          frame: {
            id: 'SWARM_ATTACHED',
            parentId: 'PAGE_ATTACHED',
            url: 'plugin://swarm--swarm_board-56665/?token=xyz'
          }
        }
      },
      attachedSet
    ),
    false
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Page.frameNavigated',
        params: {
          frame: {
            id: 'CHILD_NON_SWARM',
            parentId: 'PAGE_ATTACHED',
            url: 'https://127.0.0.1:56622/subframe'
          }
        }
      },
      attachedSet
    ),
    false
  );
  // Top-level frames without parentId are handled by checkAndInject(), never immediate discovery
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Page.frameNavigated',
        params: {
          frame: {
            id: 'TOP_SWARM',
            url: 'plugin://swarm--swarm_board-56665/?token=xyz'
          }
        }
      },
      attachedSet
    ),
    false
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Page.frameNavigated',
        params: {
          frame: {
            id: 'TOP_PAGE',
            url: 'https://127.0.0.1:56622/c/123'
          }
        }
      },
      attachedSet
    ),
    false
  );

  // 4. Page.frameAttached: child frame mount triggers discovery; missing parentFrameId or already-attached frameId does not
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Page.frameAttached',
        params: { frameId: 'CHILD_NEW', parentFrameId: 'PAGE_ATTACHED' }
      },
      attachedSet
    ),
    true
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Page.frameAttached',
        params: { frameId: 'SWARM_ATTACHED', parentFrameId: 'PAGE_ATTACHED' }
      },
      attachedSet
    ),
    false
  );
  assert.equal(
    shouldTriggerImmediateTargetDiscovery(
      {
        method: 'Page.frameAttached',
        params: { frameId: 'ROOT_ONLY' }
      },
      attachedSet
    ),
    false
  );

  // 5. Unrelated events / malformed inputs
  assert.equal(shouldTriggerImmediateTargetDiscovery({ method: 'Target.targetDestroyed', params: {} }, attachedSet), false);
  assert.equal(shouldTriggerImmediateTargetDiscovery({ method: 'Page.loadEventFired', params: {} }, attachedSet), false);
  assert.equal(shouldTriggerImmediateTargetDiscovery(null, attachedSet), false);
});

test('createCdpManager enables Target.setDiscoverTargets on host pages and attaches Swarm iframes immediately on CDP events', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cdp-event-test-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  const cdpServer = createMockCdpServer();
  const { port } = await cdpServer.start();
  fs.writeFileSync(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

  const wsHarness = createMockWebSocketHarness();
  const mockWatch = createMockWatchDir();

  let manager = null;
  try {
    wsHarness.install();
    const initialTargets = [
      {
        id: 'HOST_PAGE_1',
        type: 'page',
        title: 'Antigravity',
        url: `https://127.0.0.1:${port}/c/conv-1`,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/HOST_PAGE_1`
      }
    ];
    cdpServer.setTargets(initialTargets);

    const bundleCtrl = {
      rebuildBundleIfNeeded: () => false,
      getState: () => ({
        cachedInjectScript: 'window.__ag_test = 1;',
        cachedPatchVersion: '1.4.2-test',
        activeConfig: {
          enabled: true,
          allowedOrigins: ['http://127.0.0.1', 'https://127.0.0.1', 'vscode-file://', 'plugin://swarm--'],
          modules: { metrics: false, sshRemote: false, promptSuggestions: false },
          endpoints: [
            {
              channel: 'stable',
              portFile,
              fallbackPort: null,
              channelInstalled: true,
              conversationsDir: tmpDir,
              lsLogFile: ''
            }
          ]
        }
      })
    };

    manager = createCdpManager({
      bundleCtrl,
      metricsReader: { parseConversationMetrics: () => null },
      hasSqlite: () => false,
      runOnce: false,
      safeMode: true,
      immediateDiscoveryDelayMs: 8,
      coldStartDiscoveryDelayMs: 5,
      launchWatchCooldownMs: 80,
      navDebounceMs: 15,
      watchDirImpl: mockWatch.watchDirImpl
    });

    await manager.sync();
    assert.equal(cdpServer.getListFetchCount(), 1);
    const hostWs = wsHarness.socketsByUrl.get(`ws://127.0.0.1:${port}/devtools/page/HOST_PAGE_1`);
    assert.ok(hostWs, 'Host page WebSocket should be attached');
    assert.ok(
      hostWs.sentMethods.includes('Target.setDiscoverTargets'),
      'Host page should enable Target.setDiscoverTargets'
    );

    // 1. Open a Swarm OOPIF iframe after initial attach: Target.targetCreated must attach immediately
    const swarmUrl = 'plugin://swarm--swarm_board-56665/?token=tok1&conversationId=conv-1';
    const swarmWsUrl = `ws://127.0.0.1:${port}/devtools/page/SWARM_1`;
    cdpServer.setTargets([
      ...initialTargets,
      {
        id: 'SWARM_1',
        type: 'iframe',
        parentId: 'HOST_PAGE_1',
        title: swarmUrl,
        url: swarmUrl,
        webSocketDebuggerUrl: swarmWsUrl
      }
    ]);
    hostWs.emitCdpEvent({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'SWARM_1', type: 'iframe', url: swarmUrl } }
    });

    await waitUntil(() => wsHarness.socketsByUrl.has(swarmWsUrl), 500);
    const swarmWs = wsHarness.socketsByUrl.get(swarmWsUrl);
    assert.ok(swarmWs, 'Swarm iframe should attach immediately without waiting 12.5s');
    assert.equal(
      swarmWs.sentMethods.includes('Target.setDiscoverTargets'),
      false,
      'Swarm iframe itself must not call Target.setDiscoverTargets'
    );
    assert.equal(cdpServer.getListFetchCount(), 2);

    // 2. Burst of Page.frameAttached events must coalesce to a single discovery pass (500ms cooldown)
    const countBeforeBurst = cdpServer.getListFetchCount();
    for (let i = 0; i < 6; i++) {
      hostWs.emitCdpEvent({
        method: 'Page.frameAttached',
        params: { frameId: `BURST_F_${i}`, parentFrameId: 'HOST_PAGE_1' }
      });
    }
    await waitUntil(() => cdpServer.getListFetchCount() === countBeforeBurst + 1, 500);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      cdpServer.getListFetchCount(),
      countBeforeBurst + 1,
      'Page.frameAttached burst must coalesce to 1 discovery fetch'
    );

    // 3. Target event arriving WHILE sync() is in-flight must queue pendingImmediateDiscovery and run a follow-up sync
    const swarm2Url = 'plugin://swarm--swarm_board-56665/?token=tok2&conversationId=conv-2';
    const swarm2WsUrl = `ws://127.0.0.1:${port}/devtools/page/SWARM_2`;
    const heldFetch = cdpServer.holdNextList();

    // Trigger an in-flight discovery via a Target.targetCreated for an upcoming target
    hostWs.emitCdpEvent({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'SWARM_2', type: 'iframe', url: swarm2Url } }
    });
    const releaseBlockedFetch = await heldFetch;

    // While the in-flight /json/list request is blocked (targetList does not contain SWARM_2 yet),
    // add SWARM_2 to targetList and emit Target.targetInfoChanged so pendingImmediateDiscovery is set!
    cdpServer.setTargets([
      ...cdpServer.getTargets(),
      {
        id: 'SWARM_2',
        type: 'iframe',
        parentId: 'HOST_PAGE_1',
        title: swarm2Url,
        url: swarm2Url,
        webSocketDebuggerUrl: swarm2WsUrl
      }
    ]);
    hostWs.emitCdpEvent({
      method: 'Target.targetInfoChanged',
      params: { targetInfo: { targetId: 'SWARM_2', type: 'iframe', url: swarm2Url } }
    });
    // Release the stale in-flight response (snapshotted BEFORE SWARM_2 was added) — SWARM_2 can ONLY attach via follow-up sync
    const fetchesAtBlock = cdpServer.getListFetchCount();
    releaseBlockedFetch();
    await waitUntil(
      () => cdpServer.getListFetchCount() >= fetchesAtBlock + 1 && wsHarness.socketsByUrl.has(swarm2WsUrl),
      500
    );
    assert.ok(wsHarness.socketsByUrl.has(swarm2WsUrl), 'Follow-up sync after in-flight sync should attach SWARM_2');

    // 4. closeAll() cancels pending immediate discovery timers without firing extra fetches
    const fetchesBeforeClose = cdpServer.getListFetchCount();
    hostWs.emitCdpEvent({
      method: 'Target.targetCreated',
      params: {
        targetInfo: {
          targetId: 'SWARM_AFTER_CLOSE',
          type: 'iframe',
          url: 'plugin://swarm--swarm_board-56665/?token=after-close'
        }
      }
    });
    manager.closeAll();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      cdpServer.getListFetchCount(),
      fetchesBeforeClose,
      'closeAll() must cancel pending immediate discovery timer'
    );
  } finally {
    if (manager) manager.closeAll();
    wsHarness.restore();
    cdpServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createCdpManager ignores foreign apps on fallbackPort (9222) and still triggers M2 auto-relaunch (Issue #21)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cdp-fallback-21-'));
  const missingPortFile = path.join(tmpDir, 'DevToolsActivePort');
  const cdpServer = createMockCdpServer();
  const { port: fallbackPort } = await cdpServer.start();

  let mockIsAntigravityHost = false;
  let hostProbeCount = 0;
  const wsHarness = createMockWebSocketHarness({
    onRuntimeEvaluate(expr) {
      if (expr.includes('__APP_CONFIG__')) {
        hostProbeCount += 1;
        return { result: { value: mockIsAntigravityHost } };
      }
      return { result: { value: 'light' } };
    }
  });
  wsHarness.install();

  const relaunchCalls = [];
  const mockRelaunchCtrl = {
    maybeAutoRelaunchColdStartWithoutCdp(args) {
      relaunchCalls.push({
        reachableChannels: Array.from(args.reachableChannels || [])
      });
      return false;
    },
    markCdpAttached() {}
  };
  const mockWatch = createMockWatchDir();

  let manager = null;
  try {
    const activeConfig = {
      enabled: true,
      channel: 'stable',
      allowedOrigins: [
        'http://127.0.0.1',
        'https://127.0.0.1',
        'http://localhost',
        'https://localhost',
        'vscode-file://',
        'plugin://swarm--'
      ],
      modules: { metrics: false, promptSuggestions: false, sshRemote: false, cdpAutoRelaunch: true },
      endpoints: [
        {
          channel: 'stable',
          channelInstalled: true,
          portFile: missingPortFile,
          fallbackPort,
          conversationsDir: tmpDir,
          lsLogFile: path.join(tmpDir, 'ls.log')
        }
      ]
    };
    const bundleCtrl = {
      rebuildBundleIfNeeded: () => false,
      getState: () => ({
        activeConfig,
        cachedInjectScript: 'void 0;',
        cachedPatchVersion: '1.4.4-test'
      })
    };

    const createFastManager = () =>
      createCdpManager({
        bundleCtrl,
        metricsReader: null,
        cdpRelaunchCtrl: mockRelaunchCtrl,
        hasSqlite: () => false,
        runOnce: false,
        immediateDiscoveryDelayMs: 8,
        coldStartDiscoveryDelayMs: 5,
        launchWatchCooldownMs: 80,
        navDebounceMs: 15,
        watchDirImpl: mockWatch.watchDirImpl
      });

    manager = createFastManager();

    // Case 1: Chrome/Chromium occupies fallbackPort with external https:// page (0 allowed-origin pages)
    cdpServer.setTargets([
      {
        id: 'CHROME_TAB_1',
        type: 'page',
        title: 'Example Domain',
        url: 'https://example.com/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${fallbackPort}/devtools/page/CHROME_TAB_1`
      }
    ]);
    await manager.sync();
    assert.equal(hostProbeCount, 0, 'External https:// page should be filtered out before WS probe');
    assert.equal(relaunchCalls.length, 1, 'Must invoke auto-relaunch when fallbackPort is occupied by Chrome');
    assert.deepEqual(relaunchCalls[0].reachableChannels, [], 'Unconfirmed fallbackPort must NOT populate reachableChannels');

    // Immediate second sync must respect fallbackPort backoff instead of hammering foreign 9222
    const fetchesAfterChrome = cdpServer.getListFetchCount();
    await manager.sync();
    assert.equal(cdpServer.getListFetchCount(), fetchesAfterChrome, 'Foreign fallbackPort must be backed off for 10s');
    manager.closeAll();

    // Case 2: Another Electron app occupies fallbackPort with http://127.0.0.1 page (rejected as non-host by attachTarget)
    relaunchCalls.length = 0;
    hostProbeCount = 0;
    mockIsAntigravityHost = false;
    cdpServer.setTargets([
      {
        id: 'FOREIGN_ELECTRON_1',
        type: 'page',
        title: 'Other Local Electron App',
        url: 'http://127.0.0.1:4173/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${fallbackPort}/devtools/page/FOREIGN_ELECTRON_1`
      }
    ]);
    manager = createFastManager();
    await manager.sync();
    assert.equal(hostProbeCount, 1, 'Foreign localhost Electron target must actually be WS-probed and rejected');
    assert.equal(
      relaunchCalls.length,
      1,
      'Must trigger auto-relaunch on the very first sync tick when foreign localhost Electron target is rejected as non-host'
    );
    assert.deepEqual(relaunchCalls[0].reachableChannels, []);
    manager.closeAll();

    // Case 3: Genuine Antigravity host on fallbackPort confirms host -> attaches and skips auto-relaunch
    relaunchCalls.length = 0;
    hostProbeCount = 0;
    mockIsAntigravityHost = true;
    cdpServer.setTargets([
      {
        id: 'REAL_AG_1',
        type: 'page',
        title: 'Antigravity',
        url: `https://127.0.0.1:${fallbackPort}/c/test`,
        webSocketDebuggerUrl: `ws://127.0.0.1:${fallbackPort}/devtools/page/REAL_AG_1`
      }
    ]);
    manager = createFastManager();
    await manager.sync();
    assert.equal(hostProbeCount, 1, 'Genuine Antigravity target on fallbackPort must be probed and confirmed');
    assert.equal(relaunchCalls.length, 0, 'Confirmed Antigravity host on fallbackPort must NOT trigger auto-relaunch');
  } finally {
    if (manager) manager.closeAll();
    wsHarness.restore();
    cdpServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isColdStartTriggerFile matches SingletonLock, SingletonSocket, lockfile, and portFile while ignoring runtime noise', () => {
  assert.equal(isColdStartTriggerFile('SingletonLock'), true);
  assert.equal(isColdStartTriggerFile('SingletonSocket'), true);
  assert.equal(isColdStartTriggerFile('lockfile'), true);
  assert.equal(isColdStartTriggerFile('DevToolsActivePort'), true);
  assert.equal(isColdStartTriggerFile('custom-port-file', 'custom-port-file'), true);
  assert.equal(isColdStartTriggerFile(null), true);
  assert.equal(isColdStartTriggerFile(''), true);

  assert.equal(isColdStartTriggerFile('DIPS-wal'), false);
  assert.equal(isColdStartTriggerFile('Preferences'), false);
  assert.equal(isColdStartTriggerFile('Local State'), false);
  assert.equal(isColdStartTriggerFile('Cookies-journal'), false);
  assert.equal(isColdStartTriggerFile('TransportSecurity'), false);
});

test('Idle watchDir triggers immediate cold-start probe on SingletonLock/DevToolsActivePort with cooldown and clean close (Issue #33)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-idle-watch-'));
  const mockWatch = createMockWatchDir();
  let manager = null;
  try {
    let relaunchProbes = 0;
    const mockRelaunchCtrl = {
      maybeAutoRelaunchColdStartWithoutCdp() {
        relaunchProbes += 1;
        return false;
      },
      markCdpAttached() {}
    };
    const activeConfig = {
      enabled: true,
      channel: 'stable',
      allowedOrigins: ['https://127.0.0.1'],
      modules: { theme: true, i18n: false, metrics: false, cdpAutoRelaunch: true },
      endpoints: [
        {
          channel: 'stable',
          portFile: path.join(tmpDir, 'DevToolsActivePort'),
          lsLogFile: path.join(tmpDir, 'language_server.log'),
          fallbackPort: 0,
          channelInstalled: true,
          conversationsDir: path.join(tmpDir, 'conversations')
        }
      ]
    };
    const bundleCtrl = {
      rebuildBundleIfNeeded: () => false,
      getState: () => ({
        activeConfig,
        cachedInjectScript: 'void 0;',
        cachedPatchVersion: '1.5.2-test'
      })
    };

    manager = createCdpManager({
      bundleCtrl,
      metricsReader: null,
      cdpRelaunchCtrl: mockRelaunchCtrl,
      hasSqlite: () => false,
      runOnce: false,
      immediateDiscoveryDelayMs: 8,
      coldStartDiscoveryDelayMs: 5,
      launchWatchCooldownMs: 80,
      navDebounceMs: 15,
      watchDirImpl: mockWatch.watchDirImpl
    });

    await manager.sync();
    assert.equal(relaunchProbes, 1, 'Initial idle sync runs once and arms the directory watcher');
    assert.equal(mockWatch.getActiveCount(), 1, 'Idle launch watcher must be armed for existing endpoint dir');

    // Non-launch runtime noise in the same dir must NOT wake up target discovery
    mockWatch.emit('change', 'DIPS-wal', tmpDir);
    await new Promise((r) => setTimeout(r, 7));
    assert.equal(relaunchProbes, 1, 'DIPS-wal noise must be ignored by idle launch watcher');

    // Cold-start SingletonLock creation must trigger an immediate discovery probe
    const lockEmittedAt = Date.now();
    mockWatch.emit('rename', 'SingletonLock', tmpDir);
    await waitUntil(() => relaunchProbes === 2, 300);
    assert.equal(relaunchProbes, 2, 'SingletonLock creation must trigger immediate cold-start relaunch probe');

    // Cooldown assertion: immediate DevToolsActivePort event within launchWatchCooldownMs (80ms) is suppressed
    mockWatch.emit('rename', 'DevToolsActivePort', tmpDir);
    await new Promise((r) => setTimeout(r, 7));
    assert.equal(relaunchProbes, 2, 'Events inside launchWatchCooldownMs must be throttled');

    // Once cooldown elapses, DevToolsActivePort event triggers a fresh discovery probe
    const remainingCooldownMs = Math.max(0, 85 - (Date.now() - lockEmittedAt));
    if (remainingCooldownMs > 0) {
      await new Promise((r) => setTimeout(r, remainingCooldownMs));
    }
    mockWatch.emit('rename', 'DevToolsActivePort', tmpDir);
    await waitUntil(() => relaunchProbes === 3, 300);
    assert.equal(relaunchProbes, 3, 'DevToolsActivePort event after cooldown must trigger cold-start probe');

    // After closeAll(), watcher must be released so subsequent lock/port events do nothing
    manager.closeAll();
    assert.equal(mockWatch.getActiveCount(), 0, 'closeAll() must close all idle launch watchers');
    assert.equal(mockWatch.getCloseCount(), 1);
    mockWatch.emit('rename', 'DevToolsActivePort', tmpDir);
    await new Promise((r) => setTimeout(r, 7));
    assert.equal(relaunchProbes, 3, 'Closed manager must not react to subsequent file events');
  } finally {
    if (manager) manager.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createCdpManager preserves OPEN WS on single /json/list timeout, closes vanished targets & removed channels', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cdp-timeout-ch-'));
  const stablePortFile = path.join(tmpDir, 'DevToolsActivePort-stable');
  const insidersPortFile = path.join(tmpDir, 'DevToolsActivePort-insiders');
  const stableServer = createMockCdpServer();
  const insidersServer = createMockCdpServer();
  const { port: stablePort } = await stableServer.start();
  const { port: insidersPort } = await insidersServer.start();
  fs.writeFileSync(stablePortFile, `${stablePort}\n/devtools/browser/s\n`, 'utf8');
  fs.writeFileSync(insidersPortFile, `${insidersPort}\n/devtools/browser/i\n`, 'utf8');

  const wsHarness = createMockWebSocketHarness();
  const mockWatch = createMockWatchDir();
  let manager = null;

  try {
    wsHarness.install();
    const s1 = { id: 'S1', type: 'page', title: 'AG', url: `https://127.0.0.1:${stablePort}/c/1`, webSocketDebuggerUrl: `ws://127.0.0.1:${stablePort}/devtools/page/S1` };
    const s2 = { id: 'S2', type: 'page', title: 'AG2', url: `https://127.0.0.1:${stablePort}/c/2`, webSocketDebuggerUrl: `ws://127.0.0.1:${stablePort}/devtools/page/S2` };
    const i1 = { id: 'I1', type: 'page', title: 'AG-I', url: `https://127.0.0.1:${insidersPort}/c/i`, webSocketDebuggerUrl: `ws://127.0.0.1:${insidersPort}/devtools/page/I1` };
    stableServer.setTargets([s1, s2]);
    insidersServer.setTargets([i1]);

    const stableEp = { channel: 'stable', portFile: stablePortFile, fallbackPort: null, channelInstalled: true, conversationsDir: tmpDir, lsLogFile: '' };
    const insidersEp = { channel: 'insiders', portFile: insidersPortFile, fallbackPort: null, channelInstalled: true, conversationsDir: tmpDir, lsLogFile: '' };
    let endpoints = [stableEp, insidersEp];
    let forceBundleChanged = false;
    const bundleCtrl = {
      rebuildBundleIfNeeded: () => forceBundleChanged,
      getState: () => ({
        cachedInjectScript: 'void 0;',
        cachedPatchVersion: '1.5.12-test',
        activeConfig: { enabled: true, allowedOrigins: ['https://127.0.0.1'], modules: { metrics: false, sshRemote: false, promptSuggestions: false }, endpoints }
      })
    };

    manager = createCdpManager({ bundleCtrl, metricsReader: { parseConversationMetrics: () => null }, hasSqlite: () => false, safeMode: true, watchDirImpl: mockWatch.watchDirImpl });
    await manager.sync();
    const wsS1 = wsHarness.socketsByUrl.get(s1.webSocketDebuggerUrl);
    const wsS2 = wsHarness.socketsByUrl.get(s2.webSocketDebuggerUrl);
    const wsI1 = wsHarness.socketsByUrl.get(i1.webSocketDebuggerUrl);

    // 1. Single /json/list >450ms timeout on stable must NOT kill OPEN sockets
    forceBundleChanged = true;
    const heldP = stableServer.holdNextList();
    const syncP = manager.sync();
    const release = await heldP;
    await new Promise((r) => setTimeout(r, 520));
    release();
    await syncP;
    assert.equal(wsS1.readyState, 1);
    assert.equal(wsS2.readyState, 1);

    // 2. Valid list without s2 + removing insiders channel closes s2 and i1 immediately while keeping s1
    stableServer.setTargets([s1]);
    endpoints = [stableEp];
    await manager.sync();
    assert.equal(wsS1.readyState, 1);
    assert.equal(wsS2.readyState, 3);
    assert.equal(wsI1.readyState, 3);
  } finally {
    if (manager) manager.closeAll();
    wsHarness.restore();
    stableServer.close();
    insidersServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('attachTarget cleans up unconfirmed Swarm/page sockets on timeout or open error and checkAndInject avoids unnecessary reinject on unchanged patchVersion', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cdp-lifecycle-v2-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  const cdpServer = createMockCdpServer();
  const { port } = await cdpServer.start();
  fs.writeFileSync(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

  const OrigWebSocket = globalThis.WebSocket;
  const mockWatch = createMockWatchDir();
  let manager = null;

  try {
    const attemptsByUrl = new Map();
    const createdSockets = [];
    let injectCount = 0;
    let metricDomEvalCount = 0;
    let addDocCount = 0;
    const liveNewDocScripts = new Set();
    const evalExpressions = [];

    class V2MockWS extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 3;
      constructor(url) {
        super();
        this.url = url;
        this.closed = false;
        this.liveVersion = '1.5.12-v0';
        this.readyState = V2MockWS.CONNECTING;
        const n = (attemptsByUrl.get(url) || 0) + 1;
        attemptsByUrl.set(url, n);
        this.attempt = n;
        createdSockets.push(this);
        // Attempt 1 hangs in CONNECTING (timeout cleanup); Attempt 2 on SW1 throws in open handler (catch cleanup)
        if (n >= 2) {
          queueMicrotask(() => {
            if (this.closed) return;
            this.readyState = V2MockWS.OPEN;
            if (n === 2 && url.endsWith('/SW1')) {
              let reads = 0;
              Object.defineProperty(this, 'readyState', {
                configurable: true,
                get() {
                  reads += 1;
                  if (reads === 3) throw new Error('simulated open-handler throw');
                  return this.closed ? V2MockWS.CLOSED : V2MockWS.OPEN;
                },
                set() {}
              });
            }
            this.dispatchEvent(new Event('open'));
          });
        }
      }
      send(raw) {
        const msg = JSON.parse(String(raw));
        if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
          addDocCount += 1;
          const sid = `doc-${addDocCount}`;
          setTimeout(() => {
            if (this.closed) return;
            liveNewDocScripts.add(sid);
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result: { identifier: sid } }) }));
          }, addDocCount === 2 ? 30 : 5);
          return;
        }
        if (msg.method === 'Page.removeScriptToEvaluateOnNewDocument') {
          liveNewDocScripts.delete(msg.params.identifier);
          queueMicrotask(() => !this.closed && this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result: {} }) })));
          return;
        }
        let result = {};
        if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression || '');
          evalExpressions.push(expr);
          if (expr.includes('__APP_CONFIG__')) {
            result = { result: { value: true } };
          } else if (expr.includes('__ag_patch_version ===')) {
            const matched = expr.includes(`__ag_patch_version === ${JSON.stringify(this.liveVersion)}`);
            result = { result: { value: matched } };
          } else if (expr.includes('__ag_get_watched_cascade_ids')) {
            metricDomEvalCount += 1;
            result = { result: { value: [] } };
          } else if (expr.includes('window.__ag_bundle_ver =')) {
            injectCount += 1;
            const m = expr.match(/window\.__ag_bundle_ver = "([^"]+)"/);
            if (m) this.liveVersion = m[1];
            result = { result: { value: true } };
          } else {
            result = { result: { value: 'light' } };
          }
        }
        queueMicrotask(() => !this.closed && this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result }) })));
      }
      close() {
        this.closed = true;
        this.readyState = V2MockWS.CLOSED;
        queueMicrotask(() => this.dispatchEvent(new Event('close')));
      }
    }

    globalThis.WebSocket = V2MockWS;
    const pageTarget = { id: 'P1', type: 'page', title: 'AG', url: `https://127.0.0.1:${port}/c/1`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/P1` };
    const swarmTarget = { id: 'SW1', type: 'iframe', parentId: 'P1', title: 'swarm', url: 'plugin://swarm--board/?t=1', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/SW1` };
    cdpServer.setTargets([pageTarget, swarmTarget]);

    let patchVer = '1.5.12-v0';
    let layout = 'compact';
    let unreadOnly = false;
    let bundleChanged = false;
    const bundleCtrl = {
      rebuildBundleIfNeeded: () => bundleChanged,
      updateUserConfig: (patch) => {
        if (patch.telemetryLayout) {
          layout = patch.telemetryLayout;
          patchVer = `1.5.12-${layout}`;
        }
        if (patch.activityView && typeof patch.activityView.unreadOnly === 'boolean') {
          unreadOnly = patch.activityView.unreadOnly;
        }
        return { ok: true };
      },
      getState: () => ({
        cachedInjectScript: `window.__ag_bundle_ver = ${JSON.stringify(patchVer)}; window.__ag_unread = ${JSON.stringify(unreadOnly)};`,
        cachedPatchVersion: patchVer,
        activeConfig: {
          enabled: true,
          telemetryLayout: layout,
          activityView: { showPriority: true, showPinned: false, showScheduled: false, unreadOnly },
          allowedOrigins: ['https://127.0.0.1', 'plugin://swarm--'],
          modules: { metrics: true, sshRemote: false, promptSuggestions: false },
          endpoints: [{ channel: 'stable', portFile, fallbackPort: null, channelInstalled: true, conversationsDir: tmpDir, lsLogFile: '' }]
        }
      })
    };

    manager = createCdpManager({ bundleCtrl, metricsReader: { parseConversationMetrics: () => null }, hasSqlite: () => true, safeMode: true, attachTimeoutMs: 50, watchDirImpl: mockWatch.watchDirImpl });

    // 1. Both hanging page & Swarm iframe sockets must close & clear zombie entries on attachTimeout (#1a)
    await manager.sync();
    assert.equal(createdSockets.length, 2);
    assert.equal(createdSockets[0].closed, true);
    assert.equal(createdSockets[1].closed, true, 'Unconfirmed Swarm iframe WS must also be closed on attach timeout');

    // 2. Second sync attaches P1 cleanly; SW1 throws inside open handler -> catch cleans up & closes socket (#1a)
    await manager.sync();
    assert.equal(createdSockets.length, 4);
    const livePageWs = createdSockets[2];
    assert.equal(livePageWs.readyState, V2MockWS.OPEN);
    assert.equal(createdSockets[3].closed, true, 'open-handler throw on unconfirmed Swarm iframe must close socket and clear entry');

    // 3. Third sync cleanly attaches SW1 without zombie deadlock
    bundleChanged = true;
    await manager.sync();
    bundleChanged = false;
    assert.equal(createdSockets.length, 5);
    const liveSwarmWs = createdSockets[4];
    assert.equal(liveSwarmWs.readyState, V2MockWS.OPEN);
    // Stale close from hung socket #1 must not evict live socket #3
    createdSockets[0].dispatchEvent(new Event('close'));
    assert.equal(livePageWs.readyState, V2MockWS.OPEN);

    // 3. bundleChanged with UNCHANGED cachedPatchVersion (e.g. activityView/contextLimit) must NOT re-inject UI (#1b)
    const injectsBeforeSameVer = injectCount;
    const metricsBeforeSameVer = metricDomEvalCount;
    bundleChanged = true;
    await manager.sync();
    assert.equal(injectCount, injectsBeforeSameVer, 'Unchanged patchVersion on bundleChanged must not trigger full inject');
    assert.equal(metricDomEvalCount - metricsBeforeSameVer, 1, 'Metrics should still refresh once on bundleChanged');

    // 4. bundleChanged with CHANGED cachedPatchVersion re-injects once and runs syncMetricsForSession(true) only ONCE (#1b)
    patchVer = '1.5.12-v1';
    const injectsBeforeNewVer = injectCount;
    const metricsBeforeNewVer = metricDomEvalCount;
    await manager.sync();
    assert.equal(injectCount - injectsBeforeNewVer, 2, 'Page + Swarm iframe should re-inject on patchVersion change');
    assert.equal(metricDomEvalCount - metricsBeforeNewVer, 1, 'No double syncMetricsForSession(true) after reinject');

    // 5. Concurrent __agUpdateSettings (full change #1 followed by activityView-only #2) keeps 1 doc script & runs full inject
    evalExpressions.length = 0;
    livePageWs.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: '__agUpdateSettings', payload: JSON.stringify({ reqId: 'r1', patch: { telemetryLayout: 'detailed' } }) } }) }));
    livePageWs.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: '__agUpdateSettings', payload: JSON.stringify({ reqId: 'r2', patch: { activityView: { unreadOnly: true } } }) } }) }));
    await waitUntil(() => evalExpressions.some((e) => e.includes('"r2"')), 500);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(liveNewDocScripts.size, 2, 'Page + Swarm iframe should each retain exactly 1 NewDocument script');
    assert.ok(evalExpressions.some((e) => e.includes('window.__ag_bundle_ver = "1.5.12-detailed"') && e.includes('window.__ag_unread = true')));
  } finally {
    if (manager) manager.closeAll();
    globalThis.WebSocket = OrigWebSocket;
    cdpServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('trimLogFileIfOversized and readRecentLsRetryInfo bound buffer slices to bytesRead', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-bytesread-'));
  try {
    const logPath = path.join(tmpDir, 'daemon.log');
    fs.writeFileSync(logPath, 'line1\n'.repeat(200), 'utf8');
    assert.equal(trimLogFileIfOversized(logPath, 512, 128), true);
    assert.ok(fs.readFileSync(logPath, 'utf8').startsWith('[Daemon] Log trimmed at '));
    const emptyLs = path.join(tmpDir, 'empty.log');
    fs.writeFileSync(emptyLs, '', 'utf8');
    assert.equal(readRecentLsRetryInfo(emptyLs, 0), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
