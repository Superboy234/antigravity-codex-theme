/**
 * tests/protobuf-telemetry.test.mjs — Unit tests for Protobuf wire decoding, retry log parsing & telemetry layout formatting
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

process.env.AG_DAEMON_LIBRARY = '1';

const {
  parseProto,
  parseGenMetadataRow,
  extractMaxStepIdx,
  extractProtoLeafStrings,
  extractStep17Message,
  isCancelText,
  readRecentLsRetryInfo
} = await import('../core/daemon.mjs');

const {
  fmtTok,
  computeSegPcts,
  buildInlineTelemetryHtml,
  formatTurnModelName,
  buildTurnSummaries
} = await import('../core/daemon/telemetry-renderer.mjs');

function encodeVarint(num) {
  const bytes = [];
  let n = BigInt(num);
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function fieldVarint(fn, val) {
  return Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
}

function fieldBytes(fn, bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(buf.length), buf]);
}

test('parseGenMetadataRow decodes token usage, TTFT, streaming duration, model name, and step indices', () => {
  const usage = Buffer.concat([
    fieldVarint(2, 2400),
    fieldVarint(3, 600),
    fieldVarint(4, 150),
    fieldVarint(5, 18000),
    fieldVarint(9, 250),
    fieldVarint(10, 350)
  ]);
  const ctxMeta = fieldVarint(4, 512000);
  const chatStart = fieldBytes(10, ctxMeta);
  const ttft = Buffer.concat([fieldVarint(1, 1), fieldVarint(2, 250000000)]);
  const stream = Buffer.concat([fieldVarint(1, 2), fieldVarint(2, 500000000)]);
  const meta17 = Buffer.concat([fieldVarint(5, 1), fieldBytes(3, 'Model unavailable')]);
  const chat = Buffer.concat([
    fieldBytes(4, usage),
    fieldBytes(9, chatStart),
    fieldBytes(11, ttft),
    fieldBytes(12, stream),
    fieldBytes(21, 'Gemini 4 Hydrogen (XHigh)'),
    fieldBytes(17, meta17)
  ]);
  const packedSteps = Buffer.concat([encodeVarint(14), encodeVarint(16), encodeVarint(15)]);
  const top = Buffer.concat([fieldBytes(1, chat), fieldBytes(2, packedSteps)]);

  const parsed = parseGenMetadataRow({ idx: 7, data: top });
  assert.equal(parsed.idx, 7);
  assert.equal(parsed.inTok, 2400);
  assert.equal(parsed.outTok, 600);
  assert.equal(parsed.cacheWrite, 150);
  assert.equal(parsed.cacheRead, 18000);
  assert.equal(parsed.ctx, 20550);
  assert.equal(parsed.maxCtx, 512000);
  assert.equal(parsed.maxStepIdx, 16);
  assert.equal(parsed.modelName, 'Gemini 4 Hydrogen (Extra High)');
  assert.equal(parsed.thinkTok, 250);
  assert.equal(parsed.respTok, 350);
  assert.equal(parsed.ttft, 1.25);
  assert.equal(parsed.stream, 2.5);
  assert.equal(parsed.totDur, 3.75);
  assert.equal(parsed.errCode, 1);
  assert.equal(parsed.errMsg, 'Model unavailable');
});

test('extractMaxStepIdx handles both single varint and packed varint buffer', () => {
  assert.equal(extractMaxStepIdx(42), 42);
  assert.equal(extractMaxStepIdx(Buffer.concat([encodeVarint(3), encodeVarint(99), encodeVarint(18)])), 99);
  assert.equal(extractMaxStepIdx(Buffer.alloc(0)), -1);
});

test('extractStep17Message extracts clean error leaf string and strips trailing UUID artifacts', () => {
  const uuid = 'a1a51091-fd1b-437d-a034-e4dbc428c4ca-17';
  const innerErr = Buffer.concat([
    fieldBytes(1, 'API error: TLS handshake timeout'),
    fieldBytes(2, uuid)
  ]);
  const payload = fieldBytes(1, innerErr);
  const leaves = extractProtoLeafStrings(payload);
  assert.ok(leaves.includes('API error: TLS handshake timeout'));
  assert.ok(!leaves.some((s) => s.includes(uuid)));

  const msg = extractStep17Message({ step_payload: payload });
  assert.equal(msg, 'API error: TLS handshake timeout');
});

test('isCancelText distinguishes user cancellations from real service errors', () => {
  assert.equal(isCancelText('context canceled'), true);
  assert.equal(isCancelText('rpc error: code = Canceled desc = context canceled'), true);
  assert.equal(isCancelText('Cancelled by user'), true);
  assert.equal(isCancelText('API request failed (503 Service Unavailable)'), false);
});

test('readRecentLsRetryInfo parses unanchored google.Init prefix lines and ignores telemetry noise', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-codex-log-'));
  const logFile = path.join(tmpDir, 'language_server.log');
  try {
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const mi = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const lines = [
      `ERROR: logging before google.Init: I${mm}${dd} ${hh}:${mi}:${ss}.123456 999 executor.go:42] Run: attempt 6 failed (Model unavailable), retrying in 13s`,
      `I${mm}${dd} ${hh}:${mi}:${ss}.999999 999 llm_monitor.go:10] play.googleapis.com/log CallWithRetry: attempt 1 failed (noise), retrying in 1s`
    ];
    fs.writeFileSync(logFile, lines.join('\n') + '\n', 'utf8');

    const info = readRecentLsRetryInfo(logFile, now.getTime() - 10000, now);
    assert.ok(info);
    assert.equal(info.attempt, 6);
    assert.equal(info.reason, 'Model unavailable');
    assert.equal(info.delay, '13s');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildInlineTelemetryHtml renders Codex compact layout by default and detailed layout on demand', () => {
  const dot = '<span class="ag-ctx-pending-dot ag-dot-idle"></span>';
  const compactHtml = buildInlineTelemetryHtml({
    telemetryLayout: 'compact',
    telemetryCacheMode: 'session',
    statusDotHtml: dot,
    displayTps: 220,
    ttft: 1.4,
    lastCtx: 230949,
    limitKStr: '512k',
    ctxClass: 'ag-ctx-warn',
    ctxPct: 45,
    compactedPending: false,
    outTok: 1540,
    lastCacheRate: '98.9',
    sessionCacheRate: '90.7'
  });
  assert.ok(compactHtml.includes('220 tok/s'));
  assert.ok(compactHtml.includes('Ctx <span class="ag-ctx-warn">45%</span>'));
  assert.ok(compactHtml.includes('Cache 90.7%'));
  assert.ok(!compactHtml.includes('TTFT'));

  const detailedHtml = buildInlineTelemetryHtml({
    telemetryLayout: 'detailed',
    telemetryCacheMode: 'step',
    statusDotHtml: dot,
    displayTps: 220,
    ttft: 1.4,
    lastCtx: 230949,
    limitKStr: '512k',
    ctxClass: 'ag-ctx-warn',
    ctxPct: 45,
    compactedPending: true,
    outTok: 1540,
    lastCacheRate: '98.9',
    sessionCacheRate: '90.7'
  });
  assert.ok(detailedHtml.includes('TTFT 1.4s'));
  assert.ok(detailedHtml.includes('Ctx 已压缩'));
  assert.ok(detailedHtml.includes('Out 1.5k'));
});

test('computeSegPcts & buildTurnSummaries compute balanced bar percentages and turn rollups', () => {
  const pcts = computeSegPcts([10, 990], 100, 2);
  assert.ok(pcts[0] >= 2);
  assert.ok(Math.abs(pcts[0] + pcts[1] - 100) < 0.3);

  const turns = buildTurnSummaries(
    [
      {
        idx: 0,
        inTok: 1000,
        outTok: 200,
        cacheWrite: 0,
        cacheRead: 9000,
        ctx: 10000,
        maxCtx: 512000,
        maxStepIdx: 3,
        modelName: 'Gemini 4 Hydrogen (XHigh)',
        thinkTok: 50,
        respTok: 150,
        ttft: 0.8,
        stream: 1.0,
        totDur: 1.8
      }
    ],
    [1],
    0,
    256000
  );
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turnIndex, 1);
  assert.equal(turns[0].tps, 200);
  assert.equal(turns[0].cacheRate, '90.0%');
  assert.equal(fmtTok(1500), '1.5k');
  assert.equal(fmtTok(1500000), '1.50M');
});

test('buildTurnSummaries filters buffered sub-steps (<0.5s or >1000 tok/s) while preserving long-TTFT and fast models', () => {
  // 1. Exclusively buffered tool-call steps (5 x 0.2s) -> falls back cleanly to E2E (29 tok/s, never 1500)
  const bufferedOnly = Array.from({ length: 5 }, (_, i) => ({
    idx: i, inTok: 1000, outTok: 300, cacheWrite: 0, cacheRead: 0, ctx: 1000, maxCtx: 512000,
    maxStepIdx: 2 + i, modelName: 'Gemini 4 Neon (High)', thinkTok: 120, respTok: 180,
    ttft: 10.0, stream: 0.2, totDur: 10.2
  }));
  const bufferedTurns = buildTurnSummaries(bufferedOnly, [1], 0, 256000);
  assert.equal(bufferedTurns[0].tps, 29);
  assert.equal(bufferedTurns[0].e2eTps, 29.4);

  // 2. Long-TTFT Extra High turn mixed with tiny buffered calls -> keeps real streaming TPS (134 tok/s)
  const longTtftMixed = [
    { idx: 0, inTok: 1000, outTok: 2771, cacheWrite: 0, cacheRead: 300000, ctx: 301000, maxCtx: 512000, maxStepIdx: 2, modelName: 'Gemini 4 Neon (Extra High)', thinkTok: 631, respTok: 2140, ttft: 107.85, stream: 18.21, totDur: 126.06 },
    { idx: 1, inTok: 1000, outTok: 128, cacheWrite: 0, cacheRead: 300000, ctx: 301000, maxCtx: 512000, maxStepIdx: 3, modelName: 'Gemini 4 Neon (Extra High)', thinkTok: 63, respTok: 65, ttft: 33.03, stream: 0.2, totDur: 33.23 },
    { idx: 2, inTok: 1000, outTok: 1500, cacheWrite: 0, cacheRead: 300000, ctx: 301000, maxCtx: 512000, maxStepIdx: 4, modelName: 'Gemini 4 Neon (Extra High)', thinkTok: 700, respTok: 800, ttft: 20.0, stream: 0.8, totDur: 20.8 },
    { idx: 3, inTok: 1000, outTok: 3369, cacheWrite: 0, cacheRead: 300000, ctx: 301000, maxCtx: 512000, maxStepIdx: 5, modelName: 'Gemini 4 Neon (Extra High)', thinkTok: 1707, respTok: 1662, ttft: 101.62, stream: 27.5, totDur: 129.12 }
  ];
  const extraHighTurns = buildTurnSummaries(longTtftMixed, [1], 0, 256000);
  assert.equal(extraHighTurns[0].tps, 134);

  // 3. Fast model (Gemini 4 Hydrogen / Flash) streaming at 650 tok/s -> preserved cleanly under 1000 cap
  const fastModel = [
    { idx: 0, inTok: 1000, outTok: 1300, cacheWrite: 0, cacheRead: 10000, ctx: 11000, maxCtx: 512000, maxStepIdx: 2, modelName: 'Gemini 4 Hydrogen (High)', thinkTok: 500, respTok: 800, ttft: 5.0, stream: 2.0, totDur: 7.0 }
  ];
  const fastTurns = buildTurnSummaries(fastModel, [1], 0, 256000);
  assert.equal(fastTurns[0].tps, 650);
  assert.equal(fastTurns[0].byModel, undefined, 'single-model turn omits byModel');
});

test('formatTurnModelName and buildTurnSummaries produce per-model byModel breakdown for multi-model and Orchestrator turns', () => {
  assert.equal(
    formatTurnModelName([{ modelName: 'Orchestrator (Carbon)' }, { modelName: 'Gemini 4 Hydrogen (Orchestrator)' }]),
    'Orchestrator (Carbon) → Gemini 4 Hydrogen'
  );
  assert.equal(
    formatTurnModelName([
      { modelName: 'Orchestrator (Carbon)' },
      { modelName: 'Gemini 4 Hydrogen (Orchestrator)' },
      { modelName: 'Claude Sonnet 5.5 (Medium)' }
    ]),
    'Orchestrator (Carbon) → Claude Sonnet 5.5 (Medium) (+1)'
  );
  assert.equal(
    formatTurnModelName([
      { modelName: 'Model A' },
      { modelName: 'Model B' },
      { modelName: 'Model C' },
      { modelName: 'Model D' }
    ]),
    'Model A → Model D (+2)'
  );

  // Two-model Orchestrator turn (with buffered sub-step fallback on worker + interleaved steps preserving first-seen order)
  const orchTurns = buildTurnSummaries(
    [
      { idx: 0, inTok: 10000, outTok: 1200, cacheWrite: 500, cacheRead: 90000, ctx: 100500, maxCtx: 512000, maxStepIdx: 2, modelName: 'Orchestrator (Carbon)', thinkTok: 400, respTok: 800, ttft: 2.0, stream: 12.0, totDur: 14.0 },
      { idx: 1, inTok: 2000, outTok: 300, cacheWrite: 0, cacheRead: 18000, ctx: 20000, maxCtx: 512000, maxStepIdx: 3, modelName: 'Gemini 4 Hydrogen (Orchestrator)', thinkTok: 100, respTok: 200, ttft: 4.8, stream: 0.2, totDur: 5.0 },
      { idx: 2, inTok: 5000, outTok: 800, cacheWrite: 0, cacheRead: 95000, ctx: 100000, maxCtx: 512000, maxStepIdx: 4, modelName: 'Orchestrator (Carbon)', thinkTok: 300, respTok: 500, ttft: 1.0, stream: 8.0, totDur: 9.0 }
    ],
    [1],
    0,
    256000
  );
  assert.equal(orchTurns.length, 1);
  const t = orchTurns[0];
  assert.equal(t.model, 'Orchestrator (Carbon) → Gemini 4 Hydrogen');
  assert.equal(Array.isArray(t.byModel), true);
  assert.equal(t.byModel.length, 2);

  // Insertion order preserved: Carbon first, Hydrogen second
  const [m0, m1] = t.byModel;
  assert.equal(m0.model, 'Orchestrator (Carbon)');
  assert.equal(m0.steps, 2);
  assert.equal(m0.inTok, 15000);
  assert.equal(m0.cacheWrite, 500);
  assert.equal(m0.cacheRead, 185000);
  assert.equal(m0.promptTok, 200500);
  assert.equal(m0.promptStr, fmtTok(200500));
  assert.equal(m0.outTok, 2000);
  assert.equal(m0.outStr, fmtTok(2000));
  assert.equal(m0.thinkTok, 700);
  assert.equal(m0.respTok, 1300);
  assert.equal(m0.cacheRate, '92.3%');
  assert.equal(m0.tps, 100);
  assert.equal(m0.totDur, 23);

  assert.equal(m1.model, 'Gemini 4 Hydrogen (Orchestrator)');
  assert.equal(m1.steps, 1);
  assert.equal(m1.promptTok, 20000);
  assert.equal(m1.cacheRate, '90.0%');
  assert.equal(m1.tps, 60, 'buffered 0.2s sub-step falls back to E2E (300 / 5.0 = 60 tok/s)');
  assert.equal(m1.e2eTps, 60);

  // Sum invariant: byModel sums match turn rollup totals exactly
  assert.equal(t.byModel.reduce((s, m) => s + m.steps, 0), t.steps);
  assert.equal(t.byModel.reduce((s, m) => s + m.promptTok, 0), t.promptTok);
  assert.equal(t.byModel.reduce((s, m) => s + m.outTok, 0), t.outTok);

  // Mixed named + empty modelName falls back to Unknown without dropping tokens
  const mixedUnknown = buildTurnSummaries(
    [
      { idx: 0, inTok: 100, outTok: 50, cacheWrite: 0, cacheRead: 0, ctx: 100, maxCtx: 512000, maxStepIdx: 2, modelName: 'Gemini 4 Neon (High)', thinkTok: 0, respTok: 50, ttft: 0.5, stream: 1.0, totDur: 1.5 },
      { idx: 1, inTok: 200, outTok: 80, cacheWrite: 0, cacheRead: 0, ctx: 200, maxCtx: 512000, maxStepIdx: 3, modelName: '', thinkTok: 0, respTok: 80, ttft: 0.5, stream: 1.0, totDur: 1.5 }
    ],
    [1],
    0,
    256000
  );
  assert.deepEqual(mixedUnknown[0].byModel.map(m => m.model), ['Gemini 4 Neon (High)', 'Unknown']);
  assert.equal(mixedUnknown[0].byModel.reduce((s, m) => s + m.outTok, 0), 130);
});

test('50-telemetry-ui formatTurnBadgeData renders escaped per-model breakdown only for multi-model turns', () => {
  const src = fs.readFileSync(new URL('../core/runtime/50-telemetry-ui.js', import.meta.url), 'utf8');
  const start = src.indexOf('function formatTurnBadgeData(t)');
  const end = src.indexOf('let activeTurnBadgeEl = null;', start);
  assert.ok(start > 0 && end > start, 'formatTurnBadgeData block must exist');
  const fnSrc = src.slice(start, end);
  const ctx = {
    escapeStatusHtml: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
  };
  vm.createContext(ctx);
  const formatTurnBadgeData = vm.runInContext(`(${fnSrc})`, ctx);

  const single = formatTurnBadgeData({
    model: 'Gemini 4 Carbon (Medium)',
    steps: 2,
    lastCtx: 76563,
    limitStr: '512k',
    ctxPct: 15,
    promptTok: 144202,
    promptStr: '144k',
    inTok: 12131,
    cacheWrite: 0,
    cacheRead: 132071,
    outTok: 5183,
    outStr: '5.2k',
    thinkTok: 2826,
    respTok: 2357,
    cacheRate: '91.6%',
    tps: 74,
    e2eTps: 58,
    streamDur: 69.8,
    totDur: 89.4
  });
  assert.doesNotMatch(single.tooltipHtml, /ag-tmt-models|分模型明细/);

  const multi = formatTurnBadgeData({
    model: 'Orchestrator (Carbon) → Gemini 4 Hydrogen',
    steps: 21,
    lastCtx: 250000,
    limitStr: '512k',
    ctxPct: 49,
    promptTok: 4380040,
    promptStr: '4.38M',
    inTok: 2926585,
    cacheWrite: 0,
    cacheRead: 1453455,
    outTok: 27810,
    outStr: '27.8k',
    thinkTok: 17505,
    respTok: 10305,
    cacheRate: '33.2%',
    tps: 92,
    e2eTps: 9.3,
    streamDur: 302.1,
    totDur: 2988.3,
    byModel: [
      { model: 'Orchestrator (Carbon)', steps: 14, promptTok: 2779289, promptStr: '2.78M', outTok: 22441, outStr: '22.4k', cacheRate: '36.5%', tps: 76, totDur: 2018.8 },
      { model: 'Gemini 4 Hydrogen <script>x</script>', steps: 7, promptTok: 1600751, promptStr: '1.60M', outTok: 5369, outStr: '5.4k', cacheRate: '27.5%', tps: 140, totDur: 969.5 }
    ]
  });
  assert.match(multi.tooltipHtml, /class="ag-tmt-models"/);
  assert.match(multi.tooltipHtml, /分模型明细/);
  assert.match(multi.tooltipHtml, /Orchestrator \(Carbon\)/);
  assert.match(multi.tooltipHtml, /14 步/);
  assert.match(multi.tooltipHtml, /In 2\.78M/);
  assert.match(multi.tooltipHtml, /缓存 36\.5%/);
  assert.match(multi.tooltipHtml, /Out 22\.4k/);
  assert.match(multi.tooltipHtml, /76 tok\/s/);
  assert.match(multi.tooltipHtml, /2018\.8s/);
  assert.match(multi.tooltipHtml, /7 步/);
  assert.match(multi.tooltipHtml, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(multi.tooltipHtml, /<script>/);
});
