'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { buildSafeChildEnv } = require('../../security');
const { stripAnsi, sliceCommandOutput, formatWrappedCommandOutput, redactProjectRoot } = require('./output');

const MAX_FINISHED_JOBS = 20;
const MAX_RUNNING_JOBS = 10;
const MIN_DETACH_AFTER_MS = 100;
const MAX_DETACH_AFTER_MS = 25000;
const DEFAULT_DETACH_AFTER_MS = 10000;

function clampDetachAfterMs(val) {
  if (val === undefined || val === null) return DEFAULT_DETACH_AFTER_MS;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DETACH_AFTER_MS;
  return Math.min(Math.max(MIN_DETACH_AFTER_MS, Math.floor(n)), MAX_DETACH_AFTER_MS);
}

function sleepAbortable(ms, signal) {
  const delay = Math.max(0, Number(ms) || 0);
  if (signal && signal.aborted) return Promise.resolve(false);
  if (delay <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(false);
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve(true);
    }, delay);
    // Deliberately ref'd: this timer resolves an awaited Promise (e.g. batch
    // sub-call pacing via waitForBatchSubcallSlot). Calling timer.unref()
    // here lets Node 18/20/22 drain the event loop and cancel the awaiting
    // test/tool with "Promise resolution is still pending but the event loop
    // has already resolved" (cancelledByParent) in CI.
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function formatDurationMs(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function createProcessRunner({
  pathGuard,
  getProjectRoot,
  isSkipJail = () => false,
  loadPresets,
  redactSecrets = (s) => String(s ?? ''),
  onLog = () => {},
  onJobsChanged,
  onJobActivity = null,
  resolveActiveProfile,
  getCliRunner = () => null
}) {
  const jobs = new Map();
  let jobSeq = 0;

  const SHELL_DEDUP_COOLDOWN_MS = 8000;
  const SHELL_DEDUP_MAX = 100;
  const activeShellRuns = new Map();
  const recentCompletedShellRuns = new Map();
  let shellRunSeq = 0;

  function pruneCompletedShellRuns() {
    const now = Date.now();
    for (const [k, v] of recentCompletedShellRuns.entries()) {
      if (now - v.ts > SHELL_DEDUP_COOLDOWN_MS) recentCompletedShellRuns.delete(k);
    }
    while (recentCompletedShellRuns.size > SHELL_DEDUP_MAX) {
      const oldest = recentCompletedShellRuns.keys().next().value;
      if (oldest === undefined) break;
      recentCompletedShellRuns.delete(oldest);
    }
  }

  function recordCompletedShellRun(cmdNorm, exitCode, output, errorCode = '') {
    if (!cmdNorm) return;
    recentCompletedShellRuns.set(cmdNorm, { ts: Date.now(), exitCode, output, errorCode });
    pruneCompletedShellRuns();
  }

  function normalizeShellCmd(cmd) {
    return String(cmd || '').trim().replace(/\s+/g, ' ');
  }

  function formatDurationMs(ms) {
    const n = Math.max(0, Number(ms) || 0);
    return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
  }

  function releaseShellRun(runId) {
    if (runId != null) activeShellRuns.delete(runId);
  }

  function releaseShellRunByJobId(jobId) {
    if (!jobId) return;
    for (const [k, entry] of activeShellRuns.entries()) {
      if (entry.jobId === jobId) activeShellRuns.delete(k);
    }
  }

  function canonKeyPath(p) {
    return process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || '');
  }

  function clearCommandDedupCache() {
    recentCompletedShellRuns.clear();
    const cr = getCliRunner();
    if (cr && typeof cr.clearCompletedCache === 'function') {
      cr.clearCompletedCache();
    }
  }

  function checkAndRegisterShellRun(cmdNorm, rawCmd, { force = false, allowCompletedCache = true } = {}) {
    const now = Date.now();
    pruneCompletedShellRuns();
    let latestAny = null;
    let latestSame = null;
    for (const entry of activeShellRuns.values()) {
      if (!latestAny || entry.startedAt > latestAny.startedAt) latestAny = entry;
      if (entry.cmdNorm === cmdNorm && (!latestSame || entry.startedAt > latestSame.startedAt)) latestSame = entry;
    }
    if (!force && latestSame) {
      if (!latestSame.jobId && typeof latestSame.promoteNow === 'function') {
        try { latestSame.promoteNow(); } catch {}
      }
      const elapsedMs = now - latestSame.startedAt;
      const partial = typeof latestSame.getPartialOutput === 'function' ? latestSame.getPartialOutput() : '';
      return {
        coalesced: true,
        running: true,
        jobId: latestSame.jobId,
        pid: latestSame.pid,
        elapsedMs,
        output: partial,
        overlapWarning: ''
      };
    }
    if (!force && allowCompletedCache) {
      const cached = recentCompletedShellRuns.get(cmdNorm);
      if (cached && (now - cached.ts) <= SHELL_DEDUP_COOLDOWN_MS) {
        return {
          coalesced: true,
          cached: true,
          ageMs: now - cached.ts,
          exitCode: cached.exitCode,
          output: cached.output,
          errorCode: cached.errorCode || '',
          overlapWarning: ''
        };
      }
    }
    if (latestAny && latestAny.cmdNorm !== cmdNorm) {
      const elapsed = now - latestAny.startedAt;
      if (elapsed < 500) {
        throw new Error(`Rate limited: another command ("${String(latestAny.rawCmd || '').slice(0, 60)}") started ${elapsed}ms ago and is still running. Wait ${500 - elapsed}ms before starting a new command.`);
      }
    }
    const runId = ++shellRunSeq;
    const entry = {
      runId,
      cmdNorm,
      rawCmd: String(rawCmd || ''),
      startedAt: now,
      pid: null,
      jobId: null,
      promoteNow: null,
      getPartialOutput: null
    };
    activeShellRuns.set(runId, entry);
    return { coalesced: false, runId, entry, overlapWarning: '' };
  }

  function notifyJobsChanged() {
    try { if (typeof onJobsChanged === 'function') onJobsChanged(); } catch {}
  }

  function notifyJobActivity() {
    try { if (typeof onJobActivity === 'function') onJobActivity(); } catch {}
  }

  function pruneFinishedJobs() {
    const prevSize = jobs.size;
    const finished = [...jobs.values()].filter(j => j.status !== 'running');
    if (finished.length <= MAX_FINISHED_JOBS) {
      notifyJobActivity();
      return;
    }
    for (const j of finished.slice(0, finished.length - MAX_FINISHED_JOBS)) {
      jobs.delete(j.id);
    }
    if (prevSize > 0 && jobs.size === 0) notifyJobsChanged();
    notifyJobActivity();
  }

  function killJob(job) {
    if (job && job.id) releaseShellRunByJobId(job.id);
    if (!job || !job.pid) return;
    if (process.platform === 'win32') {
      try {
        const tk = execFile('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }, (err) => {
          if (err) {
            try { process.kill(job.pid); } catch {}
          }
        });
        if (tk && typeof tk.unref === 'function') tk.unref();
        return;
      } catch {}
    }
    try { process.kill(-job.pid, 'SIGTERM'); } catch {
      try { process.kill(job.pid, 'SIGTERM'); } catch {}
    }
    setTimeout(() => {
      try { process.kill(-job.pid, 'SIGKILL'); } catch {
        try { process.kill(job.pid, 'SIGKILL'); } catch {}
      }
    }, 1500).unref();
  }

  async function resolveShellCommandAsync(command, shellOpt = 'auto') {
    const mode = shellOpt || 'auto';
    const projectRoot = getProjectRoot();
    if (mode === 'powershell') {
      const pwshBin = await findSystemBinaryAsync('pwsh', projectRoot);
      const file = pwshBin || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
      const script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;\n${command}`;
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      return {
        file,
        args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        windowsVerbatimArguments: false
      };
    }
    if (mode === 'cmd') {
      if (process.platform !== 'win32') throw new Error('shell="cmd" is only available on Windows');
      return { file: 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true };
    }
    if (mode === 'bash') {
      const bashBin = await findSystemBinaryAsync('bash', projectRoot);
      return { file: bashBin || 'bash', args: ['-c', command], windowsVerbatimArguments: false };
    }
    if (mode === 'sh') {
      if (process.platform === 'win32') {
        const shBin = await findSystemBinaryAsync('sh', projectRoot);
        if (!shBin) throw new Error('sh executable not found on PATH');
        return { file: shBin, args: ['-c', command], windowsVerbatimArguments: false };
      }
      return { file: '/bin/sh', args: ['-c', command], windowsVerbatimArguments: false };
    }
    // auto
    return process.platform === 'win32'
      ? { file: 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true }
      : { file: '/bin/sh', args: ['-c', command], windowsVerbatimArguments: false };
  }

  async function startJob(command, shellOpt = 'auto', { force = false } = {}) {
    let running = 0;
    for (const j of jobs.values()) { if (j.status === 'running') running++; }
    if (running >= MAX_RUNNING_JOBS) {
      throw new Error(`Too many concurrent background jobs (limit ${MAX_RUNNING_JOBS}); stop an existing job first`);
    }
    const normCmd = `${canonKeyPath(getProjectRoot())}::shell:${shellOpt || 'auto'}::${normalizeShellCmd(command)}`;
    const reg = checkAndRegisterShellRun(normCmd, command, { force, allowCompletedCache: false });
    if (reg.coalesced && reg.running) {
      return {
        id: reg.jobId,
        pid: reg.pid,
        command,
        coalesced: true,
        elapsedMs: reg.elapsedMs,
        overlapWarning: ''
      };
    }
    const { runId, entry: runEntry, overlapWarning } = reg;
    let spec;
    try {
      spec = await resolveShellCommandAsync(command, shellOpt);
    } catch (err) {
      releaseShellRun(runId);
      throw err;
    }
    const id = `job#${++jobSeq}`;
    const child = spawn(spec.file, spec.args, {
      cwd: getProjectRoot(),
      env: buildSafeChildEnv(),
      windowsHide: true,
      windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
      detached: process.platform !== 'win32'
    });
    runEntry.pid = child.pid;
    runEntry.jobId = id;
    const job = {
      id,
      command,
      pid: child.pid,
      startedAt: new Date(runEntry.startedAt).toISOString(),
      finishedAt: null,
      status: 'running',
      exitCode: null,
      log: '',
      overlapWarning
    };
    runEntry.getPartialOutput = () => job.log.trim();
    const push = d => { job.log += d.toString(); if (job.log.length > 200000) job.log = job.log.slice(-200000); };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    const hadJobs = jobs.size > 0;
    jobs.set(id, job);
    if (!hadJobs) notifyJobsChanged();
    notifyJobActivity();

    return await new Promise((resolve, reject) => {
      let settled = false;
      const settleOk = () => {
        if (settled) return;
        settled = true;
        resolve(job);
      };
      const timer = setTimeout(settleOk, 250);
      // Deliberately ref'd: resolves the awaited startJob() Promise when the
      // child stays alive; unref-ing it can drain the event loop mid-call.

      child.on('close', code => {
        releaseShellRun(runId);
        if (job.status === 'running') job.status = 'exited';
        if (!job.finishedAt) job.finishedAt = new Date().toISOString();
        job.exitCode = code;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (code !== 0) {
            jobs.delete(id);
            if (jobs.size === 0) notifyJobsChanged();
            const detail = redactSecrets(stripAnsi(job.log)).trim();
            return reject(new Error(`Command failed to start (exit ${code ?? -1})${detail ? ': ' + detail : ''}`));
          }
          pruneFinishedJobs();
          return resolve(job);
        }
        pruneFinishedJobs();
      });
      child.on('error', err => {
        releaseShellRun(runId);
        if (job.status === 'running') job.status = 'error';
        if (!job.finishedAt) job.finishedAt = new Date().toISOString();
        job.log += `\n${err.message}`;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          jobs.delete(id);
          if (jobs.size === 0) notifyJobsChanged();
          return reject(new Error(`Failed to start command: ${err.message}`));
        }
        pruneFinishedJobs();
      });
    });
  }

  function stopAllJobs() {
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        job.status = 'stopped';
        if (!job.finishedAt) job.finishedAt = new Date().toISOString();
        killJob(job);
      }
    }
  }

  function resetJobs() {
    const hadJobs = jobs.size > 0;
    for (const job of jobs.values()) {
      if (job.status === 'running') killJob(job);
    }
    jobs.clear();
    activeShellRuns.clear();
    jobSeq = 0;
    if (hadJobs) notifyJobsChanged();
  }

  function promoteChildToJob(child, label, initialOut, startedAtMs = Date.now()) {
    let running = 0;
    for (const j of jobs.values()) { if (j.status === 'running') running++; }
    if (running >= MAX_RUNNING_JOBS) return null;
    const hadJobs = jobs.size > 0;
    const id = `job#${++jobSeq}`;
    const job = {
      id,
      command: label,
      pid: child.pid,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: null,
      status: 'running',
      exitCode: null,
      log: initialOut.length > 200000 ? initialOut.slice(-200000) : initialOut
    };
    jobs.set(id, job);
    if (!hadJobs) notifyJobsChanged();
    notifyJobActivity();
    return job;
  }

  async function runCommand(command, timeoutMs = 120000, detachAfterMs = DEFAULT_DETACH_AFTER_MS, keepTimeoutAfterDetach = false, { signal = null, shell = 'auto', appendLiveOutput = null, onDetachedJob = null, force = false } = {}) {
    if (signal && signal.aborted) {
      throw new Error('Request aborted before command started');
    }
    const normCmd = `${canonKeyPath(getProjectRoot())}::shell:${shell || 'auto'}::${normalizeShellCmd(command)}`;
    const reg = checkAndRegisterShellRun(normCmd, command, { force });
    if (reg.coalesced) {
      return {
        coalesced: true,
        running: !!reg.running,
        cached: !!reg.cached,
        detached: !!reg.running,
        jobId: reg.jobId || null,
        pid: reg.pid || null,
        elapsedMs: reg.elapsedMs || 0,
        ageMs: reg.ageMs || 0,
        exitCode: reg.running ? null : reg.exitCode,
        output: reg.output || '',
        overlapWarning: ''
      };
    }
    const { runId, entry: runEntry, overlapWarning } = reg;
    let spec;
    try {
      spec = await resolveShellCommandAsync(command, shell);
    } catch (err) {
      releaseShellRun(runId);
      throw err;
    }
    return await new Promise((resolve) => {
      const child = spawn(spec.file, spec.args, {
        cwd: getProjectRoot(),
        env: buildSafeChildEnv(),
        windowsHide: true,
        windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
        detached: process.platform !== 'win32'
      });
      runEntry.pid = child.pid;
      let out = '';
      let settled = false;
      let detachedJob = null;
      let forceTimer = null;
      let detachTimer = null;
      let onAbort = null;
      runEntry.getPartialOutput = () => (detachedJob ? detachedJob.log : out).trim();
      runEntry.promoteNow = () => {
        if (detachedJob) return detachedJob;
        if (settled) return null;
        const job = promoteChildToJob(child, command, out, runEntry.startedAt);
        if (!job) return null;
        detachedJob = job;
        runEntry.jobId = job.id;
        if (typeof onDetachedJob === 'function') {
          try { onDetachedJob(job.id); } catch {}
        }
        if (typeof timer !== 'undefined' && timer && typeof timer.unref === 'function') timer.unref();
        return job;
      };
      const cleanupSignal = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
          onAbort = null;
        }
      };
      const done = (res, { keepTimer = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        if (!keepTimer) clearTimeout(timer);
        if (detachTimer) clearTimeout(detachTimer);
        if (forceTimer) clearTimeout(forceTimer);
        resolve({ ...res, overlapWarning });
      };
      const push = d => {
        const s = d.toString();
        if (typeof appendLiveOutput === 'function') {
          try { appendLiveOutput(s); } catch {}
        }
        if (detachedJob) {
          detachedJob.log += s;
          if (detachedJob.log.length > 200000) detachedJob.log = detachedJob.log.slice(-200000);
          return;
        }
        out += s;
        if (out.length > 300000) out = out.slice(-300000);
      };
      child.stdout.on('data', push);
      child.stderr.on('data', push);
      const timer = setTimeout(() => {
        releaseShellRun(runId);
        if (detachedJob) {
          if (detachedJob.status === 'running') {
            detachedJob.status = 'timed_out';
            if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
            detachedJob.log += '\n[timed out]';
            killJob(detachedJob);
            pruneFinishedJobs();
          }
          if (!settled) {
            done({ exitCode: -1, output: detachedJob.log.trim() });
          }
          return;
        }
        killJob({ pid: child.pid });
        out += '\n[timed out]';
        forceTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          done({ exitCode: -1, output: out.trim() });
        }, 2500);
        // Deliberately ref'd: this force-settle timer may be the only handle
        // keeping the awaited command Promise alive after the main timeout.
      }, timeoutMs);
      const effDetachMs = clampDetachAfterMs(detachAfterMs);
      if (effDetachMs > 0 && effDetachMs < timeoutMs) {
        detachTimer = setTimeout(() => {
          if (settled) return;
          const job = detachedJob || promoteChildToJob(child, command, out, runEntry.startedAt);
          if (!job) return;
          if (!detachedJob) {
            detachedJob = job;
            runEntry.jobId = job.id;
            if (typeof onDetachedJob === 'function') {
              try { onDetachedJob(job.id); } catch {}
            }
          }
          if (keepTimeoutAfterDetach && typeof timer.unref === 'function') timer.unref();
          const partial = (detachedJob ? detachedJob.log : out).trim();
          done({ exitCode: null, detached: true, jobId: job.id, pid: job.pid, output: partial }, { keepTimer: keepTimeoutAfterDetach });
        }, effDetachMs);
        // Deliberately ref'd: the detach timer resolves the awaited command Promise.
      }
      if (signal) {
        onAbort = () => {
          if (settled) return;
          const job = detachedJob || promoteChildToJob(child, command, out, runEntry.startedAt);
          if (job) {
            if (!detachedJob) {
              detachedJob = job;
              runEntry.jobId = job.id;
              if (typeof onDetachedJob === 'function') {
                try { onDetachedJob(job.id); } catch {}
              }
            }
            if (typeof timer.unref === 'function') timer.unref();
            onLog('warn', `Client disconnected mid-command — promoted PID ${child.pid} to ${job.id}`);
            const partial = (detachedJob ? detachedJob.log : out).trim();
            done({ exitCode: null, detached: true, aborted: true, jobId: job.id, pid: job.pid, output: partial }, { keepTimer: true });
          } else {
            releaseShellRun(runId);
            killJob({ pid: child.pid });
            onLog('warn', `Client disconnected mid-command and max background jobs reached — terminated PID ${child.pid}`);
            done({ exitCode: -1, aborted: true, output: (out + '\n[aborted: client disconnected]').trim() });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      child.on('close', code => {
        releaseShellRun(runId);
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'exited';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.exitCode = code;
          pruneFinishedJobs();
          if (settled) return;
          const finalOut = detachedJob.log.trim();
          recordCompletedShellRun(normCmd, code, finalOut);
          done({ exitCode: code, output: finalOut });
          return;
        }
        recordCompletedShellRun(normCmd, code, out.trim());
        done({ exitCode: code, output: out.trim() });
      });
      child.on('error', err => {
        releaseShellRun(runId);
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'error';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.log += `\n${err.message}`;
          pruneFinishedJobs();
          if (settled) return;
          done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
          return;
        }
        done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
      });
    });
  }

  async function isRegularFileAsync(p) {
    try {
      const st = await fs.promises.stat(p);
      return st.isFile();
    } catch {
      return false;
    }
  }

  async function resolveWin32PresetSpawn(file, pargs, projectRoot) {
    if (process.platform !== 'win32') {
      return { file, args: pargs, shell: false, windowsVerbatimArguments: false };
    }
    const normWin = (p) => path.resolve(p).toLowerCase();
    const blockedDirs = [];
    for (const d of [process.cwd(), projectRoot]) {
      if (!d) continue;
      try {
        blockedDirs.push(normWin(await fs.promises.realpath(path.resolve(d))));
      } catch {
        blockedDirs.push(normWin(path.resolve(d)));
      }
    }
    const isBlockedDir = (dir) => {
      const nd = normWin(dir);
      return blockedDirs.some(b => {
        if (nd === b) return true;
        const rootLen = path.parse(b).root.length;
        if (b.length <= rootLen) return false;
        return nd.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
      });
    };

    const hasPathSep = /[\\/]/.test(file) || /^[A-Za-z]:/.test(file);
    const ext = path.extname(file).toLowerCase();
    const extsToTry = ext ? [''] : ['.exe', '.com', '.cmd', '.bat'];
    let resolvedBin = '';

    if (hasPathSep) {
      const baseAbs = path.isAbsolute(file) ? file : path.resolve(projectRoot, file);
      for (const e of extsToTry) {
        const candidate = baseAbs + e;
        if (await isRegularFileAsync(candidate)) {
          resolvedBin = candidate;
          break;
        }
      }
    } else {
      const pathEnv = process.env.PATH || process.env.Path || '';
      const seenDirs = new Set();
      for (const rawEntry of pathEnv.split(path.delimiter)) {
        const entry = rawEntry.trim().replace(/^"|"$/g, '');
        if (!entry || !path.isAbsolute(entry)) continue;
        let dirReal;
        try { dirReal = await fs.promises.realpath(entry); } catch { continue; }
        const key = normWin(dirReal);
        if (seenDirs.has(key) || isBlockedDir(dirReal)) continue;
        seenDirs.add(key);
        for (const e of extsToTry) {
          const candidate = path.join(dirReal, file + e);
          if (!(await isRegularFileAsync(candidate))) continue;
          let binReal = candidate;
          try { binReal = await fs.promises.realpath(candidate); } catch {}
          if (isBlockedDir(path.dirname(binReal))) continue;
          resolvedBin = binReal;
          break;
        }
        if (resolvedBin) break;
      }
    }

    if (!resolvedBin) {
      return { file, args: pargs, shell: false, windowsVerbatimArguments: false };
    }

    const binExt = path.extname(resolvedBin).toLowerCase();
    if (binExt !== '.cmd' && binExt !== '.bat') {
      return { file: resolvedBin, args: pargs, shell: false, windowsVerbatimArguments: false };
    }

    const binBase = path.basename(resolvedBin).toLowerCase();
    if (binBase === 'npm.cmd' || binBase === 'npx.cmd') {
      const cliName = binBase === 'npx.cmd' ? 'npx-cli.js' : 'npm-cli.js';
      const cliJs = path.join(path.dirname(resolvedBin), 'node_modules', 'npm', 'bin', cliName);
      if (await isRegularFileAsync(cliJs)) {
        return { file: process.execPath, args: [cliJs, ...pargs], shell: false, windowsVerbatimArguments: false };
      }
    }

    if (/[\r\n\0&|<>^%!"]/.test(resolvedBin)) {
      throw new Error('Executable path contains characters not allowed for Windows .cmd shims');
    }
    for (const a of pargs) {
      if (/[\r\n\0&|<>^%!"]/.test(String(a))) {
        throw new Error('Preset argument contains characters not allowed for Windows .cmd shims');
      }
    }
    const quoteCmdArg = (s) => {
      const str = String(s);
      if (!str.length) return '""';
      return /[\s,;=\(\)]/.test(str) ? `"${str}"` : str;
    };
    const cmdLine = [quoteCmdArg(resolvedBin), ...pargs.map(quoteCmdArg)].join(' ');
    return {
      file: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      shell: false,
      windowsVerbatimArguments: true
    };
  }

  async function runPresetArgv(argv, timeoutMs = 120000, detachAfterMs = DEFAULT_DETACH_AFTER_MS, jobLabel = '', keepTimeoutAfterDetach = false, { signal = null, presetName = '', appendLiveOutput = null, onDetachedJob = null, cwd = null, force = false } = {}) {
    if (!Array.isArray(argv) || !argv.length) {
      throw new Error('Preset argv must be a non-empty array');
    }
    if (signal && signal.aborted) {
      throw new Error('Request aborted before preset started');
    }
    const projectRoot = getProjectRoot();
    const effCwd = cwd || projectRoot;
    const [rawFile, ...pargs] = argv;
    const rawCmd = jobLabel || argv.join(' ');
    const cmdNorm = `${canonKeyPath(projectRoot)}::cwd:${canonKeyPath(effCwd)}::${normalizeShellCmd(rawCmd)}`;
    const reg = checkAndRegisterShellRun(cmdNorm, rawCmd, { force });
    if (reg.coalesced) {
      return {
        coalesced: true,
        running: !!reg.running,
        cached: !!reg.cached,
        detached: !!reg.running,
        jobId: reg.jobId || null,
        pid: reg.pid || null,
        elapsedMs: reg.elapsedMs || 0,
        ageMs: reg.ageMs || 0,
        exitCode: reg.running ? null : reg.exitCode,
        output: reg.output || '',
        errorCode: reg.errorCode || '',
        overlapWarning: ''
      };
    }
    const { runId, entry: runEntry, overlapWarning } = reg;
    let spec;
    try {
      spec = await resolveWin32PresetSpawn(rawFile, pargs, effCwd);
    } catch (err) {
      releaseShellRun(runId);
      throw err;
    }
    return await new Promise((resolve) => {
      const child = spawn(spec.file, spec.args, {
        cwd: effCwd,
        env: buildSafeChildEnv(),
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
        detached: process.platform !== 'win32'
      });
      runEntry.pid = child.pid;
      let out = '';
      let settled = false;
      let detachedJob = null;
      let forceTimer = null;
      let detachTimer = null;
      let onAbort = null;
      runEntry.getPartialOutput = () => (detachedJob ? detachedJob.log : out).trim();
      runEntry.promoteNow = () => {
        if (detachedJob) return detachedJob;
        if (settled) return null;
        const job = promoteChildToJob(child, rawCmd, out, runEntry.startedAt);
        if (!job) return null;
        detachedJob = job;
        runEntry.jobId = job.id;
        if (typeof onDetachedJob === 'function') {
          try { onDetachedJob(job.id); } catch {}
        }
        if (typeof timer !== 'undefined' && timer && typeof timer.unref === 'function') timer.unref();
        return job;
      };
      const cleanupSignal = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
          onAbort = null;
        }
      };
      const done = (res, { keepTimer = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        if (!keepTimer) clearTimeout(timer);
        if (detachTimer) clearTimeout(detachTimer);
        if (forceTimer) clearTimeout(forceTimer);
        resolve({ ...res, overlapWarning });
      };
      const push = d => {
        const s = d.toString();
        if (typeof appendLiveOutput === 'function') {
          try { appendLiveOutput(s); } catch {}
        }
        if (detachedJob) {
          detachedJob.log += s;
          if (detachedJob.log.length > 200000) detachedJob.log = detachedJob.log.slice(-200000);
          return;
        }
        out += s;
        if (out.length > 300000) out = out.slice(-300000);
      };
      child.stdout.on('data', push);
      child.stderr.on('data', push);
      const timer = setTimeout(() => {
        releaseShellRun(runId);
        if (detachedJob) {
          if (detachedJob.status === 'running') {
            detachedJob.status = 'timed_out';
            if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
            detachedJob.log += '\n[timed out]';
            killJob(detachedJob);
            pruneFinishedJobs();
          }
          if (!settled) {
            done({ exitCode: -1, output: detachedJob.log.trim() });
          }
          return;
        }
        killJob({ pid: child.pid });
        out += '\n[timed out]';
        forceTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          done({ exitCode: -1, output: out.trim() });
        }, 2500);
        // Deliberately ref'd: this force-settle timer may be the only handle
        // keeping the awaited preset Promise alive after the main timeout.
      }, timeoutMs);
      const effDetachMs = clampDetachAfterMs(detachAfterMs);
      if (effDetachMs > 0 && effDetachMs < timeoutMs) {
        detachTimer = setTimeout(() => {
          if (settled) return;
          const job = detachedJob || promoteChildToJob(child, rawCmd, out, runEntry.startedAt);
          if (!job) return;
          if (!detachedJob) {
            detachedJob = job;
            runEntry.jobId = job.id;
            if (typeof onDetachedJob === 'function') {
              try { onDetachedJob(job.id); } catch {}
            }
          }
          if (keepTimeoutAfterDetach && typeof timer.unref === 'function') timer.unref();
          const partial = (detachedJob ? detachedJob.log : out).trim();
          done({ exitCode: null, detached: true, jobId: job.id, pid: job.pid, output: partial }, { keepTimer: keepTimeoutAfterDetach });
        }, effDetachMs);
        // Deliberately ref'd: the detach timer resolves the awaited preset Promise.
      }
      if (signal) {
        onAbort = () => {
          if (settled) return;
          const job = detachedJob || promoteChildToJob(child, rawCmd, out, runEntry.startedAt);
          if (job) {
            if (!detachedJob) {
              detachedJob = job;
              runEntry.jobId = job.id;
              if (typeof onDetachedJob === 'function') {
                try { onDetachedJob(job.id); } catch {}
              }
            }
            if (typeof timer.unref === 'function') timer.unref();
            onLog('warn', `Client disconnected mid-preset — promoted PID ${child.pid} to ${job.id}`);
            const partial = (detachedJob ? detachedJob.log : out).trim();
            done({ exitCode: null, detached: true, aborted: true, jobId: job.id, pid: job.pid, output: partial }, { keepTimer: true });
          } else {
            releaseShellRun(runId);
            killJob({ pid: child.pid });
            onLog('warn', `Client disconnected mid-preset and max background jobs reached — terminated PID ${child.pid}`);
            done({ exitCode: -1, aborted: true, output: (out + '\n[aborted: client disconnected]').trim() });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      child.on('close', code => {
        releaseShellRun(runId);
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'exited';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.exitCode = code;
          pruneFinishedJobs();
          if (settled) return;
          const finalOut = detachedJob.log.trim();
          recordCompletedShellRun(cmdNorm, code, finalOut);
          done({ exitCode: code, output: finalOut });
          return;
        }
        recordCompletedShellRun(cmdNorm, code, out.trim());
        done({ exitCode: code, output: out.trim() });
      });
      child.on('error', err => {
        releaseShellRun(runId);
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'error';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.log += `\n${err.message}`;
          pruneFinishedJobs();
          if (settled) return;
          done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
          return;
        }
        done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
      });
    });
  }

  function runPreset(presetName, timeoutMs = 120000, detachAfterMs = DEFAULT_DETACH_AFTER_MS, keepTimeoutAfterDetach = false, { signal = null, appendLiveOutput = null, onDetachedJob = null, force = false } = {}) {
    const presets = loadPresets();
    const names = Object.keys(presets);
    if (!names.length) throw new Error('No presets configured in ~/.easy-mcp/config.json');
    const argv = presets[presetName];
    if (!argv) throw new Error(`Unknown preset "${presetName}". Available presets: ${names.join(', ')}`);
    return runPresetArgv(argv, timeoutMs, detachAfterMs, `preset:${presetName} (${argv.join(' ')})`, keepTimeoutAfterDetach, { signal, presetName, appendLiveOutput, onDetachedJob, force });
  }

  function runGit(gitArgs, timeoutMs = 30000, cwd = getProjectRoot()) {
    const safeArgs = ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', ...gitArgs];
    const env = buildSafeChildEnv();
    const projectRoot = getProjectRoot();
    if (!isSkipJail()) env.GIT_CEILING_DIRECTORIES = path.dirname(pathGuard.realpathOrAncestor(projectRoot));
    return new Promise((resolve) => {
      execFile('git', safeArgs, { cwd, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') return resolve({ exitCode: -1, output: 'git not found on this machine', stdout: '' });
        resolve({
          exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
          output: ((stdout || '') + (stderr || '')).trim(),
          stdout: stdout || ''
        });
      });
    });
  }

  /**
   * Resolve a trusted system executable from PATH while explicitly excluding
   * CWD and projectRoot so a cloned repo cannot hijack `rg` or `git`.
   */
  async function findSystemBinaryAsync(binName, projectRoot) {
    const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    const blockedDirs = [];
    for (const d of [process.cwd(), projectRoot]) {
      if (!d) continue;
      try { blockedDirs.push(norm(await fs.promises.realpath(path.resolve(d)))); }
      catch { blockedDirs.push(norm(path.resolve(d))); }
    }
    const isBlocked = (dir) => {
      const nd = norm(dir);
      return blockedDirs.some(b => {
        if (nd === b) return true;
        const rootLen = path.parse(b).root.length;
        if (b.length <= rootLen) return false;
        return nd.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
      });
    };
    const pathEnv = process.env.PATH || process.env.Path || '';
    const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
    const seen = new Set();
    for (const rawEntry of pathEnv.split(path.delimiter)) {
      const entry = rawEntry.trim().replace(/^"|"$/g, '');
      if (!entry || !path.isAbsolute(entry)) continue;
      let dirReal;
      try { dirReal = await fs.promises.realpath(entry); } catch { continue; }
      const key = norm(dirReal);
      if (seen.has(key) || isBlocked(dirReal)) continue;
      seen.add(key);
      for (const ext of exts) {
        const cand = path.join(dirReal, binName + ext);
        if (!(await isRegularFileAsync(cand))) continue;
        let binReal = cand;
        try { binReal = await fs.promises.realpath(cand); } catch {}
        if (isBlocked(path.dirname(binReal))) continue;
        return binReal;
      }
    }
    return '';
  }


  async function resolveProfileBinary(rawPath, fallbackBin, profileLabel) {
    const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
    const bin = raw || fallbackBin;
    if (/[\r\n\0]/.test(bin)) {
      throw new Error(`Invalid executable path configured in ${profileLabel} profile`);
    }
    if (path.isAbsolute(bin)) {
      let st;
      try {
        st = await fs.promises.stat(bin);
      } catch {
        throw new Error(`Executable not found at "${bin}" — verify the executable path in ${profileLabel} profile settings.`);
      }
      if (!st.isFile()) {
        throw new Error(`Configured path "${bin}" is not a file — verify the executable path in ${profileLabel} profile settings.`);
      }
    }
    return bin;
  }


  async function runStructuredCommand(argv, { toolLabel, binName, profileLabel, settingKey, cwd = null, timeoutMs, detachAfterMs, maxOutputChars, force = false, metaExtra = {}, ctx } = {}) {
    const effTimeout = timeoutMs !== undefined ? Math.min(Math.max(1000, Number(timeoutMs) || 120000), 600000) : 120000;
    const effDetach = clampDetachAfterMs(detachAfterMs);
    const maxOut = maxOutputChars !== undefined ? Math.min(Math.max(2000, Number(maxOutputChars) || 20000), 60000) : 20000;
    const label = `${toolLabel} (${argv.join(' ')})`;
    const r = await runPresetArgv(argv, effTimeout, effDetach, label, false, {
      signal: ctx?.signal || null,
      appendLiveOutput: ctx?.appendLiveOutput || null,
      onDetachedJob: ctx?.onDetachedJob || null,
      cwd,
      force: !!force
    });
    if (r.exitCode === -1 && (r.errorCode === 'ENOENT' || /\bENOENT\b/i.test(String(r.output || '')))) {
      throw new Error(`Executable not found ("${binName}") — verify ${settingKey} in the ${profileLabel} profile settings.`);
    }
    const warnPrefix = r.overlapWarning ? `${r.overlapWarning}\n\n` : '';
    if (r.coalesced && r.running) {
      const prefix = r.jobId
        ? `[Coalesced: ${toolLabel} is already running as ${r.jobId} (pid ${r.pid}, started ${formatDurationMs(r.elapsedMs)} ago). Poll background_job(action: "status", id: "${r.jobId}") instead of re-running, or pass force: true.]\n\nPartial output so far:\n`
        : `[Coalesced: ${toolLabel} is already running (pid ${r.pid ?? 'unknown'}, started ${formatDurationMs(r.elapsedMs)} ago). Wait for it to finish or inspect background_job(action: "list"), or pass force: true.]\n\nPartial output so far:\n`;
      const text = formatWrappedCommandOutput(prefix, r.output, maxOut, '(no output yet)', redactSecrets);
      return { text, meta: { ...metaExtra, coalesced: true, detached: true, jobId: r.jobId, pid: r.pid } };
    }
    if (r.coalesced && r.cached) {
      const prefix = `[Deduplicated: ${toolLabel} finished ${r.ageMs}ms ago; pass force: true to re-run.]\nExit code: ${r.exitCode}\n\n`;
      const text = formatWrappedCommandOutput(prefix, r.output, maxOut, '(no output)', redactSecrets);
      return {
        text,
        meta: { ...metaExtra, coalesced: true, cached: true, exitCode: r.exitCode },
        isError: r.exitCode !== 0,
        error: r.exitCode !== 0 ? text : ''
      };
    }
    if (r.detached) {
      const prefix = `${warnPrefix}${toolLabel} is still running after ${effDetach} ms — detached to background job ${r.jobId} (pid ${r.pid}).\nUse background_job(action: "status", id: "${r.jobId}") to check progress or action: "stop" to terminate it.\n\nPartial output so far:\n`;
      const text = formatWrappedCommandOutput(prefix, r.output, maxOut, '(no output yet)', redactSecrets);
      return {
        text,
        meta: { ...metaExtra, detached: true, jobId: r.jobId, pid: r.pid }
      };
    }
    const text = formatWrappedCommandOutput(`${warnPrefix}Exit code: ${r.exitCode}\n\n`, r.output, maxOut, '(no output)', redactSecrets);
    return {
      text,
      meta: { ...metaExtra, exitCode: r.exitCode },
      isError: r.exitCode !== 0,
      error: r.exitCode !== 0 ? text : ''
    };
  }


  function getJobLog(id) {
    const job = jobs.get(String(id || ''));
    if (!job) return null;
    return {
      id: job.id,
      command: job.command,
      pid: job.pid ?? null,
      status: job.status,
      exitCode: job.exitCode ?? null,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt ?? null,
      log: redactSecrets(stripAnsi(job.log)).slice(-30000)
    };
  }

  return {
    jobs,
    getJobLog,
    pruneFinishedJobs,
    killJob,
    stopAllJobs,
    resetJobs,
    promoteChildToJob,
    clearCommandDedupCache,
    resolveShellCommandAsync,
    startJob,
    runCommand,
    isRegularFileAsync,
    resolveWin32PresetSpawn,
    runPresetArgv,
    runPreset,
    runGit,
    findSystemBinaryAsync,
    resolveProfileBinary,
    runStructuredCommand
  };
}

module.exports = {
  MAX_FINISHED_JOBS,
  MAX_RUNNING_JOBS,
  MIN_DETACH_AFTER_MS,
  MAX_DETACH_AFTER_MS,
  DEFAULT_DETACH_AFTER_MS,
  clampDetachAfterMs,
  sleepAbortable,
  formatDurationMs,
  createProcessRunner
};
