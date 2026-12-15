/**
 * core/daemon/cdp-relaunch.mjs — M2 Cold-Start Opt-In CDP Relay for Antigravity 2.33.0+
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import {
  NON_HOST_CMD_RE,
  isPidAlive,
  parsePosixEtimeSeconds,
  readPortFromFile,
  stripUtf8Bom
} from '../shared.mjs';

function defaultExecFileAsync(bin, args, options = {}) {
  return new Promise((resolve) => {
    try {
      execFile(
        bin,
        args,
        Object.assign({ encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, options),
        (error, stdout, stderr) => {
          const status = error ? (typeof error.code === 'number' ? error.code : null) : 0;
          resolve({
            status,
            stdout: typeof stdout === 'string' ? stdout : stdout ? String(stdout) : '',
            stderr: typeof stderr === 'string' ? stderr : stderr ? String(stderr) : '',
            error: error || null
          });
        }
      );
    } catch (error) {
      resolve({ status: null, stdout: '', stderr: '', error });
    }
  });
}

function defaultSleepAsync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, Math.round(ms));
    t.unref?.();
  });
}

export const CDP_RELAUNCH_GUARD_FILE = path.join(os.tmpdir(), 'ag-codex-cdp-relaunch-guard.json');

function readJsonGuardSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(stripUtf8Bom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return {};
  }
}

export function evaluateColdStartDecision({
  proc,
  hasActivePort = false,
  hasActiveWal = false,
  guard = {},
  nowMs = Date.now(),
  isIgnored = false
}) {
  if (!proc || proc.hasCdpFlag || isIgnored || hasActivePort) {
    return { action: 'skip', reason: 'already-ready-or-ignored' };
  }
  const maxWindowSec = proc.hasUpdatedFlag ? 25 : 12;
  if (!Number.isFinite(proc.elapsedSec) || proc.elapsedSec > maxWindowSec) {
    return { action: 'exempt', reason: 'uptime-exceeded', maxWindowSec };
  }
  if (hasActiveWal) {
    return { action: 'exempt', reason: 'active-wal-write' };
  }
  const handledPids = Array.isArray(guard.handledPids) ? guard.handledPids.map((n) => Number(n)).filter(Boolean) : [];
  const lastAt = Number(guard.lastRelaunchAtMs) || 0;
  const lastAttachedAt = Number(guard.lastAttachedAtMs) || 0;
  const prevRelaunchSucceeded = lastAt > 0 && lastAttachedAt >= lastAt;
  const cooldownMs = prevRelaunchSucceeded ? 3000 : 60000;
  if (handledPids.includes(proc.pid) || (lastAt > 0 && nowMs - lastAt < cooldownMs)) {
    return { action: 'exempt', reason: 'cooldown-active', deltaMs: nowMs - lastAt, cooldownMs };
  }
  return { action: 'relaunch', reason: proc.hasUpdatedFlag ? 'cold-start-post-update' : 'cold-start-unflagged' };
}

export function isActiveWalForProcess(
  conversationsDir,
  { windowSec = 15, procElapsedSec = Infinity, nowMs = Date.now() } = {}
) {
  if (!conversationsDir) return false;
  // A brand-new cold-starting process (< 4s) cannot already be mid-LLM-generation;
  // any recent .db-wal mtime comes from the previous Antigravity instance flushing on quit.
  if (Number.isFinite(procElapsedSec) && procElapsedSec < 4) return false;
  const windowMs = windowSec * 1000;
  const procStartMs = Number.isFinite(procElapsedSec) ? nowMs - procElapsedSec * 1000 : 0;
  try {
    if (!fs.existsSync(conversationsDir)) return false;
    for (const name of fs.readdirSync(conversationsDir)) {
      if (!name.endsWith('.db-wal')) continue;
      const st = fs.statSync(path.join(conversationsDir, name), { throwIfNoEntry: false });
      if (!st || st.size <= 4096 || nowMs - st.mtimeMs >= windowMs) continue;
      if (procStartMs > 0 && st.mtimeMs <= procStartMs + 2500) continue;
      return true;
    }
  } catch {}
  return false;
}

export function createCdpRelaunchController(options = {}) {
  const {
    platform = process.platform,
    execFileAsyncImpl = defaultExecFileAsync,
    spawnImpl = spawn,
    isPidAliveImpl = isPidAlive,
    readPortFromFileImpl = readPortFromFile,
    sleepAsyncImpl = defaultSleepAsync,
    nowMsImpl = () => Date.now(),
    guardFile = CDP_RELAUNCH_GUARD_FILE,
    idleProbeIntervalMs = 5000,
    transientSkipTtlMs = 4000
  } = options || {};

  const effectiveIdleIntervalMs =
    Number.isFinite(idleProbeIntervalMs) && idleProbeIntervalMs >= 0 ? idleProbeIntervalMs : 5000;
  const effectiveTransientTtlMs =
    Number.isFinite(transientSkipTtlMs) && transientSkipTtlMs > 0 ? transientSkipTtlMs : 4000;

  const ignoredUnflaggedHostPids = new Set();
  const exemptedHostPidByChannel = new Map();
  const knownNonHostPids = new Set();
  const transientSkipPids = new Map();
  let isCdpRelaunching = false;
  let probeInFlight = false;
  let lastIdleProbeAtMs = 0;

  function pruneStalePids(nowMs = nowMsImpl()) {
    for (const pid of Array.from(ignoredUnflaggedHostPids)) {
      if (!isPidAliveImpl(pid)) ignoredUnflaggedHostPids.delete(pid);
    }
    for (const [ch, pid] of Array.from(exemptedHostPidByChannel.entries())) {
      if (!isPidAliveImpl(pid)) exemptedHostPidByChannel.delete(ch);
    }
    for (const pid of Array.from(knownNonHostPids)) {
      if (!isPidAliveImpl(pid)) knownNonHostPids.delete(pid);
    }
    for (const [pid, expiresAt] of Array.from(transientSkipPids.entries())) {
      if (nowMs >= expiresAt || !isPidAliveImpl(pid)) transientSkipPids.delete(pid);
    }
  }

  function getChannelsToProbe(channelMode = 'auto', endpoints = [], reachableChannels = null) {
    const allowStable = channelMode !== 'insiders';
    const allowInsiders = channelMode !== 'stable';
    const isChannelReachable = (ch, ep) =>
      reachableChannels instanceof Set ? reachableChannels.has(ch) : Boolean(ep && readPortFromFileImpl(ep.portFile));

    const stableEp = endpoints.find((ep) => ep.channel === 'stable');
    const insidersEp = endpoints.find((ep) => ep.channel === 'insiders');
    const stableExemptPid = exemptedHostPidByChannel.get('stable');
    const insidersExemptPid = exemptedHostPidByChannel.get('insiders');

    const channels = new Set();
    if (
      allowStable &&
      (!stableEp || stableEp.channelInstalled !== false) &&
      !isChannelReachable('stable', stableEp) &&
      !(stableExemptPid && isPidAliveImpl(stableExemptPid))
    ) {
      channels.add('stable');
    }
    const insidersEligible =
      channelMode === 'insiders'
        ? !insidersEp || insidersEp.channelInstalled !== false
        : Boolean(insidersEp && insidersEp.channelInstalled);
    if (
      allowInsiders &&
      insidersEligible &&
      !isChannelReachable('insiders', insidersEp) &&
      !(insidersExemptPid && isPidAliveImpl(insidersExemptPid))
    ) {
      channels.add('insiders');
    }
    return channels;
  }

  async function probeRunningHostProcesses(channelMode = 'auto', endpoints = [], reachableChannels = null) {
    const channelsToProbe = getChannelsToProbe(channelMode, endpoints, reachableChannels);
    if (channelsToProbe.size === 0) return [];
    const nowMs = nowMsImpl();

    if (platform === 'darwin') {
      const res = await execFileAsyncImpl('ps', ['-axo', 'pid=,etime=,command='], {
        encoding: 'utf8',
        timeout: 2500
      });
      if (res.status !== 0 || !res.stdout) return [];
      const found = [];
      for (const line of String(res.stdout).split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        const etimeRaw = m[2];
        const cmd = m[3];
        if (!pid || NON_HOST_CMD_RE.test(cmd) || /Helper(?:\s|\.|\/)/i.test(cmd)) continue;
        const appMatch = cmd.match(
          /^(\S.*?\/Antigravity(?:\s-\sInsiders)?\.app)\/Contents\/MacOS\/(Antigravity(?:\s-\sInsiders)?)(?:\s|$)/
        );
        if (!appMatch) continue;
        const appPath = appMatch[1];
        const binName = appMatch[2];
        const ch = /Insiders/i.test(binName) ? 'insiders' : 'stable';
        if (!channelsToProbe.has(ch)) continue;
        found.push({
          pid,
          channel: ch,
          elapsedSec: parsePosixEtimeSeconds(etimeRaw),
          appPath,
          exePath: `${appPath}/Contents/MacOS/${binName}`,
          cmd,
          hasCdpFlag: /--remote-debugging-port(?:=|\s|$)/.test(cmd),
          hasUpdatedFlag: /--updated(?:\s|$)/.test(cmd)
        });
      }
      return found;
    }

    if (platform === 'win32') {
      const imageSpecs = [];
      if (channelsToProbe.has('stable')) imageSpecs.push({ channel: 'stable', img: 'Antigravity.exe' });
      if (channelsToProbe.has('insiders')) imageSpecs.push({ channel: 'insiders', img: 'Antigravity - Insiders.exe' });
      if (imageSpecs.length === 0) return [];

      const candidatePids = [];
      const tasklistResults = await Promise.all(
        imageSpecs.map(({ img }) =>
          execFileAsyncImpl('tasklist', ['/FI', `IMAGENAME eq ${img}`, '/FO', 'CSV', '/NH'], {
            windowsHide: true,
            encoding: 'utf8',
            timeout: 2500
          }).then((tl) => ({ img, tl }))
        )
      );
      for (const { img, tl } of tasklistResults) {
        if (tl.status === 0 && tl.stdout) {
          for (const row of String(tl.stdout).split(/\r?\n/)) {
            const cm = row.trim().match(/^"([^"]+)","(\d+)"/);
            if (cm && cm[1].toLowerCase() === img.toLowerCase()) {
              const p = parseInt(cm[2], 10);
              const skipUntil = transientSkipPids.get(p) || 0;
              if (p > 0 && !ignoredUnflaggedHostPids.has(p) && !knownNonHostPids.has(p) && nowMs >= skipUntil) {
                candidatePids.push(p);
              }
            }
          }
        }
      }
      if (candidatePids.length === 0) return [];

      const psCmd = [
        `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
        `$ErrorActionPreference = 'SilentlyContinue'`,
        `$now = [DateTime]::UtcNow`,
        `$procs = Get-CimInstance Win32_Process -Filter "Name = 'Antigravity.exe' OR Name = 'Antigravity - Insiders.exe'"`,
        `$hostOut = @(); $nonHostPids = @()`,
        `foreach ($p in $procs) {`,
        `  $pidVal = [int]$p.ProcessId`,
        `  $cmd = [string]$p.CommandLine`,
        `  if ($cmd -match '--type=|--crashpad|--utility-sub-type=|--import=|sidecar_sdk|--ms-enable-electron-run-as-node') { $nonHostPids += $pidVal; continue }`,
        `  $age = if ($p.CreationDate) { [Math]::Max(0, [int][Math]::Round(($now - ([DateTime]$p.CreationDate).ToUniversalTime()).TotalSeconds)) } else { 999999 }`,
        `  $hostOut += @{ pid = $pidVal; name = [string]$p.Name; exe = [string]$p.ExecutablePath; cmd = $cmd; elapsedSec = $age }`,
        `}`,
        `@{ hosts = $hostOut; nonHostPids = $nonHostPids } | ConvertTo-Json -Compress -Depth 4`
      ].join('\n');
      const cim = await execFileAsyncImpl(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
        { windowsHide: true, encoding: 'utf8', timeout: 5000 }
      );
      if (cim.status !== 0 || !cim.stdout || !cim.stdout.trim()) {
        for (const p of candidatePids) transientSkipPids.set(p, nowMs + effectiveTransientTtlMs);
        return [];
      }
      let parsedHosts = [];
      try {
        const payload = JSON.parse(stripUtf8Bom(cim.stdout.trim()));
        const nonHosts = Array.isArray(payload?.nonHostPids)
          ? payload.nonHostPids
          : payload?.nonHostPids
          ? [payload.nonHostPids]
          : [];
        for (const np of nonHosts) {
          const n = Number(np);
          if (n > 0) knownNonHostPids.add(n);
        }
        const rawHosts = payload?.hosts;
        parsedHosts = Array.isArray(rawHosts) ? rawHosts : rawHosts ? [rawHosts] : [];
      } catch {
        for (const p of candidatePids) transientSkipPids.set(p, nowMs + effectiveTransientTtlMs);
        return [];
      }
      const returnedHostPids = new Set();
      const matchedHosts = [];
      for (const item of parsedHosts) {
        const ch = /insiders/i.test(item.name || item.exe || '') ? 'insiders' : 'stable';
        const cmd = String(item.cmd || '');
        const hasCdpFlag = /--remote-debugging-port(?:=|\s|$)/i.test(cmd);
        const pidNum = Number(item.pid) || 0;
        const exePath = String(item.exe || '');
        if (hasCdpFlag && pidNum > 0) {
          knownNonHostPids.add(pidNum);
        } else if (pidNum > 0 && (!exePath || !channelsToProbe.has(ch))) {
          transientSkipPids.set(pidNum, nowMs + effectiveTransientTtlMs);
        }
        if (pidNum > 0 && exePath && channelsToProbe.has(ch)) {
          returnedHostPids.add(pidNum);
          matchedHosts.push({
            pid: pidNum,
            channel: ch,
            elapsedSec: Number.isFinite(Number(item.elapsedSec)) ? Number(item.elapsedSec) : Infinity,
            appPath: '',
            exePath,
            cmd,
            hasCdpFlag,
            hasUpdatedFlag: /--updated(?:\s|$)/i.test(cmd)
          });
        }
      }
      for (const p of candidatePids) {
        if (!returnedHostPids.has(p) && !knownNonHostPids.has(p)) {
          transientSkipPids.set(p, nowMs + effectiveTransientTtlMs);
        }
      }
      return matchedHosts;
    }

    if (platform === 'linux') {
      const res = await execFileAsyncImpl('ps', ['-axo', 'pid=,etime=,command='], {
        encoding: 'utf8',
        timeout: 2500
      });
      if (res.status !== 0 || !res.stdout) return [];
      const found = [];
      for (const line of String(res.stdout).split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        const etimeRaw = m[2];
        const cmd = m[3];
        if (!pid || NON_HOST_CMD_RE.test(cmd) || /daemon\.mjs|install\.mjs/i.test(cmd)) continue;
        const binMatch = cmd.match(/^(\/\S*\/antigravity(?:-insiders)?)(?:\s|$)/i);
        if (!binMatch) continue;
        const exePath = binMatch[1];
        const ch = /insiders/i.test(exePath) ? 'insiders' : 'stable';
        if (!channelsToProbe.has(ch)) continue;
        found.push({
          pid,
          channel: ch,
          elapsedSec: parsePosixEtimeSeconds(etimeRaw),
          appPath: '',
          exePath,
          cmd,
          hasCdpFlag: /--remote-debugging-port(?:=|\s|$)/.test(cmd),
          hasUpdatedFlag: /--updated(?:\s|$)/.test(cmd)
        });
      }
      return found;
    }

    return [];
  }

  function markCdpAttached(channel = 'stable') {
    try {
      const guard = readJsonGuardSafe(guardFile);
      const lastRelaunchAtMs = Number(guard.lastRelaunchAtMs) || 0;
      const lastAttachedAtMs = Number(guard.lastAttachedAtMs) || 0;
      if (lastRelaunchAtMs > 0 && lastAttachedAtMs < lastRelaunchAtMs) {
        const nextGuard = Object.assign({}, guard, {
          lastAttachedAtMs: nowMsImpl(),
          lastAttachedChannel: channel
        });
        fs.writeFileSync(guardFile, `${JSON.stringify(nextGuard, null, 2)}\n`, 'utf8');
      }
    } catch {}
  }

  async function runAutoRelaunchProbe({
    activeConfig,
    rootDir = '',
    reachableChannels = null,
    nowMs = nowMsImpl()
  }) {
    pruneStalePids(nowMs);
    if (getChannelsToProbe(activeConfig.channel, activeConfig.endpoints || [], reachableChannels).size === 0) {
      return false;
    }
    lastIdleProbeAtMs = nowMs;

    const hostProcs = await probeRunningHostProcesses(
      activeConfig.channel,
      activeConfig.endpoints || [],
      reachableChannels
    );
    if (hostProcs.length === 0) return false;

    for (const proc of hostProcs) {
      const ep = (activeConfig.endpoints || []).find((e) => e.channel === proc.channel) || activeConfig.endpoints?.[0];
      const hasActivePort =
        reachableChannels instanceof Set
          ? reachableChannels.has(proc.channel)
          : Boolean(ep && readPortFromFileImpl(ep.portFile));
      const hasActiveWal =
        !hasActivePort &&
        isActiveWalForProcess(ep?.conversationsDir, {
          windowSec: 15,
          procElapsedSec: proc.elapsedSec,
          nowMs: nowMsImpl()
        });
      const guard = readJsonGuardSafe(guardFile);
      const decision = evaluateColdStartDecision({
        proc,
        hasActivePort,
        hasActiveWal,
        guard,
        nowMs: nowMsImpl(),
        isIgnored: ignoredUnflaggedHostPids.has(proc.pid)
      });

      if (decision.action === 'skip') continue;
      if (decision.action === 'exempt') {
        ignoredUnflaggedHostPids.add(proc.pid);
        exemptedHostPidByChannel.set(proc.channel, proc.pid);
        if (decision.reason === 'uptime-exceeded') {
          const cliHint = rootDir ? path.join(rootDir, 'install.mjs') : 'install.mjs';
          console.log(
            `[Daemon] Detected running Antigravity (${proc.channel}, PID ${proc.pid}, uptime ${proc.elapsedSec}s) without --remote-debugging-port; skipping auto-relaunch to protect active session. Run \`node ${cliHint} relaunch\` when idle.`
          );
        } else if (decision.reason === 'active-wal-write') {
          console.log(`[Daemon] Skipped cold-start auto-relaunch for PID ${proc.pid}: active conversation WAL write within 15s.`);
        } else if (decision.reason === 'cooldown-active') {
          console.log(
            `[Daemon] Skipped cold-start auto-relaunch for PID ${proc.pid}: relaunch cooldown active (${Math.max(0, Math.round(((decision.cooldownMs || 60000) - (decision.deltaMs || 0)) / 1000))}s remaining).`
          );
        }
        continue;
      }

      isCdpRelaunching = true;
      try {
        ignoredUnflaggedHostPids.add(proc.pid);
        const handledPids = Array.isArray(guard.handledPids) ? guard.handledPids.map((n) => Number(n)).filter(Boolean) : [];
        const nextGuard = {
          lastRelaunchAtMs: nowMsImpl(),
          lastChannel: proc.channel,
          lastOldPid: proc.pid,
          reason: decision.reason,
          handledPids: Array.from(new Set([...handledPids.slice(-15), proc.pid]))
        };
        try {
          fs.writeFileSync(guardFile, `${JSON.stringify(nextGuard, null, 2)}\n`, 'utf8');
        } catch {}

        if (platform === 'win32') {
          const stopPs = [
            `$gp = Get-Process -Id ${proc.pid} -ErrorAction SilentlyContinue`,
            `if ($gp) { [void]$gp.CloseMainWindow(); if (-not $gp.WaitForExit(1800)) { Stop-Process -Id ${proc.pid} -Force -ErrorAction SilentlyContinue } }`
          ].join('; ');
          await execFileAsyncImpl('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', stopPs], {
            windowsHide: true,
            timeout: 4500
          });
        } else {
          try {
            process.kill(proc.pid, 'SIGTERM');
          } catch {}
        }

        for (let i = 0; i < 55; i++) {
          if (!isPidAliveImpl(proc.pid)) break;
          await sleepAsyncImpl(80);
        }
        if (isPidAliveImpl(proc.pid) && platform !== 'win32') {
          try {
            process.kill(proc.pid, 'SIGKILL');
          } catch {}
          for (let i = 0; i < 15 && isPidAliveImpl(proc.pid); i++) {
            await sleepAsyncImpl(60);
          }
        }
        await sleepAsyncImpl(180);

        if (platform === 'darwin' && proc.appPath) {
          await execFileAsyncImpl('/usr/bin/open', ['-a', proc.appPath, '--args', '--remote-debugging-port=0'], {
            timeout: 5000
          });
        } else if (proc.exePath) {
          const child = spawnImpl(proc.exePath, ['--remote-debugging-port=0'], {
            detached: true,
            stdio: 'ignore',
            windowsHide: false
          });
          child.unref?.();
        }

        console.log(
          `[Daemon] Cold-start auto-relaunched Antigravity (${proc.channel}, old PID ${proc.pid}, age ${proc.elapsedSec}s) with --remote-debugging-port=0.`
        );
        return true;
      } catch (err) {
        console.error(`[Daemon] Cold-start auto-relaunch error for PID ${proc.pid}:`, err?.message || err);
      } finally {
        isCdpRelaunching = false;
      }
    }
    return false;
  }

  async function maybeAutoRelaunchColdStartWithoutCdp({
    activeConfig,
    safeMode = false,
    runOnce = false,
    rootDir = '',
    reachableChannels = null,
    idleWatchersActive = false,
    forceProbe = false
  }) {
    if (
      safeMode ||
      runOnce ||
      isCdpRelaunching ||
      probeInFlight ||
      !activeConfig?.enabled ||
      activeConfig?.modules?.cdpAutoRelaunch === false
    ) {
      return false;
    }

    const nowMs = nowMsImpl();
    if (
      idleWatchersActive &&
      !forceProbe &&
      lastIdleProbeAtMs > 0 &&
      nowMs - lastIdleProbeAtMs < effectiveIdleIntervalMs
    ) {
      return false;
    }

    probeInFlight = true;
    try {
      return await runAutoRelaunchProbe({ activeConfig, rootDir, reachableChannels, nowMs });
    } finally {
      probeInFlight = false;
    }
  }

  return { maybeAutoRelaunchColdStartWithoutCdp, markCdpAttached };
}
