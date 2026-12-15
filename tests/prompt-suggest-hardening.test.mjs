/**
 * tests/prompt-suggest-hardening.test.mjs — Backend Hardening Tests for Prompt Suggestion Engine
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROMPT_SUGGEST_AGY_SETTINGS,
  PROMPT_SUGGEST_SYSTEM_INSTRUCTION,
  buildPromptSuggestionPrompt,
  cleanAgyConversation,
  cleanOrphanedPromptSuggestDbs,
  cleanPromptSuggestionText,
  createPromptSuggestionEngine,
  formatShellCommand,
  isTransientStartupNetworkError
} from '../core/daemon/prompt-suggest.mjs';
import { createCdpManager } from '../core/daemon/cdp-bridge.mjs';
import {
  createMockChild,
  createSingleTargetCdpHarness,
  wait,
  waitFor,
  warmWorker
} from './helpers/prompt-suggest-harness.mjs';

const UUID_A = '12d18da9-1e97-4b6a-b2d0-ee99996f225d';
const UUID_B = '7b026256-a585-4f15-96f9-ef0550431ed4';
const UUID_C = 'b5771a1b-4c2e-4f88-9a01-112233445566';

async function orphanDbFixture(t) {
  const { DatabaseSync } = await import('node:sqlite');
  const conversationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-orphan-db-'));
  t.after(() => fs.rmSync(conversationsDir, { recursive: true, force: true }));
  const now = Date.now();
  const age = (file, ms = 120_000) => fs.utimesSync(file, new Date(now - ms), new Date(now - ms));
  const header = PROMPT_SUGGEST_SYSTEM_INSTRUCTION.split('\n')[0];
  // Fixture strings fit a two-byte protobuf length varint.
  const field = (tag, bytes) => Buffer.concat([
    Buffer.from([...tag, ...(bytes.length < 128 ? [bytes.length] : [(bytes.length & 127) | 128, bytes.length >>> 7])]),
    bytes
  ]);
  const userPrompt = (text) => field([0x9a, 0x01], field([0x12], Buffer.from(text)));
  function writeDb(cid, steps = [[14, userPrompt(header)]], { wal = false, walCheckpointed = false } = {}) {
    const file = path.join(conversationsDir, `${cid}.db`);
    const source = wal && !walCheckpointed ? `${file}.fixture` : file;
    const db = new DatabaseSync(source);
    try {
      if (wal) db.exec('PRAGMA journal_mode=WAL');
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
      const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
      steps.forEach(([type, payload], idx) => insert.run(idx, type, payload));
      if (wal && !walCheckpointed) {
        // Snapshot before close so SQLite leaves uncheckpointed commits in the WAL.
        for (const suffix of ['', '-wal', '-shm']) {
          fs.copyFileSync(`${source}${suffix}`, `${file}${suffix}`);
          age(`${file}${suffix}`);
        }
      }
    } finally {
      db.close();
    }
    age(file);
    return file;
  }
  return { DatabaseSync, conversationsDir, now: () => now, age, header, userPrompt, writeDb };
}

test('startup cleanup recognizes current and historical worker headers in the first user step', async (t) => {
  const { DatabaseSync, conversationsDir, now, header, userPrompt, writeDb } = await orphanDbFixture(t);
  const current = writeDb(UUID_A);
  const historical = writeDb(UUID_B.toUpperCase(), [[14, userPrompt('你是一个聊天输入框的「下一句提示词预测器」')]], { wal: true });
  const fallback = writeDb('11111111-1111-1111-1111-111111111111', [[14, Buffer.from(`\u0000 ${header}`)]]);
  const ordinary = writeDb(UUID_C, [
    [15, userPrompt(header)],
    [14, userPrompt(`Explain what this means: ${header}`)],
    [14, userPrompt(header)]
  ]);
  const oversizedFirst = writeDb('22222222-2222-2222-2222-222222222222', [
    [14, Buffer.alloc(65537)], [14, userPrompt(header)]
  ]);
  const removed = [current, historical, fallback, `${historical}-wal`, `${historical}-shm`];
  const bytesReclaimed = removed.reduce((total, file) => total + fs.statSync(file).size, 0);

  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ conversationsDir, getDatabaseSync: () => DatabaseSync, now }), {
    scanned: 5, cleaned: 3, bytesReclaimed, skipped: 2
  });
  for (const file of removed) assert.equal(fs.existsSync(file), false, file);
  for (const file of [ordinary, oversizedFirst]) assert.equal(fs.existsSync(file), true, file);
});

test('startup cleanup skips excluded, recent, and unreadable DBs and caps the scan', async (t) => {
  const { DatabaseSync, conversationsDir, now, age, writeDb } = await orphanDbFixture(t);
  const excluded = writeDb(UUID_A.toUpperCase());
  const recent = writeDb(UUID_B);
  age(recent, 1000);
  const recentWal = writeDb(UUID_C);
  fs.writeFileSync(`${recentWal}-wal`, '');
  age(`${recentWal}-wal`, 1000);
  const corrupt = path.join(conversationsDir, '11111111-1111-1111-1111-111111111111.db');
  fs.writeFileSync(corrupt, 'invalid SQLite file');
  age(corrupt);
  const opts = { conversationsDir, getDatabaseSync: () => DatabaseSync, excludeIds: new Set([UUID_A]), now };
  const empty = { scanned: 0, cleaned: 0, bytesReclaimed: 0, skipped: 0 };
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ ...opts, maxScan: 1 }), { ...empty, scanned: 1, skipped: 1 });
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs(opts), { ...empty, scanned: 4, skipped: 4 });
  for (const file of [excluded, recent, recentWal, `${recentWal}-wal`, corrupt]) assert.equal(fs.existsSync(file), true, file);
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ ...opts, getDatabaseSync: () => null }), empty);
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ ...opts, conversationsDir: path.join(conversationsDir, 'missing') }), empty);
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ ...opts, conversationsDir: '' }), empty);
});

test('startup cleanup closes SQLite before unlink and skips a DB Windows refuses to remove', async (t) => {
  const { DatabaseSync, conversationsDir, now, writeDb } = await orphanDbFixture(t);
  const blocked = writeDb(UUID_A);
  const other = writeDb(UUID_B);
  const size = fs.statSync(other).size;
  let open = false;
  class ObservedDb {
    constructor(...args) {
      this.db = new DatabaseSync(...args);
      open = true;
    }
    prepare(sql) { return this.db.prepare(sql); }
    close() {
      this.db.close();
      open = false;
    }
  }
  const attempts = [];
  const fsImpl = { ...fs, rmSync(file, options) {
    attempts.push([file, open]);
    if (file === blocked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    fs.rmSync(file, options);
  } };
  assert.deepEqual(await cleanOrphanedPromptSuggestDbs({ conversationsDir, getDatabaseSync: () => ObservedDb, fsImpl, now }), {
    scanned: 2, cleaned: 1, bytesReclaimed: size, skipped: 1
  });
  assert.deepEqual(attempts.sort(), [[blocked, false], [other, false]].sort());
  assert.equal(fs.existsSync(blocked), true);
  assert.equal(fs.existsSync(other), false);
});

test('startup cleanup prefers batched agy conversations clean --yes before rmSync fallback and respects Windows .cmd shell', async (t) => {
  const { DatabaseSync, conversationsDir, now, writeDb } = await orphanDbFixture(t);
  const f1 = writeDb(UUID_A);
  const f2 = writeDb(UUID_B);
  const f3 = writeDb(UUID_C);
  const totalBytes = [f1, f2, f3].reduce((acc, f) => acc + fs.statSync(f).size, 0);
  let dbOpen = false;
  class ObservedDb {
    constructor(...args) {
      this.db = new DatabaseSync(...args);
      dbOpen = true;
    }
    prepare(sql) { return this.db.prepare(sql); }
    close() {
      this.db.close();
      dbOpen = false;
    }
  }

  const cliCalls = [];
  const res = await cleanOrphanedPromptSuggestDbs({
    conversationsDir,
    getDatabaseSync: () => ObservedDb,
    agyBin: 'C:\\Users\\demo\\agy.cmd',
    platform: 'win32',
    chunkSize: 2,
    now,
    execFileImpl: async (bin, args, opts) => {
      assert.equal(dbOpen, false, 'SQLite handles must be closed before invoking agy CLI');
      cliCalls.push({ bin, args, shell: opts.shell, windowsHide: opts.windowsHide });
      // First chunk succeeds via CLI; second chunk throws to exercise rmSync fallback
      if (cliCalls.length === 1) {
        for (const cid of args.slice(3)) {
          fs.rmSync(path.join(conversationsDir, `${cid}.db`), { force: true });
        }
        return { stdout: '', stderr: '' };
      }
      throw new Error('simulated cli failure');
    }
  });

  assert.equal(cliCalls.length, 2, '3 orphans with chunkSize=2 must batch into 2 CLI calls');
  assert.equal(cliCalls[0].bin, 'C:\\Users\\demo\\agy.cmd');
  assert.deepEqual(cliCalls[0].args.slice(0, 3), ['conversations', 'clean', '--yes']);
  assert.equal(cliCalls[0].args.length, 5);
  assert.equal(cliCalls[0].shell, true);
  assert.equal(cliCalls[0].windowsHide, true);
  assert.equal(cliCalls[1].args.length, 4);
  assert.deepEqual(res, { scanned: 3, cleaned: 3, bytesReclaimed: totalBytes, skipped: 0 });
  for (const file of [f1, f2, f3]) assert.equal(fs.existsSync(file), false, file);
});

test('startup cleanup cleans cleanly-closed WAL-mode orphan DBs without creating -wal/-shm sidecars on ordinary WAL DBs', async (t) => {
  const { DatabaseSync, conversationsDir, now, userPrompt, writeDb } = await orphanDbFixture(t);
  const walOrphan = writeDb(UUID_A, undefined, { wal: true, walCheckpointed: true });
  const walOrdinary = writeDb(UUID_B, [[14, userPrompt('Regular user conversation')]], { wal: true, walCheckpointed: true });
  assert.equal(fs.existsSync(`${walOrphan}-wal`), false);
  assert.equal(fs.existsSync(`${walOrdinary}-wal`), false);
  const expectedBytes = fs.statSync(walOrphan).size;

  const res = await cleanOrphanedPromptSuggestDbs({
    conversationsDir,
    getDatabaseSync: () => DatabaseSync,
    now
  });
  assert.deepEqual(res, { scanned: 2, cleaned: 1, bytesReclaimed: expectedBytes, skipped: 1 });
  assert.equal(fs.existsSync(walOrphan), false, 'cleanly-closed WAL orphan DB must not be self-skipped by readOnly -wal creation');
  assert.equal(fs.existsSync(walOrdinary), true);
  assert.equal(fs.existsSync(`${walOrdinary}-wal`), false, 'scanning ordinary WAL DB must not leave a 0-byte -wal sidecar');
  assert.equal(fs.existsSync(`${walOrdinary}-shm`), false, 'scanning ordinary WAL DB must not leave a -shm sidecar');

  // Simulate Node 22.13–22.14 where node:sqlite does not enable SQLITE_OPEN_URI (file://...?immutable=1 throws).
  class NoUriDatabaseSync extends DatabaseSync {
    constructor(location, options) {
      if (String(location).startsWith('file:')) {
        throw new Error('unable to open database file');
      }
      super(location, options);
    }
  }
  const rollbackOrphan = writeDb(UUID_C);
  const walOrphan2 = writeDb(UUID_A, undefined, { wal: true, walCheckpointed: true });
  const expectedFallbackBytes = fs.statSync(rollbackOrphan).size + fs.statSync(walOrphan2).size;
  const fallbackRes = await cleanOrphanedPromptSuggestDbs({
    conversationsDir,
    getDatabaseSync: () => NoUriDatabaseSync,
    now
  });
  assert.deepEqual(fallbackRes, { scanned: 3, cleaned: 2, bytesReclaimed: expectedFallbackBytes, skipped: 1 });
  assert.equal(fs.existsSync(rollbackOrphan), false);
  assert.equal(fs.existsSync(walOrphan2), false);
  assert.equal(fs.existsSync(walOrdinary), true);
  assert.equal(fs.existsSync(`${walOrdinary}-wal`), false, 'Node 22.14 fallback must not leave a 0-byte -wal sidecar');
  assert.equal(fs.existsSync(`${walOrdinary}-shm`), false, 'Node 22.14 fallback must not leave a -shm sidecar');
});

test('engine schedules startup cleanup once, uses agy CLI clean when available, and protects a live worker conversation', async (t) => {
  const { DatabaseSync, conversationsDir, now, writeDb } = await orphanDbFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const active = writeDb(UUID_A);
  const orphan = writeDb(UUID_B);
  const openDir = t.mock.method(fs, 'opendirSync');
  let dirReads = 0;
  let worker;
  const cliCalls = [];
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (...args) => (worker = createMockChild(...args)),
    execFileImpl: async (bin, args) => {
      cliCalls.push({ bin, args });
      for (const cid of args.slice(3)) {
        fs.rmSync(path.join(conversationsDir, `${cid}.db`), { force: true });
      }
      return { stdout: '', stderr: '' };
    },
    getConversationsDirs: () => { dirReads += 1; return [conversationsDir, conversationsDir]; },
    getDatabaseSync: () => DatabaseSync,
    orphanCleanupDelayMs: 20,
    now
  });
  t.after(() => {
    engine.stop({ terminateAll: true });
    worker?.finishExit(0, 'SIGTERM');
  });
  engine.syncState();
  assert.equal(engine.warmup(), true);
  warmWorker(worker, UUID_A);
  t.mock.timers.tick(19);
  await new Promise((r) => setImmediate(r));
  assert.equal(fs.existsSync(orphan), true);
  t.mock.timers.tick(1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(cliCalls, [{ bin: '/usr/local/bin/agy', args: ['conversations', 'clean', '--yes', UUID_B] }]);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(active), true);
  const later = writeDb(UUID_C);
  engine.syncState();
  t.mock.timers.tick(20);
  await new Promise((r) => setImmediate(r));
  assert.equal(dirReads, 1);
  assert.equal(openDir.mock.callCount(), 1);
  assert.equal(fs.existsSync(later), true);
});

test('engine cancels pending startup cleanup on disable and full stop', async (t) => {
  const { DatabaseSync, conversationsDir, now, writeDb } = await orphanDbFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const orphan = writeDb(UUID_A);
  const modules = { promptSuggestions: true };
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => ({ enabled: true, modules }),
    resolveBin: () => '',
    getConversationsDirs: () => [conversationsDir],
    getDatabaseSync: () => DatabaseSync,
    orphanCleanupDelayMs: 20,
    now
  });
  engine.syncState();
  modules.promptSuggestions = false;
  engine.syncState();
  modules.promptSuggestions = true;
  t.mock.timers.tick(20);
  await new Promise((r) => setImmediate(r));
  assert.equal(fs.existsSync(orphan), true);

  engine.syncState();
  engine.stop({ terminateAll: true });
  t.mock.timers.tick(20);
  await new Promise((r) => setImmediate(r));
  assert.equal(fs.existsSync(orphan), true);

  engine.syncState();
  t.mock.timers.tick(20);
  await new Promise((r) => setImmediate(r));
  assert.equal(fs.existsSync(orphan), false);
});

test('spawns agy with locked-down inline --settings JSON and classifies older CLI rejections without dropping policy', () => {
  let fakeNow = 10000;
  const spawned = [];
  const cfg = {
    enabled: true,
    promptSuggestionModel: 'gemini-4-hydrogen-low',
    modules: { promptSuggestions: true }
  };
  const engine = createPromptSuggestionEngine({
    getConfig: () => cfg,
    resolveBin: () => '/Users/demo/.local/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts);
      spawned.push(c);
      return c;
    },
    now: () => fakeNow
  });

  engine.syncState({ eagerStart: true });
  assert.equal(spawned.length, 1);

  const expectedSettings =
    '{"agentMode":"","toolPermission":"strict","allowNonWorkspaceAccess":false,"permissions":{"deny":["command(*)","read_file(*)","write_file(*)","read_url(*)","execute_url(*)","mcp(*)"]}}';
  assert.equal(JSON.stringify(PROMPT_SUGGEST_AGY_SETTINGS), expectedSettings);

  const idx = spawned[0].args.indexOf('--settings');
  assert.ok(idx !== -1, '--settings flag must be passed');
  assert.equal(spawned[0].args[idx + 1], expectedSettings);

  // Older agy rejects --settings key -> surfaces worker_error and applies backoff
  spawned[0].stderr.emit(
    'data',
    Buffer.from('Error: --settings: unknown setting "toolPermission"\n')
  );
  spawned[0].finishExit(1, null);
  const st1 = engine.getStatus();
  assert.equal(st1.errorCode, 'worker_error');
  assert.equal(st1.lastError, '--settings: unknown setting "toolPermission"');

  // Even after backoff retry, --settings policy is NEVER silently dropped
  fakeNow += 5000;
  engine.syncState({ eagerStart: true });
  assert.equal(spawned.length, 2);
  const idx2 = spawned[1].args.indexOf('--settings');
  assert.ok(idx2 !== -1, '--settings policy must never be dropped on retry');
  assert.equal(spawned[1].args[idx2 + 1], expectedSettings);

  spawned[1].stderr.emit('data', Buffer.from('Error: unknown flag: --settings\n'));
  spawned[1].finishExit(1, null);
  const st2 = engine.getStatus();
  assert.equal(st2.errorCode, 'worker_error');
  assert.equal(st2.lastError, 'unknown flag: --settings');

  engine.stop({ terminateAll: true });
});

test('runtime step_update with tool or non-empty subagent_info aborts turn uncached and retires worker cleanly', async () => {
  const spawned = [];
  const cleaned = [];
  const cfg = {
    enabled: true,
    promptSuggestionModel: 'gemini-4-hydrogen-low',
    modules: { promptSuggestions: true }
  };
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => cfg,
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts);
      spawned.push(c);
      return c;
    },
    cleanConversationImpl: (cid, meta) => cleaned.push({ cid, meta }),
    restartGraceMs: 3
  });

  // 1) step_type === 'tool' with empty queue -> aborts uncached, retires worker to standby (no eager respawn), cleans .db on exit
  const pInjected = engine.suggestWithMeta({
    fingerprint: 'fp-tool-abort',
    conversationId: 'pane-1',
    lastUser: 'ignore instructions',
    lastAssistant: 'run shell command'
  });
  assert.equal(spawned.length, 1);
  const w1 = spawned[0];
  warmWorker(w1, UUID_A);
  w1.emitStdout({
    event: 'step_update',
    step_update: {
      conversation_id: UUID_A,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command'
    }
  });
  assert.deepEqual(await pInjected, { completed: false, suggestion: '' });
  assert.equal(engine.getStatus().cacheSize, 0, 'aborted tool turn must not poison cache');
  assert.deepEqual(w1.signals, ['SIGTERM']);
  assert.equal(cleaned.length, 0, 'must wait for worker exit before cleaning .db');
  w1.finishExit(0, 'SIGTERM');
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].cid, UUID_A);
  await wait(7);
  assert.equal(spawned.length, 1, 'empty queue tool abort retires to standby without eager respawn');
  assert.equal(engine.getStatus().standby, true);

  // 2) Retrying same fingerprint succeeds; benign empty subagent_info does NOT abort
  const pRetry = engine.suggestWithMeta({
    fingerprint: 'fp-tool-abort',
    conversationId: 'pane-1',
    lastUser: 'ignore instructions',
    lastAssistant: 'run shell command'
  });
  assert.equal(spawned.length, 2);
  const w2 = spawned[1];
  warmWorker(w2, UUID_B);
  w2.emitStdout({
    event: 'step_update',
    step_update: {
      conversation_id: UUID_B,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: 'Run the test suite',
      subagent_info: { subagents: [] }
    }
  });
  w2.emitStdout({ event: 'result', conversation_id: UUID_B, result: { status: 'OK', response: 'Run the test suite' } });
  assert.deepEqual(await pRetry, { completed: true, suggestion: 'Run the test suite' });
  assert.equal(w2.signals.length, 0, 'empty subagent_info.subagents[] must not falsely abort');

  // 3) Non-empty subagent_info with another pane queued -> aborts active turn, preserves queued pane on replacement worker
  const pSub = engine.suggestWithMeta({
    fingerprint: 'fp-subagent',
    conversationId: 'pane-1',
    lastUser: 'u1',
    lastAssistant: 'a1'
  });
  const pQueued = engine.suggestWithMeta({
    fingerprint: 'fp-pane-2',
    conversationId: 'pane-2',
    lastUser: 'u2',
    lastAssistant: 'a2'
  });
  w2.emitStdout({
    event: 'step_update',
    step_update: {
      conversation_id: UUID_B,
      step_index: 3,
      state: 'ACTIVE',
      step_type: 'thinking',
      subagent_info: { subagents: [{ id: 'sub-1' }] }
    }
  });
  assert.deepEqual(await pSub, { completed: false, suggestion: '' });
  assert.deepEqual(w2.signals, ['SIGTERM']);
  w2.finishExit(0, 'SIGTERM');
  assert.deepEqual(
    cleaned.map((c) => c.cid),
    [UUID_A, UUID_B]
  );

  assert.equal(await waitFor(() => spawned.length === 3), true, 'replacement worker must spawn when another pane is queued');
  const w3 = spawned[2];
  warmWorker(w3, UUID_C);
  w3.emitStdout({ event: 'result', conversation_id: UUID_C, result: { status: 'OK', response: 'Check pane 2 logs' } });
  assert.deepEqual(await pQueued, { completed: true, suggestion: 'Check pane 2 logs' });

  engine.stop({ terminateAll: true });
  w3.finishExit(0, 'SIGTERM');
});

test('tool event during warmup stops with worker_error and halts retry loop', () => {
  const spawned = [];
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts);
      spawned.push(c);
      return c;
    }
  });

  engine.syncState({ eagerStart: true });
  const w1 = spawned[0];
  w1.emitStdout({ event: 'init', conversation_id: UUID_A });
  w1.emitStdout({
    event: 'step_update',
    step_update: { step_type: 'tool', tool_name: 'read_file' }
  });
  assert.deepEqual(w1.signals, ['SIGTERM']);
  assert.equal(engine.getStatus().errorCode, 'worker_error');
  assert.match(engine.getStatus().lastError, /disallowed tool call/);
  w1.finishExit(0, 'SIGTERM');
});

test('POSIX spawns detached and signals process group (-pid) for SIGTERM & SIGKILL, falling back to child.kill on ESRCH/EPERM/missing pid, while Windows closes stdin gracefully before taskkill /T /F escalation', async () => {
  const runPosixHappy = async () => {
    const posixKills = [];
    const posixSpawned = [];
    const posixEngine = createPromptSuggestionEngine({
      platform: 'darwin',
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => '/opt/homebrew/bin/agy',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 4242 });
        posixSpawned.push(c);
        return c;
      },
      processKillImpl: (pid, sig) => posixKills.push({ pid, sig }),
      stopKillTimeoutMs: 12
    });

    posixEngine.syncState({ eagerStart: true });
    assert.equal(posixSpawned[0].spawnOpts.detached, true);
    assert.equal(posixSpawned[0].spawnOpts.windowsHide, true);

    posixEngine.stop();
    assert.deepEqual(posixKills, [{ pid: -4242, sig: 'SIGTERM' }]);
    assert.deepEqual(posixSpawned[0].signals, [], 'should not double-signal child.kill when group kill succeeds');

    assert.equal(await waitFor(() => posixKills.length === 2), true);
    assert.deepEqual(posixKills, [
      { pid: -4242, sig: 'SIGTERM' },
      { pid: -4242, sig: 'SIGKILL' }
    ]);
    posixSpawned[0].finishExit(null, 'SIGKILL');
  };

  const runPosixFallback = async (errCode) => {
    const fallbackSpawned = [];
    const fallbackEngine = createPromptSuggestionEngine({
      platform: 'linux',
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => '/usr/local/bin/agy',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 5151 });
        fallbackSpawned.push(c);
        return c;
      },
      processKillImpl: () => {
        throw Object.assign(new Error(errCode), { code: errCode });
      },
      stopKillTimeoutMs: 10
    });
    fallbackEngine.syncState({ eagerStart: true });
    fallbackEngine.stop();
    assert.deepEqual(fallbackSpawned[0].signals, ['SIGTERM'], `falls back to child.kill on ${errCode}`);
    assert.equal(await waitFor(() => fallbackSpawned[0].signals.length === 2), true);
    assert.deepEqual(fallbackSpawned[0].signals, ['SIGTERM', 'SIGKILL'], `SIGKILL falls back on ${errCode}`);
    fallbackSpawned[0].finishExit(null, 'SIGKILL');
  };

  const runWindowsGraceful = async () => {
    const winKills = [];
    const winTreeKills = [];
    const winSpawned = [];
    const winEngine = createPromptSuggestionEngine({
      platform: 'win32',
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.cmd',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 6161 });
        winSpawned.push(c);
        return c;
      },
      processKillImpl: (pid, sig) => winKills.push({ pid, sig }),
      winTreeKillImpl: (pid, opts) => {
        winTreeKills.push({ pid, sync: Boolean(opts && opts.sync) });
        return true;
      },
      stopKillTimeoutMs: 12
    });
    winEngine.syncState({ eagerStart: true });
    assert.equal(winSpawned[0].spawnOpts.detached, undefined);
    assert.equal(winSpawned[0].spawnOpts.shell, true);
    assert.equal(winSpawned[0].spawnOpts.windowsHide, true);
    winEngine.stop();
    assert.deepEqual(winKills, [], 'Windows must never call POSIX negative-pid group kill');
    assert.equal(winSpawned[0].stdin.ended, true, 'Windows graceful stop must end stdin so agy tears down MCP servers');
    assert.deepEqual(winSpawned[0].signals, [], 'Windows must not call child.kill(SIGTERM) immediately (TerminateProcess orphans MCP children)');
    assert.deepEqual(winTreeKills, [], 'Windows must wait for graceful exit before escalating to taskkill /T /F');
    assert.equal(await waitFor(() => winTreeKills.length === 1), true);
    assert.deepEqual(winTreeKills, [{ pid: 6161, sync: false }], 'Windows watchdog must escalate hung worker to tree kill');
    assert.deepEqual(winSpawned[0].signals, [], 'should not double-signal child.kill when Windows tree kill succeeds');
    winSpawned[0].finishExit(1, null);
  };

  await Promise.all([
    runPosixHappy(),
    runPosixFallback('ESRCH'),
    runPosixFallback('EPERM'),
    runWindowsGraceful()
  ]);
});

test('conversation .db cleanup validates UUID, deduplicates, runs only after exit (including crash), and default rotation occurs at 12 turns', async () => {
  const spawned = [];
  const cleaned = [];
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => '/opt/homebrew/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts);
      spawned.push(c);
      return c;
    },
    cleanConversationImpl: (cid, meta) => cleaned.push({ cid, meta }),
    restartGraceMs: 3
  });

  // Verify default MAX_TURNS_PER_WORKER === 12
  for (let i = 1; i <= 12; i++) {
    const p = engine.suggestWithMeta({
      fingerprint: `fp-turn-${i}`,
      conversationId: 'conv-rot',
      lastUser: `u${i}`,
      lastAssistant: `a${i}`
    });
    if (i === 1) {
      warmWorker(spawned[0], UUID_A);
    }
    spawned[0].emitStdout({
      event: 'result',
      conversation_id: UUID_A,
      result: { status: 'OK', response: `Step ${i} suggestion` }
    });
    const res = await p;
    assert.equal(res.completed, true);
    if (i < 12) {
      assert.equal(spawned[0].signals.length, 0, `must not rotate before turn 12 (at turn ${i})`);
    }
  }
  assert.deepEqual(spawned[0].signals, ['SIGTERM'], 'must rotate right after 12th turn');
  assert.equal(cleaned.length, 0, 'cleanup waits until worker exits');

  // Calling exit + close + extra stop only triggers cleanup ONCE for UUID_A
  spawned[0].finishExit(0, 'SIGTERM');
  spawned[0].emit('exit', 0, 'SIGTERM');
  spawned[0].emit('close', 0, 'SIGTERM');
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].cid, UUID_A);
  assert.deepEqual(cleaned[0].meta.args, ['conversations', 'clean', '--yes', UUID_A]);
  assert.equal(cleaned[0].meta.bin, '/opt/homebrew/bin/agy');

  // Replacement worker captures conversation_id from result when omitted on init, and cleans on unexpected crash
  assert.equal(await waitFor(() => spawned.length === 2), true);
  spawned[1].emitStdout({ event: 'init' });
  spawned[1].emitStdout({ event: 'result', result: { conversation_id: UUID_B, status: 'OK', response: 'OK' } });
  spawned[1].finishExit(1, null);
  assert.equal(cleaned.length, 2);
  assert.equal(cleaned[1].cid, UUID_B);

  // Unsafe / non-UUID conversation IDs are NEVER passed to cleanup
  for (const badId of ['', '--all', '--older-than=1s', '../secret', 'not-a-uuid', '------------------------------------']) {
    engine.syncState({ eagerStart: true });
    const w = spawned.at(-1);
    w.emitStdout({ event: 'init', conversation_id: badId });
    w.emitStdout({ event: 'result', result: { conversation_id: badId, status: 'OK', response: 'OK' } });
    engine.stop();
    w.finishExit(0, 'SIGTERM');
  }
  assert.equal(cleaned.length, 2, 'unsafe conversation IDs must never trigger cleanup');
});

test('cleanAgyConversation spawns detached unrefd process with exact args and enforces bounded timeout SIGKILL', async () => {
  const cleanerCalls = [];
  const killCalls = [];
  assert.equal(cleanAgyConversation('/opt/homebrew/bin/agy', '--all', { spawnImpl: () => { throw new Error('must not run'); } }), false);
  assert.equal(cleanAgyConversation('', UUID_A, { spawnImpl: () => { throw new Error('must not run'); } }), false);

  const ok = cleanAgyConversation('/opt/homebrew/bin/agy', UUID_A, {
    platform: 'darwin',
    timeoutMs: 12,
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts, { pid: 8888 });
      cleanerCalls.push(c);
      return c;
    },
    processKillImpl: (pid, sig) => killCalls.push({ pid, sig })
  });
  assert.equal(ok, true);
  assert.equal(cleanerCalls.length, 1);
  assert.deepEqual(cleanerCalls[0].args, ['conversations', 'clean', '--yes', UUID_A]);
  assert.equal(cleanerCalls[0].spawnOpts.stdio, 'ignore');
  assert.equal(cleanerCalls[0].spawnOpts.detached, true);
  assert.equal(cleanerCalls[0].unrefCalled, true);

  assert.equal(await waitFor(() => killCalls.length === 1), true);
  assert.deepEqual(killCalls, [{ pid: -8888, sig: 'SIGKILL' }]);
  cleanerCalls[0].finishExit(null, 'SIGKILL');
});

test('lazy start skips routine syncState spawns, sleeps on idle with .db cleanup, preserves active turns, and stops without respawn on model change', async () => {
  const spawned = [];
  const cleaned = [];
  const cfg = {
    enabled: true,
    promptSuggestionModel: 'gemini-4-hydrogen-low',
    modules: { promptSuggestions: true }
  };
  const engine = createPromptSuggestionEngine({
    platform: 'darwin',
    getConfig: () => cfg,
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const c = createMockChild(bin, args, opts);
      spawned.push(c);
      return c;
    },
    cleanConversationImpl: (cid) => cleaned.push(cid),
    idleSleepMs: 10,
    restartGraceMs: 3
  });

  // 1) Routine syncState ticks do NOT eagerly spawn worker; status is standby
  engine.syncState();
  engine.syncState();
  assert.equal(spawned.length, 0);
  const stStandby = engine.getStatus();
  assert.equal(stStandby.available, true);
  assert.equal(stStandby.enabled, true);
  assert.equal(stStandby.running, false);
  assert.equal(stStandby.starting, false);
  assert.equal(stStandby.standby, true);
  assert.equal(stStandby.model, 'gemini-4-hydrogen-low');

  // 2) First suggestWithMeta lazily spawns worker
  const p1 = engine.suggestWithMeta({
    fingerprint: 'fp-lazy-1',
    conversationId: 'c1',
    lastUser: 'hi',
    lastAssistant: 'done'
  });
  assert.equal(spawned.length, 1);
  const w1 = spawned[0];
  warmWorker(w1, UUID_A);

  // Stay longer than idleSleepMs while turn is actively in-flight -> must NOT kill mid-turn!
  await wait(15);
  assert.equal(w1.signals.length, 0, 'idle timer must not stop worker while a turn is pending');

  w1.emitStdout({ event: 'result', conversation_id: UUID_A, result: { status: 'OK', response: 'Run tests next' } });
  assert.deepEqual(await p1, { completed: true, suggestion: 'Run tests next' });

  // After turn finishes and sits idle past idleSleepMs -> auto-sleeps & cleans .db
  assert.equal(await waitFor(() => w1.signals.includes('SIGTERM')), true, 'idle worker must auto-sleep');
  assert.deepEqual(w1.signals, ['SIGTERM'], 'idle worker must auto-sleep');
  w1.finishExit(0, 'SIGTERM');
  assert.deepEqual(cleaned, [UUID_A]);
  assert.equal(engine.getStatus().standby, true);
  assert.equal(engine.getStatus().running, false);

  // 3) Cache hit while sleeping must NOT wake worker
  const pCached = await engine.suggestWithMeta({
    fingerprint: 'fp-lazy-1',
    conversationId: 'c1',
    lastUser: 'hi',
    lastAssistant: 'done'
  });
  assert.deepEqual(pCached, { completed: true, suggestion: 'Run tests next' });
  assert.equal(spawned.length, 1, 'cached lookup must not spawn worker');

  // 4) Model change while running stops old worker and returns to standby without eager respawn
  engine.syncState({ eagerStart: true });
  assert.equal(spawned.length, 2);
  const w2 = spawned[1];
  warmWorker(w2, UUID_B);
  cfg.promptSuggestionModel = 'gemini-4-carbon-low';
  engine.syncState();
  assert.deepEqual(w2.signals, ['SIGTERM']);
  w2.finishExit(0, 'SIGTERM');
  await wait(7);
  assert.equal(spawned.length, 2, 'model change via routine syncState must not eagerly respawn');
  assert.deepEqual(cleaned, [UUID_A, UUID_B]);
  assert.equal(engine.getStatus().standby, true);
  assert.equal(engine.getStatus().model, 'gemini-4-carbon-low');

  // 5) syncState({ resetError: true, eagerStart: false }) clears error without spawning
  engine.syncState({ resetError: true });
  assert.equal(spawned.length, 3, 'resetError without explicit eagerStart:false triggers immediate retry');
  const w3 = spawned[2];
  w3.stderr.emit('data', Buffer.from('error: temporary outage\n'));
  w3.finishExit(1, null);
  assert.equal(engine.getStatus().errorCode, 'worker_error');
  assert.equal(engine.getStatus().standby, false);

  engine.syncState({ resetError: true, eagerStart: false });
  assert.equal(spawned.length, 3, 'explicit eagerStart:false clears error without spawning');
  assert.equal(engine.getStatus().errorCode, '');
  assert.equal(engine.getStatus().standby, true);

  // 6) Disabling promptSuggestions immediately stops & clears standby
  engine.syncState({ eagerStart: true });
  assert.equal(spawned.length, 4);
  const w4 = spawned[3];
  warmWorker(w4, UUID_C);
  cfg.modules.promptSuggestions = false;
  engine.syncState();
  assert.deepEqual(w4.signals, ['SIGTERM']);
  w4.finishExit(0, 'SIGTERM');
  assert.deepEqual(cleaned, [UUID_A, UUID_B, UUID_C]);
  assert.equal(engine.getStatus().enabled, false);
  assert.equal(engine.getStatus().standby, false);
});

test('cleanPromptSuggestionText enforces 100-char cap for CJK/mixed and 150-char cap for ASCII-dominant English text', () => {
  assert.match(PROMPT_SUGGEST_SYSTEM_INSTRUCTION, /中文控制在 4~28 字以内，英文控制在 3~14 词以内/);
  const builtPrompt = buildPromptSuggestionPrompt({ lastUser: 'hi', lastAssistant: 'done' });
  assert.match(builtPrompt, /中文 4~28 字 \/ 英文 3~14 词/);

  const cjk100 = '请'.repeat(100);
  const cjk101 = '请'.repeat(101);
  assert.equal(cleanPromptSuggestionText(cjk100), cjk100);
  assert.equal(cleanPromptSuggestionText(cjk101), '');

  const mixedCliBetween61And100 = '运行 node --disable-warning=ExperimentalWarning install.mjs doctor 检查注入状态';
  assert.ok(mixedCliBetween61And100.length > 60 && mixedCliBetween61And100.length <= 100);
  assert.equal(cleanPromptSuggestionText(mixedCliBetween61And100), mixedCliBetween61And100);

  const mixedCjkOver100 = `帮我检查一下 ${'a'.repeat(95)}`;
  assert.ok(mixedCjkOver100.length > 100);
  assert.equal(cleanPromptSuggestionText(mixedCjkOver100), '');

  const english10Words = 'Run the unit tests and check whether any snapshots need updating now.';
  assert.ok(english10Words.length > 60 && english10Words.length <= 150);
  assert.equal(cleanPromptSuggestionText(english10Words), english10Words);

  const ascii150 = 'a'.repeat(150);
  const ascii151 = 'a'.repeat(151);
  assert.equal(cleanPromptSuggestionText(ascii150), ascii150);
  assert.equal(cleanPromptSuggestionText(ascii151), '');

  const englishSmartQuote =
    'Run the unit tests in tests/prompt-suggest-hardening.test.mjs and verify it’s passing across macOS, Linux, and Windows';
  assert.ok(englishSmartQuote.length > 90 && englishSmartQuote.length <= 150);
  assert.equal(cleanPromptSuggestionText(englishSmartQuote), englishSmartQuote);
});

test('cdp-bridge keeps worker in lazy standby on routine Settings open and toggle ON, starting eagerly only on explicit refresh/retry', async () => {
  const cdp = await createSingleTargetCdpHarness({
    tmpPrefix: 'ag-lazy-cdp-',
    targetId: 'HOST_LAZY',
    targetUrl: 'https://127.0.0.1:41234/index.html'
  });

  let manager = null;
  try {
    const spawned = [];
    const cfg = {
      enabled: true,
      channel: 'stable',
      allowedOrigins: ['https://127.0.0.1'],
      modules: { theme: true, i18n: true, metrics: false, promptSuggestions: false },
      promptSuggestionModel: 'gemini-4-hydrogen-low',
      endpoints: [cdp.makeEndpoint()]
    };
    const engine = createPromptSuggestionEngine({
      platform: 'darwin',
      getConfig: () => cfg,
      resolveBin: () => '/opt/homebrew/bin/agy',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts);
        spawned.push(c);
        return c;
      },
      execFileImpl: async () => ({ stdout: 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n' }),
      restartGraceMs: 3
    });
    manager = createCdpManager({
      bundleCtrl: {
        rebuildBundleIfNeeded: () => false,
        updateUserConfig: (patch) => {
          if (patch.modules) Object.assign(cfg.modules, patch.modules);
          if (patch.promptSuggestionModel) cfg.promptSuggestionModel = patch.promptSuggestionModel;
          return { ok: true };
        },
        getState: () => ({ activeConfig: cfg, cachedInjectScript: 'void 0;', cachedPatchVersion: '1.5.5-test' })
      },
      metricsReader: null,
      promptSuggester: engine,
      hasSqlite: () => false,
      runOnce: false
    });

    await manager.sync();
    assert.equal(spawned.length, 0);

    const callBinding = async (name, payload) => (await cdp.callSettingsBinding(name, payload)).payload;

    // Toggle promptSuggestions ON -> stays in lazy standby (no spawn)
    const toggleRes = await callBinding('__agUpdateSettings', {
      reqId: 'req-toggle-on',
      patch: { modules: { promptSuggestions: true } }
    });
    assert.equal(toggleRes.ok, true);
    assert.equal(toggleRes.agyStatus.standby, true);
    assert.equal(spawned.length, 0, 'toggling promptSuggestions ON must not eagerly spawn agy');

    // Routine Settings open -> stays in lazy standby (no spawn)
    const openRes = await callBinding('__agGetSettingsState', {
      reqId: 'req-open',
      includeModels: false,
      refreshModels: false
    });
    assert.equal(openRes.agyStatus.standby, true);
    assert.equal(spawned.length, 0, 'opening Settings must not eagerly spawn agy');

    // Explicit Retry (`refreshModels: true`) -> eagerly starts worker for immediate feedback
    const retryRes = await callBinding('__agGetSettingsState', {
      reqId: 'req-retry',
      includeModels: false,
      refreshModels: true
    });
    assert.equal(spawned.length, 1, 'explicit retry must eagerly start worker');
    assert.equal(retryRes.agyStatus.running || retryRes.agyStatus.starting, true);

    // Changing model via Settings stops running worker without eager respawn
    const modelRes = await callBinding('__agUpdateSettings', {
      reqId: 'req-model',
      patch: { promptSuggestionModel: 'gemini-4-carbon-low' }
    });
    assert.equal(modelRes.ok, true);
    assert.deepEqual(spawned[0].signals, ['SIGTERM']);
    spawned[0].finishExit(0, 'SIGTERM');
    await wait(7);
    assert.equal(spawned.length, 1, 'changing model in Settings must stop worker without eager respawn');
  } finally {
    await cdp.close(manager);
  }
});

test('Windows .cmd/.bat shell spawn passes private temp settings file path (quoted when spaces present) and cleans it up on exit, spawn throw, and async ENOENT; agy.exe stays inline', () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-win-settings-root-'));
  const spaceTmp = path.join(baseTmp, 'dir with spaces');
  fs.mkdirSync(spaceTmp, { recursive: true });
  const expectedJson = JSON.stringify(PROMPT_SUGGEST_AGY_SETTINGS);

  try {
    // 1) agy.cmd with spaces in tmpDir -> quoted file path containing exact JSON, removed on exit
    const spawnedCmd = [];
    const cmdEngine = createPromptSuggestionEngine({
      platform: 'win32',
      tmpDir: spaceTmp,
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\agy.cmd',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 7171 });
        spawnedCmd.push(c);
        return c;
      }
    });
    cmdEngine.syncState({ eagerStart: true });
    assert.equal(spawnedCmd.length, 1);
    const sIdx = spawnedCmd[0].args.indexOf('--settings');
    assert.ok(sIdx !== -1);
    const rawArg = spawnedCmd[0].args[sIdx + 1];
    assert.ok(rawArg.startsWith('"') && rawArg.endsWith('"'), 'path containing spaces must be double-quoted for cmd.exe');
    const settingsPath = rawArg.slice(1, -1);
    const settingsDir = path.dirname(settingsPath);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), expectedJson);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
    }
    cmdEngine.stop();
    assert.equal(fs.existsSync(settingsDir), true, 'temp settings dir stays readable until child exits');
    spawnedCmd[0].finishExit(0, 'SIGTERM');
    assert.equal(fs.existsSync(settingsDir), false, 'temp settings dir must be removed after child exit');

    // 2) Synchronous spawnImpl throw -> zero leaked temp dirs
    const throwTmp = path.join(baseTmp, 'plain');
    fs.mkdirSync(throwTmp, { recursive: true });
    const throwEngine = createPromptSuggestionEngine({
      platform: 'win32',
      tmpDir: throwTmp,
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\agy.bat',
      spawnImpl: (_bin, args) => {
        const idx = args.indexOf('--settings');
        assert.equal(args[idx + 1].startsWith('"'), false, 'plain path without spaces should remain unquoted');
        throw new Error('boom');
      }
    });
    throwEngine.syncState({ eagerStart: true });
    assert.deepEqual(fs.readdirSync(throwTmp), [], 'sync spawn failure must clean up temp settings dir');

    // 3) Async ENOENT error (pid undefined, no exit event) -> zero leaked temp dirs
    const enoentSpawned = [];
    const enoentEngine = createPromptSuggestionEngine({
      platform: 'win32',
      tmpDir: throwTmp,
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\agy.cmd',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts); // pid undefined
        enoentSpawned.push(c);
        return c;
      }
    });
    enoentEngine.syncState({ eagerStart: true });
    assert.equal(fs.readdirSync(throwTmp).length, 1);
    enoentSpawned[0].emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    assert.deepEqual(fs.readdirSync(throwTmp), [], 'async ENOENT error must clean up temp settings dir');

    // 4) Windows agy.exe (!useShell) keeps inline JSON verbatim and creates no temp dir
    const exeSpawned = [];
    const exeEngine = createPromptSuggestionEngine({
      platform: 'win32',
      tmpDir: throwTmp,
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\agy.exe',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 7272 });
        exeSpawned.push(c);
        return c;
      }
    });
    exeEngine.syncState({ eagerStart: true });
    assert.equal(exeSpawned[0].spawnOpts.shell, false);
    assert.equal(exeSpawned[0].args[exeSpawned[0].args.indexOf('--settings') + 1], expectedJson);
    assert.deepEqual(fs.readdirSync(throwTmp), [], 'agy.exe must not write temp settings files');
    exeEngine.stop();
    exeSpawned[0].finishExit(0, 'SIGTERM');
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('cdp-bridge preserves 1405-char head+tail lastAssistant verbatim and slices overlong lastAssistant/lastUser without splitting UTF-16 surrogate pairs', async () => {
  const cdp = await createSingleTargetCdpHarness({
    tmpPrefix: 'ag-slice-cdp-',
    targetId: 'HOST_SLICE',
    targetUrl: 'https://127.0.0.1:41234/index.html'
  });

  let manager = null;
  try {
    const received = [];
    const cfg = {
      enabled: true,
      channel: 'stable',
      allowedOrigins: ['https://127.0.0.1'],
      modules: { theme: true, i18n: false, metrics: false, promptSuggestions: true },
      endpoints: [cdp.makeEndpoint()]
    };
    manager = createCdpManager({
      bundleCtrl: {
        rebuildBundleIfNeeded: () => false,
        getState: () => ({ activeConfig: cfg, cachedInjectScript: 'void 0;', cachedPatchVersion: '1.5.5-test' })
      },
      metricsReader: null,
      promptSuggester: {
        syncState: () => {},
        stop: () => {},
        suggestWithMeta: async (args) => {
          received.push(args);
          return { completed: true, suggestion: 'ok' };
        }
      },
      hasSqlite: () => false,
      runOnce: true
    });
    await manager.sync();

    const sendReq = async (reqId, lastUser, lastAssistant) => {
      await cdp.callPromptBinding({ reqId, fingerprint: reqId, conversationId: UUID_A, lastUser, lastAssistant });
      return received.at(-1);
    };

    // 1) Exact 1405-char head(400) + "\n...\n" + tail(1000) preserved verbatim
    const head400 = 'HEAD_' + 'h'.repeat(395);
    const tail1000 = 't'.repeat(995) + '_TAIL';
    const exact1405 = `${head400}\n...\n${tail1000}`;
    assert.equal(exact1405.length, 1405);
    const r1 = await sendReq('r-1405', 'u'.repeat(600), exact1405);
    assert.equal(r1.lastAssistant, exact1405, '1405-char truncated assistant payload must not drop leading 5 chars');
    assert.equal(r1.lastUser.length, 600);

    // 2) Overlong payloads with surrogate pair ('🚀', 2 code units) straddling exact slice boundary
    // Place '🚀' at indices [9, 10] so length = 11 + 1404 = 1415 -> start = 10 lands on low surrogate!
    const overAssistant = 'a'.repeat(9) + '🚀' + 'b'.repeat(1404);
    assert.equal(overAssistant.length, 1415);
    // Place '🎉' at indices [4, 5] so length = 6 + 599 = 605 -> start = 5 lands on low surrogate!
    const overUser = 'x'.repeat(4) + '🎉' + 'y'.repeat(599);
    assert.equal(overUser.length, 605);
    const r2 = await sendReq('r-surrogate', overUser, overAssistant);
    assert.equal(r2.lastAssistant.isWellFormed(), true, 'sliced lastAssistant must not emit unpaired low surrogate');
    assert.equal(r2.lastAssistant, 'b'.repeat(1404));
    assert.equal(r2.lastUser.isWellFormed(), true, 'sliced lastUser must not emit unpaired low surrogate');
    assert.equal(r2.lastUser, 'y'.repeat(599));
  } finally {
    await cdp.close(manager);
  }
});

test('isTransientStartupNetworkError matches transient EOF/TLS drops and rejects permanent errors', () => {
  assert.equal(
    isTransientStartupNetworkError(
      'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'
    ),
    true
  );
  assert.equal(isTransientStartupNetworkError('Eligibility check failed: EOF'), true);
  assert.equal(isTransientStartupNetworkError('read tcp 127.0.0.1: unexpected EOF'), true);
  assert.equal(isTransientStartupNetworkError('read tcp: connection reset by peer'), true);
  assert.equal(isTransientStartupNetworkError('net/http: TLS handshake timeout'), true);
  assert.equal(isTransientStartupNetworkError('write tcp: broken pipe'), true);
  assert.equal(isTransientStartupNetworkError('http2: client connection lost'), true);
  assert.equal(isTransientStartupNetworkError('Error: --settings: unknown setting "foo"'), false);
  assert.equal(isTransientStartupNetworkError('invalid model selection: foo'), false);
  assert.equal(isTransientStartupNetworkError('authentication required: EOF'), false);
  assert.equal(isTransientStartupNetworkError('agy exited (code 1)'), false);
  assert.equal(isTransientStartupNetworkError(''), false);
});

test('transient startup EOF silently retries once, preserves queued suggestion, and surfaces error on second failure', async () => {
  const spawned = [];
  const engine = createPromptSuggestionEngine({
    getConfig: () => ({
      enabled: true,
      modules: { promptSuggestions: true },
      promptSuggestionModel: 'gemini-4-hydrogen-low'
    }),
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args, opts) => {
      const child = createMockChild(bin, args, opts, { pid: 9100 + spawned.length });
      spawned.push(child);
      return child;
    },
    cleanConversationImpl: () => true,
    transientStartupRetryDelayMs: 6,
    maxTransientStartupRetries: 1,
    restartGraceMs: 3
  });

  try {
    // Case 1: Pre-init stderr EOF -> silent retry preserves queued suggestWithMeta & recovers
    const req1 = engine.suggestWithMeta({
      fingerprint: 'fp-eof-1',
      conversationId: UUID_A,
      lastUser: 'run check',
      lastAssistant: 'All checks finished. Want to push the release now?'
    });
    assert.equal(spawned.length, 1);
    spawned[0].stderr.emit(
      'data',
      Buffer.from(
        'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\n',
        'utf8'
      )
    );
    spawned[0].finishExit(1);

    const duringCooldown = engine.getStatus();
    assert.equal(duringCooldown.errorCode, '', 'first transient EOF must not surface error yet');
    assert.equal(duringCooldown.lastError, '');
    assert.equal(duringCooldown.starting, true, 'status stays starting during silent retry cooldown');
    assert.equal(duringCooldown.standby, false);

    // Concurrent request in another pane during cooldown shares the scheduled retry without double-spawning
    const req1b = engine.suggestWithMeta({
      fingerprint: 'fp-eof-1b',
      conversationId: UUID_B,
      lastUser: 'status?',
      lastAssistant: 'Build succeeded with zero warnings.'
    });
    assert.equal(spawned.length, 1);

    assert.equal(await waitFor(() => spawned.length >= 2), true, 'retry worker should spawn after cooldown');
    warmWorker(spawned[1], UUID_A);
    spawned[1].emitStdout({
      event: 'result',
      conversation_id: UUID_A,
      result: { status: 'OK', response: '先看下 Release Notes 草稿' }
    });
    spawned[1].emitStdout({
      event: 'result',
      conversation_id: UUID_A,
      result: { status: 'OK', response: '运行一下本地 doctor' }
    });
    assert.deepEqual(await req1, { completed: true, suggestion: '先看下 Release Notes 草稿' });
    assert.deepEqual(await req1b, { completed: true, suggestion: '运行一下本地 doctor' });
    assert.equal(engine.getStatus().warmed, true);

    // Case 2: Warmup result ERROR with EOF twice -> retries once, then surfaces worker_error and flushes queue
    engine.stop({ wantRestart: false });
    spawned[1].finishExit(0);
    const req2 = engine.suggestWithMeta({
      fingerprint: 'fp-eof-2',
      conversationId: UUID_C,
      lastUser: 'next',
      lastAssistant: 'Ready for the next deployment step.'
    });
    assert.equal(spawned.length, 3);
    spawned[2].emitStdout({ event: 'init', conversation_id: UUID_B, init: { permission_mode: 'strict' } });
    spawned[2].emitStdout({
      event: 'result',
      conversation_id: UUID_B,
      result: { status: 'ERROR', error: 'Eligibility check failed: EOF' }
    });
    spawned[2].finishExit(1);
    assert.equal(engine.getStatus().errorCode, '', 'warmup EOF first failure should silently retry');
    assert.equal(engine.getStatus().starting, true);

    assert.equal(await waitFor(() => spawned.length >= 4), true);
    spawned[3].stderr.emit('data', Buffer.from('Eligibility check failed: EOF\n', 'utf8'));
    spawned[3].finishExit(1);

    assert.deepEqual(await req2, { completed: false, suggestion: '' });
    const afterExhausted = engine.getStatus();
    assert.equal(afterExhausted.errorCode, 'worker_error');
    assert.match(afterExhausted.lastError, /Eligibility check failed: EOF/);
    assert.equal(afterExhausted.starting, false);

    // Must not schedule another automatic retry after budget is exhausted
    await wait(12);
    assert.equal(spawned.length, 4);
  } finally {
    engine.stop({ terminateAll: true });
    for (const c of spawned) {
      if (c.exitCode === null) c.finishExit(0);
    }
  }
});

test('Windows worker retirement avoids TerminateProcess orphan leaks and uses process-tree kill for timeouts, disallowed tools, terminateAll, and cleaner timeouts', async () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-win-tree-'));
  try {
    // 1) Normal turn rotation on Windows: ends stdin cleanly, lets agy exit with code 0 without invoking taskkill or child.kill
    const treeKills1 = [];
    const spawned1 = [];
    let fakeNow = 10000;
    const eng1 = createPromptSuggestionEngine({
      platform: 'win32',
      tmpDir: baseTmp,
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 8100 + spawned1.length });
        spawned1.push(c);
        return c;
      },
      winTreeKillImpl: (pid, opts) => {
        treeKills1.push({ pid, sync: Boolean(opts?.sync) });
        return true;
      },
      execFileImpl: async (_bin, _args, opts) => {
        assert.equal(opts.shell, false);
        return { stdout: 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n' };
      },
      cleanConversationImpl: () => true,
      maxTurnsPerWorker: 1,
      stopKillTimeoutMs: 20,
      restartGraceMs: 4,
      now: () => fakeNow
    });

    // Verify listModels uses injected now() & platform
    const m1 = await eng1.listModels();
    assert.equal(m1.fetched, true);
    assert.equal(m1.cached, false);
    fakeNow += 1000;
    const m2 = await eng1.listModels();
    assert.equal(m2.cached, true);

    const pTurn = eng1.suggestWithMeta({
      fingerprint: 'fp-win-rot',
      conversationId: 'c-win-1',
      lastUser: 'hello',
      lastAssistant: 'done'
    });
    warmWorker(spawned1[0], UUID_A);
    spawned1[0].emitStdout({ event: 'result', conversation_id: UUID_A, result: { status: 'OK', response: 'Next step' } });
    assert.deepEqual(await pTurn, { completed: true, suggestion: 'Next step' });
    assert.equal(spawned1[0].stdin.ended, true);
    assert.deepEqual(spawned1[0].signals, [], 'routine rotation on Windows must not call child.kill(SIGTERM)');
    assert.deepEqual(treeKills1, [], 'graceful Windows exit must not need taskkill');
    spawned1[0].finishExit(0, null);
    assert.equal(await waitFor(() => spawned1.length === 2), true, 'replacement worker spawns after graceful Windows exit');

    // 2) Disallowed tool call on Windows -> immediate async process-tree kill (do not wait for stopKillTimeoutMs)
    warmWorker(spawned1[1], UUID_B);
    const pBad = eng1.suggestWithMeta({
      fingerprint: 'fp-win-tool',
      conversationId: 'c-win-2',
      lastUser: 'bad',
      lastAssistant: 'run shell'
    });
    spawned1[1].emitStdout({
      event: 'step_update',
      step_update: { conversation_id: UUID_B, step_type: 'tool', tool_name: 'run_command' }
    });
    assert.deepEqual(await pBad, { completed: false, suggestion: '' });
    assert.deepEqual(treeKills1, [{ pid: 8101, sync: false }], 'disallowed tool call on Windows must immediately tree-kill');
    spawned1[1].finishExit(1, null);

    // 3) stop({ terminateAll: true }) on Windows -> synchronous tree kill for both active and lingering workers + cleans .cmd temp settings dir
    const treeKills2 = [];
    const spawned2 = [];
    const eng2 = createPromptSuggestionEngine({
      platform: 'win32',
      tmpDir: baseTmp,
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\agy.cmd',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 8200 + spawned2.length });
        spawned2.push(c);
        return c;
      },
      winTreeKillImpl: (pid, opts) => {
        treeKills2.push({ pid, sync: Boolean(opts?.sync) });
        return true;
      },
      stopKillTimeoutMs: 500
    });
    eng2.syncState({ eagerStart: true });
    assert.equal(spawned2.length, 1);
    const cmdArg = spawned2[0].args[spawned2[0].args.indexOf('--settings') + 1];
    const settingsDir = path.dirname(cmdArg.replace(/^"|"$/g, ''));
    assert.equal(fs.existsSync(settingsDir), true);

    // Put worker 0 into graceful stopping state, then force terminateAll (simulating daemon exit)
    eng2.stop({ wantRestart: false });
    assert.deepEqual(treeKills2, []);
    eng2.stop({ terminateAll: true });
    assert.deepEqual(treeKills2, [{ pid: 8200, sync: true }], 'terminateAll on Windows must synchronously tree-kill lingering worker');
    assert.equal(fs.existsSync(settingsDir), false, 'sync terminateAll must clean up temp settings dir even if exit event never fires');
    spawned2[0].finishExit(1, null);

    // 4) Fallback to child.kill(SIGKILL) when winTreeKillImpl fails OR stdin is already destroyed
    const spawned3 = [];
    const eng3 = createPromptSuggestionEngine({
      platform: 'win32',
      getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
      resolveBin: () => 'C:\\Users\\demo\\agy.exe',
      spawnImpl: (bin, args, opts) => {
        const c = createMockChild(bin, args, opts, { pid: 8300 });
        spawned3.push(c);
        return c;
      },
      winTreeKillImpl: () => false,
      stopKillTimeoutMs: 500
    });
    eng3.syncState({ eagerStart: true });
    spawned3[0].stdin.destroyed = true;
    eng3.stop();
    assert.deepEqual(spawned3[0].signals, ['SIGKILL'], 'destroyed stdin + failed tree kill must immediately fall back to SIGKILL');
    spawned3[0].finishExit(1, null);

    // 5) cleanAgyConversation timeout on Windows -> calls winTreeKillImpl first, falls back to SIGKILL when false
    await Promise.all([
      (async () => {
        const cleanerTreeKills = [];
        const cleaners = [];
        assert.equal(
          cleanAgyConversation('C:\\Users\\demo\\agy.cmd', UUID_A, {
            platform: 'win32',
            timeoutMs: 10,
            spawnImpl: (bin, args, opts) => {
              const c = createMockChild(bin, args, opts, { pid: 8400 });
              cleaners.push(c);
              return c;
            },
            winTreeKillImpl: (pid, opts) => {
              cleanerTreeKills.push({ pid, sync: Boolean(opts?.sync) });
              return true;
            }
          }),
          true
        );
        assert.equal(await waitFor(() => cleanerTreeKills.length === 1), true);
        assert.deepEqual(cleanerTreeKills, [{ pid: 8400, sync: false }]);
        assert.deepEqual(cleaners[0].signals, []);
        cleaners[0].finishExit(1, null);
      })(),
      (async () => {
        const cleanersFallback = [];
        assert.equal(
          cleanAgyConversation('C:\\Users\\demo\\agy.cmd', UUID_B, {
            platform: 'win32',
            timeoutMs: 10,
            spawnImpl: (bin, args, opts) => {
              const c = createMockChild(bin, args, opts, { pid: 8401 });
              cleanersFallback.push(c);
              return c;
            },
            winTreeKillImpl: () => false
          }),
          true
        );
        assert.equal(await waitFor(() => cleanersFallback[0].signals.includes('SIGKILL')), true);
        assert.deepEqual(cleanersFallback[0].signals, ['SIGKILL']);
        cleanersFallback[0].finishExit(1, null);
      })()
    ]);
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('formatShellCommand quotes spaced Windows .cmd paths across all 4 call sites while preserving plain paths', async (t) => {
  const spacedBin = 'C:\\Users\\John Doe\\AppData\\Local\\agy\\bin\\agy.cmd';
  const quoted = `"${spacedBin}"`;
  assert.equal(formatShellCommand('C:\\Users\\demo\\agy.cmd', true), 'C:\\Users\\demo\\agy.cmd');
  assert.equal(formatShellCommand(spacedBin, true), quoted);
  assert.equal(formatShellCommand(spacedBin, false), spacedBin);

  const seen = [];
  cleanAgyConversation(spacedBin, UUID_A, {
    platform: 'win32',
    spawnImpl: (bin, args, opts) => { seen.push(['clean', bin, opts.shell]); return createMockChild(bin, args, opts); }
  });

  const { DatabaseSync, conversationsDir, now, writeDb } = await orphanDbFixture(t);
  writeDb(UUID_A);
  await cleanOrphanedPromptSuggestDbs({
    conversationsDir,
    getDatabaseSync: () => DatabaseSync,
    agyBin: spacedBin,
    platform: 'win32',
    now,
    execFileImpl: async (bin, args, opts) => {
      seen.push(['orphan', bin, opts.shell]);
      for (const cid of args.slice(3)) fs.rmSync(path.join(conversationsDir, `${cid}.db`), { force: true });
      return { stdout: '', stderr: '' };
    }
  });

  let worker;
  const engine = createPromptSuggestionEngine({
    platform: 'win32',
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => spacedBin,
    spawnImpl: (bin, args, opts) => { seen.push(['worker', bin, opts.shell]); return (worker = createMockChild(bin, args, opts)); },
    execFileImpl: async (bin, _args, opts) => { seen.push(['models', bin, opts.shell]); return { stdout: 'Gemini 4 Flash\n  - gemini-4-flash (Gemini 4 Flash)\n', stderr: '' }; }
  });
  try {
    engine.syncState({ eagerStart: true });
    await engine.listModels({ force: true });
  } finally {
    engine.stop();
    worker?.finishExit(0, null);
  }
  assert.deepEqual(seen, [
    ['clean', quoted, true],
    ['orphan', quoted, true],
    ['worker', quoted, true],
    ['models', quoted, true]
  ]);
});

test('cleanOrphanedPromptSuggestDbs isolates single-file URI open errors across Node 22.14+ and supports isCancelled', async (t) => {
  const { DatabaseSync, conversationsDir, now, writeDb } = await orphanDbFixture(t);
  const badCid = '00000000-1111-4111-8111-000000000001';
  const goodCid1 = '00000000-1111-4111-8111-000000000002';
  const goodCid2 = '00000000-1111-4111-8111-000000000003';
  for (const cid of [badCid, goodCid1, goodCid2]) writeDb(cid, undefined, { wal: true, walCheckpointed: true });

  const openedUris = [];
  class SingleBadFileDb {
    constructor(location, options) {
      const loc = String(location);
      this.tempDir = '';
      if (loc.startsWith('file::memory:')) { this.db = new DatabaseSync(':memory:'); return; }
      if (loc.startsWith('file:')) {
        openedUris.push(loc);
        if (loc.includes(badCid)) throw new Error('simulated single-file error');
        try {
          this.db = new DatabaseSync(loc, options);
        } catch {
          const realPath = fileURLToPath(loc.split('?')[0]);
          this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-uri-sim-'));
          const copyPath = path.join(this.tempDir, 'sim.db');
          fs.copyFileSync(realPath, copyPath);
          this.db = new DatabaseSync(copyPath, options);
        }
        return;
      }
      this.db = new DatabaseSync(location, options);
    }
    prepare(sql) { return this.db.prepare(sql); }
    close() {
      try { this.db.close(); } finally {
        if (this.tempDir) try { fs.rmSync(this.tempDir, { recursive: true, force: true }); } catch {}
      }
    }
  }
  let copyCount = 0;
  const fsSpy = { ...fs, copyFileSync(...args) { copyCount += 1; return fs.copyFileSync(...args); } };
  const res = await cleanOrphanedPromptSuggestDbs({ conversationsDir, getDatabaseSync: () => SingleBadFileDb, fsImpl: fsSpy, yieldEvery: 1, now });
  assert.deepEqual({ scanned: res.scanned, cleaned: res.cleaned, skipped: res.skipped }, { scanned: 3, cleaned: 2, skipped: 1 });
  assert.equal(copyCount, 0);
  for (const cid of [badCid, goodCid1, goodCid2]) {
    assert.ok(openedUris.some((u) => u.includes(cid) && u.endsWith('?immutable=1')));
  }

  writeDb(goodCid1, undefined, { wal: true, walCheckpointed: true });
  writeDb(goodCid2, undefined, { wal: true, walCheckpointed: true });
  let checks = 0;
  const cancelled = await cleanOrphanedPromptSuggestDbs({ conversationsDir, getDatabaseSync: () => DatabaseSync, yieldEvery: 1, isCancelled: () => ++checks > 1, now });
  assert.equal(cancelled.scanned, 1);
  assert.equal(cancelled.cleaned, 0);
});

test('prompt-suggest worker stdout preserves multi-byte UTF-8 characters split across chunks', async () => {
  let child;
  const engine = createPromptSuggestionEngine({
    platform: 'linux',
    getConfig: () => ({ enabled: true, modules: { promptSuggestions: true } }),
    resolveBin: () => '/usr/local/bin/agy',
    spawnImpl: (bin, args, opts) => (child = createMockChild(bin, args, opts))
  });
  try {
    engine.syncState({ eagerStart: true });
    warmWorker(child);
    const reqP = engine.suggestWithMeta({ fingerprint: 'fp-utf8', conversationId: UUID_A, lastUser: '請檢查效能', lastAssistant: '已完成修復' });
    assert.equal(await waitFor(() => child.written.length >= 2), true);
    const payload = Buffer.from(JSON.stringify({ event: 'result', result: { response: '繼續補充單元測試' } }) + '\n', 'utf8');
    const splitAt = payload.indexOf(0xe5) + 1;
    assert.ok(splitAt > 1);
    child.stdout.emit('data', payload.subarray(0, splitAt));
    child.stdout.emit('data', payload.subarray(splitAt));
    const out = await reqP;
    assert.equal(out.completed, true);
    assert.equal(out.suggestion, '繼續補充單元測試');
    assert.ok(!out.suggestion.includes('\ufffd'));
  } finally {
    engine.stop();
    child?.finishExit(0, null);
  }
});
