/**
 * tests/sqlite-metrics.test.mjs — Real node:sqlite (WAL) behavioral unit tests for createMetricsReader
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMetricsReader, getDbSignature } from '../core/daemon/sqlite-metrics.mjs';
import {
  pbVarintField,
  pbBytesField,
  pbStringField,
  pbMessageField,
  pbPackedVarints
} from './helpers/protobuf-builder.mjs';

function makeCascadeId(n) {
  return `bbbbbbbb-1234-4321-abcd-${String(n).padStart(12, '0')}`;
}

const dirOpenDbs = new Map();

function createTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sqlite-metrics-'));
  dirOpenDbs.set(dir, new Set());
  t.after(() => {
    const dbs = dirOpenDbs.get(dir);
    dirOpenDbs.delete(dir);
    if (dbs) for (const db of dbs) try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function buildGenMetadataPayload({
  inTok = 0,
  outTok = 0,
  cacheWrite = 0,
  cacheRead = 0,
  thinkTok = 0,
  respTok = 0,
  maxCtx = 512000,
  ttftSec = 1,
  ttftNano = 0,
  streamSec = 2,
  streamNano = 0,
  modelName = 'Gemini 4 Neon (High)',
  stepIdxs = [],
  errCode = 0,
  errMsg = ''
} = {}) {
  const usage = Buffer.concat([
    pbVarintField(2, inTok),
    pbVarintField(3, outTok),
    pbVarintField(4, cacheWrite),
    pbVarintField(5, cacheRead),
    pbVarintField(9, thinkTok),
    pbVarintField(10, respTok)
  ]);
  const chatStart = pbMessageField(10, pbVarintField(4, maxCtx));
  const ttft = Buffer.concat([pbVarintField(1, ttftSec), pbVarintField(2, ttftNano)]);
  const stream = Buffer.concat([pbVarintField(1, streamSec), pbVarintField(2, streamNano)]);

  const chatParts = [
    pbBytesField(4, usage),
    pbBytesField(9, chatStart),
    pbBytesField(11, ttft),
    pbBytesField(12, stream)
  ];
  if (modelName) {
    chatParts.push(pbStringField(21, modelName));
  }
  if (errCode || errMsg) {
    const errParts = [];
    if (errMsg) errParts.push(pbStringField(3, errMsg));
    if (errCode) errParts.push(pbVarintField(5, errCode));
    chatParts.push(pbBytesField(17, Buffer.concat(errParts)));
  }

  const topParts = [pbMessageField(1, chatParts)];
  if (stepIdxs.length > 0) {
    topParts.push(pbPackedVarints(2, stepIdxs));
  }
  return Buffer.concat(topParts);
}

function buildStepTimestampMeta(sec, nanos = 0) {
  return pbMessageField(1, pbVarintField(1, sec), pbVarintField(2, nanos));
}

function openWalConversationDb(dir, cascadeId) {
  const dbPath = path.join(dir, `${cascadeId}.db`);
  const db = new DatabaseSync(dbPath);
  dirOpenDbs.get(dir)?.add(db);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE IF NOT EXISTS gen_metadata (
      idx INTEGER PRIMARY KEY,
      size INTEGER,
      data BLOB
    );
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      status INTEGER,
      error_details BLOB,
      step_payload BLOB,
      metadata BLOB
    );
  `);
  return { db, dbPath };
}

function insertGenRow(db, idx, payload) {
  db.prepare('INSERT INTO gen_metadata (idx, size, data) VALUES (?, ?, ?)').run(idx, payload.length, payload);
}

function insertStepRow(db, idx, stepType, status = 3, { metadata = null, stepPayload = null, errorDetails = null } = {}) {
  db.prepare(
    'INSERT INTO steps (idx, step_type, status, error_details, step_payload, metadata) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(idx, stepType, status, errorDetails, stepPayload, metadata);
}

test('parseConversationMetrics extracts multi-turn token, step, context, and model metrics from WAL-mode DB on disk', (t) => {
  const dir = createTempDir(t);
  const cascadeId = makeCascadeId(1);
  const { db, dbPath } = openWalConversationDb(dir, cascadeId);

  insertStepRow(db, 1, 14, 3, { metadata: buildStepTimestampMeta(1700000100), stepPayload: Buffer.from('turn1') });
  insertStepRow(db, 2, 15, 3, { metadata: buildStepTimestampMeta(1700000101) });
  insertGenRow(
    db,
    0,
    buildGenMetadataPayload({
      inTok: 2000,
      cacheWrite: 500,
      cacheRead: 7500,
      outTok: 400,
      thinkTok: 150,
      respTok: 250,
      maxCtx: 512000,
      ttftSec: 1,
      streamSec: 2,
      modelName: 'Gemini 4 Neon (XHigh)',
      stepIdxs: [2]
    })
  );

  insertStepRow(db, 4, 14, 3, { metadata: buildStepTimestampMeta(1700000200), stepPayload: Buffer.from('turn2') });
  insertStepRow(db, 5, 15, 3, { metadata: buildStepTimestampMeta(1700000201) });
  insertStepRow(db, 6, 15, 3, { metadata: buildStepTimestampMeta(1700000205) });
  insertGenRow(
    db,
    1,
    buildGenMetadataPayload({
      inTok: 3000,
      cacheWrite: 0,
      cacheRead: 17000,
      outTok: 600,
      thinkTok: 200,
      respTok: 400,
      maxCtx: 512000,
      ttftSec: 2,
      streamSec: 3,
      modelName: 'Orchestrator (Carbon)',
      stepIdxs: [5]
    })
  );
  insertGenRow(
    db,
    2,
    buildGenMetadataPayload({
      inTok: 1000,
      cacheWrite: 0,
      cacheRead: 9000,
      outTok: 200,
      thinkTok: 50,
      respTok: 150,
      maxCtx: 512000,
      ttftSec: 1,
      streamSec: 1,
      modelName: 'Gemini 4 Hydrogen (Orchestrator)',
      stepIdxs: [6]
    })
  );

  const walStat = fs.statSync(`${dbPath}-wal`);
  assert.ok(walStat.size > 0, 'uncheckpointed writes should reside in .db-wal');

  const reader = createMetricsReader({
    getDatabaseSync: () => DatabaseSync,
    getConfig: () => ({ telemetryLayout: 'compact', telemetryCacheMode: 'session' })
  });
  const res = reader.parseConversationMetrics(cascadeId, dir);

  assert.equal(res.hasData, true);
  assert.equal(res.cid, cascadeId);
  assert.equal(res.status.totalSteps, 5);
  assert.equal(res.status.totalGenerations, 3);
  assert.equal(res.status.lastModelLabel, 'Gemini 4 Hydrogen (Orchestrator)');

  assert.equal(res.turns.length, 2);
  assert.equal(res.turns[0].model, 'Gemini 4 Neon (Extra High)');
  assert.equal(res.turns[0].steps, 1);
  assert.equal(res.turns[0].outTok, 400);
  assert.equal(res.turns[0].lastCtx, 10000);
  assert.equal(res.turns[0].cacheRate, '75.0%');

  assert.equal(res.turns[1].model, 'Orchestrator (Carbon) → Gemini 4 Hydrogen');
  assert.equal(res.turns[1].steps, 2);
  assert.equal(res.turns[1].outTok, 800);
  assert.equal(res.turns[1].lastCtx, 10000);
  assert.equal(res.turns[1].byModel.length, 2);
  assert.deepEqual(
    res.turns[1].byModel.map((m) => m.model),
    ['Orchestrator (Carbon)', 'Gemini 4 Hydrogen (Orchestrator)']
  );

  assert.equal(res.stats.genIdx, 3);
  assert.equal(res.stats.ctx, 10000);
  assert.equal(res.stats.contextLimit, 512000);
  assert.equal(res.stats.limitStr, '512k');
  assert.equal(res.stats.sessionCacheRate, '83.8%');
  assert.equal(res.stats.stepCacheRate, '90.0%');
});

test('signature cache hit skips redundant re-query and incremental WAL writes update gen_metadata without checkpointing', (t) => {
  const dir = createTempDir(t);
  const cascadeId = makeCascadeId(2);
  const { db, dbPath } = openWalConversationDb(dir, cascadeId);

  insertStepRow(db, 1, 14, 3, { metadata: buildStepTimestampMeta(1700001000), stepPayload: Buffer.from('q1') });
  insertStepRow(db, 2, 15, 3, { metadata: buildStepTimestampMeta(1700001001) });
  insertGenRow(
    db,
    0,
    buildGenMetadataPayload({
      inTok: 1000,
      cacheRead: 1000,
      outTok: 200,
      ttftSec: 1,
      streamSec: 1,
      modelName: 'Gemini 4 Carbon (Medium)',
      stepIdxs: [2]
    })
  );

  let openCount = 0;
  let preparedSqls = [];
  class SpyDatabaseSync extends DatabaseSync {
    constructor(filePath, options) {
      openCount += 1;
      super(filePath, options);
    }
    prepare(sql) {
      preparedSqls.push(sql);
      return super.prepare(sql);
    }
  }

  const reader = createMetricsReader({
    getDatabaseSync: () => SpyDatabaseSync,
    getConfig: () => ({ telemetryLayout: 'compact', telemetryCacheMode: 'session' })
  });

  const first = reader.parseConversationMetrics(cascadeId, dir);
  assert.equal(openCount, 1);
  assert.ok(preparedSqls.includes('SELECT idx, data FROM gen_metadata ORDER BY idx ASC'));
  assert.equal(first.status.totalGenerations, 1);

  // Second read with unchanged .db and .db-wal must hit signature cache with zero DB opens
  preparedSqls = [];
  const second = reader.parseConversationMetrics(cascadeId, dir);
  assert.equal(second, first);
  assert.equal(openCount, 1);
  assert.equal(preparedSqls.length, 0);

  const walSizeBefore = fs.statSync(`${dbPath}-wal`).size;
  const sigBefore = getDbSignature(cascadeId, dir);

  // Append a new turn into WAL without checkpointing
  insertStepRow(db, 3, 14, 3, { metadata: buildStepTimestampMeta(1700002000), stepPayload: Buffer.from('q2') });
  insertStepRow(db, 4, 15, 3, { metadata: buildStepTimestampMeta(1700002001) });
  insertGenRow(
    db,
    1,
    buildGenMetadataPayload({
      inTok: 500,
      cacheRead: 4500,
      outTok: 500,
      ttftSec: 1,
      streamSec: 2,
      modelName: 'Gemini 4 Neon (High)',
      stepIdxs: [4]
    })
  );

  const walSizeAfter = fs.statSync(`${dbPath}-wal`).size;
  const sigAfter = getDbSignature(cascadeId, dir);
  assert.ok(walSizeAfter > walSizeBefore, '.db-wal size must grow on uncheckpointed write');
  assert.notEqual(sigAfter, sigBefore);

  preparedSqls = [];
  const third = reader.parseConversationMetrics(cascadeId, dir);
  assert.equal(openCount, 2);
  assert.ok(
    preparedSqls.includes('SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx ASC'),
    'must use incremental gen_metadata delta query'
  );
  assert.ok(
    !preparedSqls.includes('SELECT idx, data FROM gen_metadata ORDER BY idx ASC'),
    'must not perform full gen_metadata scan during monotonic WAL append'
  );
  assert.equal(third.turns.length, 2);
  assert.equal(third.status.totalGenerations, 2);
  assert.equal(third.stats.ctx, 5000);
  assert.equal(third.stats.outTok, 500);
  assert.equal(third.stats.lastModel, 'Gemini 4 Neon (High)');
});

test('WAL checkpoint (TRUNCATE) and step-shrink compaction rebuild clean state without stale cached rows', (t) => {
  const dir = createTempDir(t);
  const cascadeId = makeCascadeId(3);
  const { db, dbPath } = openWalConversationDb(dir, cascadeId);

  insertStepRow(db, 1, 14, 3, { metadata: buildStepTimestampMeta(1700003000), stepPayload: Buffer.from('s1') });
  insertStepRow(db, 2, 15, 3, { metadata: buildStepTimestampMeta(1700003001) });
  insertGenRow(
    db,
    0,
    buildGenMetadataPayload({
      inTok: 1000,
      cacheRead: 1000,
      outTok: 120,
      ttftSec: 1,
      streamSec: 1,
      modelName: 'Gemini 4 Carbon (Low)',
      stepIdxs: [2]
    })
  );
  insertStepRow(db, 3, 14, 3, { metadata: buildStepTimestampMeta(1700003100), stepPayload: Buffer.from('s2') });
  insertStepRow(db, 4, 15, 3, { metadata: buildStepTimestampMeta(1700003101) });
  insertGenRow(
    db,
    1,
    buildGenMetadataPayload({
      inTok: 2000,
      cacheRead: 8000,
      outTok: 300,
      ttftSec: 1,
      streamSec: 2,
      modelName: 'Gemini 4 Neon (High)',
      stepIdxs: [4]
    })
  );

  let preparedSqls = [];
  class SpyDatabaseSync extends DatabaseSync {
    prepare(sql) {
      preparedSqls.push(sql);
      return super.prepare(sql);
    }
  }

  const reader = createMetricsReader({
    getDatabaseSync: () => SpyDatabaseSync,
    getConfig: () => ({ telemetryLayout: 'compact', telemetryCacheMode: 'session' })
  });

  const initial = reader.parseConversationMetrics(cascadeId, dir);
  assert.equal(initial.turns.length, 2);
  assert.equal(initial.status.totalGenerations, 2);

  // Write another generation and run PRAGMA wal_checkpoint(TRUNCATE)
  insertStepRow(db, 5, 15, 3, { metadata: buildStepTimestampMeta(1700003105) });
  insertGenRow(
    db,
    2,
    buildGenMetadataPayload({
      inTok: 3000,
      cacheRead: 7000,
      outTok: 450,
      ttftSec: 1,
      streamSec: 2,
      modelName: 'Gemini 4 Neon (High)',
      stepIdxs: [5]
    })
  );
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  const walAfterTruncate = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
  assert.equal(walAfterTruncate ? walAfterTruncate.size : 0, 0, '.db-wal should be truncated to 0 bytes');

  const afterCheckpoint = reader.parseConversationMetrics(cascadeId, dir);
  assert.equal(afterCheckpoint.status.totalGenerations, 3);
  assert.equal(afterCheckpoint.turns[1].outTok, 750);

  // Simulate DB compaction / step-shrink rollback by deleting turn 2 and checkpointing
  db.exec('DELETE FROM gen_metadata WHERE idx >= 1; DELETE FROM steps WHERE idx >= 3; PRAGMA wal_checkpoint(TRUNCATE);');

  preparedSqls = [];
  const afterShrink = reader.parseConversationMetrics(cascadeId, dir);
  assert.ok(
    preparedSqls.includes('SELECT idx, data FROM gen_metadata ORDER BY idx ASC'),
    'step/row shrink must invalidate incremental state and run full scan'
  );
  assert.equal(afterShrink.turns.length, 1);
  assert.equal(afterShrink.status.totalGenerations, 1);
  assert.equal(afterShrink.status.totalSteps, 2);
  assert.equal(afterShrink.stats.ctx, 2000);
  assert.equal(afterShrink.stats.outTok, 120);
  assert.equal(afterShrink.stats.lastModel, 'Gemini 4 Carbon (Low)');
  assert.equal(afterShrink.stats.sessionCacheRate, '50.0%');
});

test('handles missing DB, invalid cascadeId, corrupt SQLite file, and corrupt protobuf payloads gracefully', (t) => {
  const dir = createTempDir(t);
  const reader = createMetricsReader({
    getDatabaseSync: () => DatabaseSync,
    getConfig: () => ({ telemetryLayout: 'compact', telemetryCacheMode: 'session' })
  });

  // 1. Invalid cascadeId
  assert.equal(reader.parseConversationMetrics('invalid-id', dir), null);

  // 2. Missing DB on disk
  const missingId = makeCascadeId(10);
  assert.equal(getDbSignature(missingId, dir), null);
  assert.deepEqual(reader.parseConversationMetrics(missingId, dir), {
    cid: missingId,
    cascadeId: missingId,
    hasData: false
  });

  // 3. Corrupt SQLite file
  const corruptSqliteId = makeCascadeId(11);
  fs.writeFileSync(path.join(dir, `${corruptSqliteId}.db`), 'not-a-valid-sqlite-database');
  const corruptSqliteRes = reader.parseConversationMetrics(corruptSqliteId, dir);
  assert.equal(corruptSqliteRes.transientError, true);
  assert.equal(corruptSqliteRes.cachedPayload, null);

  // 4. Real WAL DB containing only corrupt protobuf bytes
  const corruptProtoId = makeCascadeId(12);
  const { db: dbOnlyCorrupt } = openWalConversationDb(dir, corruptProtoId);
  insertStepRow(dbOnlyCorrupt, 1, 14, 3);
  insertGenRow(dbOnlyCorrupt, 0, Buffer.from([0x0a, 0x7f, 0xff, 0xff]));
  const onlyCorruptRes = reader.parseConversationMetrics(corruptProtoId, dir);
  assert.equal(onlyCorruptRes.hasData, false);

  // 5. Real WAL DB with a corrupt row mixed with a valid row
  const mixedProtoId = makeCascadeId(13);
  const { db: dbMixed } = openWalConversationDb(dir, mixedProtoId);
  insertStepRow(dbMixed, 1, 14, 3, { metadata: buildStepTimestampMeta(1700004000) });
  insertStepRow(dbMixed, 2, 15, 3, { metadata: buildStepTimestampMeta(1700004001) });
  insertGenRow(dbMixed, 0, Buffer.from([0x0a, 0x7f, 0x12, 0x50]));
  insertGenRow(
    dbMixed,
    1,
    buildGenMetadataPayload({
      inTok: 800,
      cacheRead: 1200,
      outTok: 150,
      ttftSec: 1,
      streamSec: 1,
      modelName: 'Gemini 4 Neon (Medium)',
      stepIdxs: [2]
    })
  );
  const mixedRes = reader.parseConversationMetrics(mixedProtoId, dir);
  assert.equal(mixedRes.hasData, true);
  assert.equal(mixedRes.status.totalGenerations, 1);
  assert.equal(mixedRes.stats.ctx, 2000);
  assert.equal(mixedRes.stats.outTok, 150);
});

test('telemetryCacheMode toggles between session, step, and uncached fallback', (t) => {
  const dir = createTempDir(t);
  const cascadeId = makeCascadeId(4);
  const { db } = openWalConversationDb(dir, cascadeId);

  insertStepRow(db, 1, 14, 3, { metadata: buildStepTimestampMeta(1700005000) });
  insertStepRow(db, 2, 15, 3, { metadata: buildStepTimestampMeta(1700005001) });
  insertStepRow(db, 3, 15, 3, { metadata: buildStepTimestampMeta(1700005005) });
  // Step 0: 0% cache (0 / 1000)
  insertGenRow(
    db,
    0,
    buildGenMetadataPayload({
      inTok: 1000,
      cacheRead: 0,
      outTok: 100,
      stepIdxs: [2]
    })
  );
  // Step 1: 90% cache (900 / 1000); session total = 900 / 2000 = 45.0%
  insertGenRow(
    db,
    1,
    buildGenMetadataPayload({
      inTok: 100,
      cacheRead: 900,
      outTok: 100,
      stepIdxs: [3]
    })
  );

  let mode = 'session';
  const reader = createMetricsReader({
    getDatabaseSync: () => DatabaseSync,
    getConfig: () => ({ telemetryLayout: 'compact', telemetryCacheMode: mode })
  });

  const sessionRes = reader.parseConversationMetrics(cascadeId, dir);
  assert.equal(sessionRes.stats.sessionCacheRate, '45.0%');
  assert.equal(sessionRes.stats.stepCacheRate, '90.0%');
  assert.ok(sessionRes.inlineHtml.includes('Cache 45.0%'));

  mode = 'step';
  const stepRes = reader.parseConversationMetrics(cascadeId, dir);
  assert.notEqual(stepRes.sig, sessionRes.sig);
  assert.ok(stepRes.inlineHtml.includes('Cache 90.0%'));

  // Unsupported / disabled mode ('uncached') normalizes to 'session'
  mode = 'uncached';
  const uncachedRes = reader.parseConversationMetrics(cascadeId, dir);
  assert.equal(uncachedRes.sig, sessionRes.sig);
  assert.ok(uncachedRes.inlineHtml.includes('Cache 45.0%'));
});
