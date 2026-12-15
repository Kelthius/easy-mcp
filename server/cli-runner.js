'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { buildSafeChildEnv, parsePresetCommand } = require('./security');

const MAX_REPL_SESSIONS = 6;
const MAX_TURN_BUFFER_CHARS = 300000;
const MAX_BG_BUFFER_CHARS = 100000;
const MAX_TRANSCRIPT_CHARS = 100000;
const DUPLICATE_LAUNCH_WINDOW_MS = 2000;
const MIN_DETACH_AFTER_MS = 100;
const MAX_DETACH_AFTER_MS = 25000;
const DEFAULT_DETACH_AFTER_MS = 10000;

function clampDetachAfterMs(val) {
  if (val === undefined || val === null) return DEFAULT_DETACH_AFTER_MS;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DETACH_AFTER_MS;
  return Math.min(Math.max(MIN_DETACH_AFTER_MS, Math.floor(n)), MAX_DETACH_AFTER_MS);
}
const AUTO_PROMPT_RE = /(?:>>>|\.\.\.|>>|>|\$|#|sqlite>|irb[^>]*>|λ|In \[\d+\]:)[ \t]*$/;
const IDLE_REAPER_INTERVAL_MS = 30000;

function createCliRunner({
  getProjectRoot,
  resolveWin32PresetSpawn,
  promoteChildToJob,
  killJob,
  pruneFinishedJobs = () => {},
  redactSecrets = (s) => String(s ?? ''),
  stripAnsi = (s) => String(s ?? ''),
  sliceCommandOutput = (s) => String(s ?? ''),
  onLog = () => {},
  onReplStateChanged = () => {}
} = {}) {
  const ONESHOT_DEDUP_COOLDOWN_MS = 8000;
  const replSessions = new Map();
  const activeOneshotLaunches = new Map();
  const recentCompletedOneshot = new Map();

  function pruneCompletedOneshot() {
    const now = Date.now();
    for (const [k, v] of recentCompletedOneshot.entries()) {
      if (now - v.ts > ONESHOT_DEDUP_COOLDOWN_MS) recentCompletedOneshot.delete(k);
    }
    while (recentCompletedOneshot.size > 100) {
      const oldest = recentCompletedOneshot.keys().next().value;
      if (oldest === undefined) break;
      recentCompletedOneshot.delete(oldest);
    }
  }

  function clearCompletedCache() {
    recentCompletedOneshot.clear();
  }

  function acquireOneshotLaunchGuard(identifier, fullArgs, { force = false, input = null, projectRoot = '' } = {}) {
    const rootKey = process.platform === 'win32' ? String(projectRoot || '').toLowerCase() : String(projectRoot || '');
    const inputTag = (input !== undefined && input !== null)
      ? crypto.createHash('sha256').update(String(input)).digest('hex').slice(0, 16)
      : '';
    const dupKey = `${rootKey}::${String(identifier || '').toLowerCase()}::${JSON.stringify(fullArgs || [])}::in:${inputTag}`;
    const startedAt = Date.now();
    pruneCompletedOneshot();
    if (!force) {
      const existingLaunch = activeOneshotLaunches.get(dupKey);
      if (existingLaunch && (startedAt - existingLaunch.startedAt) < DUPLICATE_LAUNCH_WINDOW_MS) {
        throw new Error(`Duplicate launch of "${identifier}" with identical arguments is already running (started ${startedAt - existingLaunch.startedAt}ms ago). Pass force: true to bypass.`);
      }
      const cached = recentCompletedOneshot.get(dupKey);
      if (cached && (startedAt - cached.ts) <= ONESHOT_DEDUP_COOLDOWN_MS) {
        return {
          cached: true,
          ageMs: startedAt - cached.ts,
          result: cached.result,
          release: () => {},
          recordCompleted: () => {},
          startedAt
        };
      }
    }
    const launchRecord = { startedAt };
    activeOneshotLaunches.set(dupKey, launchRecord);
    const release = () => {
      if (activeOneshotLaunches.get(dupKey) === launchRecord) {
        activeOneshotLaunches.delete(dupKey);
      }
    };
    const recordCompleted = (result) => {
      recentCompletedOneshot.set(dupKey, { ts: Date.now(), result });
      pruneCompletedOneshot();
    };
    return { cached: false, release, recordCompleted, startedAt };
  }

  function sessionKeyOf(profileId, identifier) {
    return `${String(profileId || 'default').toLowerCase()}::${String(identifier || '').toLowerCase()}`;
  }

  function getUnbufferedEnv() {
    return {
      ...buildSafeChildEnv(),
      PYTHONUNBUFFERED: '1',
      NODE_NO_READLINE: '1',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      TERM: 'dumb'
    };
  }

  function compilePromptRegex(pattern) {
    const raw = String(pattern || '').trim();
    if (!raw) return null;
    try {
      return new RegExp(raw);
    } catch {
      return null;
    }
  }

  function matchesTrailingPrompt(text, promptRe) {
    if (!promptRe || !text) return false;
    const clean = stripAnsi(text).replace(/\r\n/g, '\n');
    const tail = clean.slice(-512);
    const lastNl = tail.lastIndexOf('\n');
    const lastLine = lastNl >= 0 ? tail.slice(lastNl + 1) : tail;
    if (lastLine && promptRe.test(lastLine)) return true;
    if (!lastLine) {
      const trimmed = tail.replace(/\n+$/, '');
      const prevNl = trimmed.lastIndexOf('\n');
      const prevLine = prevNl >= 0 ? trimmed.slice(prevNl + 1) : trimmed;
      if (prevLine && promptRe.test(prevLine)) return true;
    }
    return false;
  }

  function stripTrailingMatchedPrompt(text, promptRe) {
    if (!promptRe || !text) return text;
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    while (lines.length && !lines[lines.length - 1].trim()) {
      lines.pop();
    }
    if (lines.length && promptRe.test(lines[lines.length - 1])) {
      const stripped = lines[lines.length - 1].replace(promptRe, '').trimEnd();
      if (stripped) lines[lines.length - 1] = stripped;
      else lines.pop();
    }
    return lines.join('\n').trimEnd();
  }

  async function assertExecutableFileAsync(execPath, identifier) {
    let st;
    try {
      st = await fs.promises.stat(execPath);
    } catch {
      throw new Error(`CLI executable for "${identifier}" was not found on disk. Verify its path in the Profiles panel.`);
    }
    if (!st.isFile()) {
      throw new Error(`Configured path for "${identifier}" is not a regular file. Verify its path in the Profiles panel.`);
    }
    return st;
  }

  async function checkEntryStatus(entry) {
    try {
      const st = await fs.promises.stat(entry.executablePath);
      return st.isFile() ? 'ready' : 'missing on disk';
    } catch {
      return 'missing on disk';
    }
  }

  function listReplSessions() {
    const now = Date.now();
    return [...replSessions.values()].map(s => ({
      key: s.key,
      profileId: s.profileId,
      identifier: s.identifier,
      pid: s.pid ?? null,
      startedAt: new Date(s.startedAt).toISOString(),
      lastActivityAt: new Date(s.lastActivityAt).toISOString(),
      idleSec: Math.max(0, Math.floor((now - s.lastActivityAt) / 1000)),
      mode: s.mode,
      inTurn: !!s.activeTurn,
      unresponsive: !!s.unresponsive,
      cwd: s.cwd
    }));
  }

  function getRunningCount() {
    return replSessions.size;
  }

  function getSessionFor(profileId, identifier) {
    return replSessions.get(sessionKeyOf(profileId, identifier)) || null;
  }

  function appendTranscript(session, text) {
    if (!session || !text) return;
    session.transcript = (session.transcript || '') + String(text);
    if (session.transcript.length > MAX_TRANSCRIPT_CHARS) {
      session.transcript = session.transcript.slice(-MAX_TRANSCRIPT_CHARS);
    }
  }

  function getReplLogs(key) {
    const k = String(key || '').trim();
    if (!k) return null;
    const s = replSessions.get(k) || replSessions.get(k.toLowerCase()) || null;
    if (!s) return null;
    const now = Date.now();
    return {
      key: s.key,
      profileId: s.profileId,
      identifier: s.identifier,
      pid: s.pid ?? null,
      startedAt: new Date(s.startedAt).toISOString(),
      lastActivityAt: new Date(s.lastActivityAt).toISOString(),
      idleSec: Math.max(0, Math.floor((now - s.lastActivityAt) / 1000)),
      mode: s.mode,
      inTurn: !!s.activeTurn,
      unresponsive: !!s.unresponsive,
      exited: !!s.exited,
      exitCode: s.exitCode ?? null,
      cwd: s.cwd,
      log: redactSecrets(stripAnsi(s.transcript || '')).slice(-30000)
    };
  }

  function removeSessionRecord(session) {
    if (!session) return false;
    const existed = replSessions.get(session.key) === session;
    if (existed) {
      replSessions.delete(session.key);
      try { onReplStateChanged(); } catch {}
    }
    return existed;
  }

  async function closeReplSession(key, { reason = 'closed', graceful = true } = {}) {
    const session = replSessions.get(key);
    if (!session) return { closed: false, pid: null };
    removeSessionRecord(session);
    session.closedByHost = true;
    const pid = session.pid;
    if (session.exited) {
      return { closed: true, pid };
    }
    if (graceful && session.child && session.child.stdin && !session.child.stdin.destroyed) {
      try {
        if (session.entry.exitCommand) {
          session.child.stdin.write(session.entry.exitCommand + '\n');
        }
        session.child.stdin.end();
      } catch {}
      const exitedGracefully = await new Promise((resolve) => {
        if (session.exited) return resolve(true);
        const onClose = () => {
          clearTimeout(t);
          resolve(true);
        };
        const t = setTimeout(() => {
          session.child.removeListener('close', onClose);
          resolve(false);
        }, 1500);
        // Deliberately ref'd: resolves the awaited graceful-close Promise.
        session.child.once('close', onClose);
      });
      if (exitedGracefully) {
        onLog('info', `CLI REPL "${session.identifier}" (pid ${pid}) closed gracefully (${reason})`);
        return { closed: true, pid };
      }
    }
    if (!session.exited) {
      try {
        if (session.child && session.child.stdin && !session.child.stdin.destroyed) {
          session.child.stdin.end();
        }
      } catch {}
      try { session.child?.stdout?.destroy(); } catch {}
      try { session.child?.stderr?.destroy(); } catch {}
      try { session.child?.unref?.(); } catch {}
      if (session.activeTurn && typeof session.activeTurn.onForceClose === 'function') {
        try { session.activeTurn.onForceClose(reason); } catch {}
      }
      if (pid) {
        try { killJob({ pid }); } catch {}
        onLog('info', `CLI REPL "${session.identifier}" (pid ${pid}) terminated (${reason})`);
      }
    }
    return { closed: true, pid };
  }

  function hasCliRuntimeConfigChanged(prevEntry, nextEntry) {
    if (!prevEntry || !nextEntry) return true;
    if (String(prevEntry.executablePath || '') !== String(nextEntry.executablePath || '')) return true;
    if (String(prevEntry.mode || '') !== String(nextEntry.mode || '')) return true;
    if (JSON.stringify(prevEntry.defaultArgs || []) !== JSON.stringify(nextEntry.defaultArgs || [])) return true;
    if (String(prevEntry.promptPattern || '') !== String(nextEntry.promptPattern || '')) return true;
    if (String(prevEntry.exitCommand ?? '') !== String(nextEntry.exitCommand ?? '')) return true;
    if (Number(prevEntry.idleTimeoutMs) !== Number(nextEntry.idleTimeoutMs)) return true;
    if (Number(prevEntry.noOutputSettleMs) !== Number(nextEntry.noOutputSettleMs)) return true;
    if (Number(prevEntry.timeoutMs) !== Number(nextEntry.timeoutMs)) return true;
    if (Number(prevEntry.maxSessionIdleMs) !== Number(nextEntry.maxSessionIdleMs)) return true;
    return false;
  }

  function stopAffectedReplSessions(profileId, prevProfile, nextProfile, reason = 'profile-updated') {
    const pidKey = String(profileId || '').trim().toLowerCase();
    const matching = [...replSessions.values()].filter(
      (s) => String(s.profileId || '').trim().toLowerCase() === pidKey
    );
    if (!matching.length) return 0;

    const stopAllForProfile = !nextProfile
      || nextProfile.kind !== 'cli_restricted'
      || nextProfile.readOnlyOverride === 'force_read_only';

    const nextMap = new Map();
    if (!stopAllForProfile && Array.isArray(nextProfile.cliTools)) {
      for (const entry of nextProfile.cliTools) {
        if (entry && entry.identifier) {
          nextMap.set(String(entry.identifier).toLowerCase(), entry);
        }
      }
    }

    const prevMap = new Map();
    if (prevProfile && Array.isArray(prevProfile.cliTools)) {
      for (const entry of prevProfile.cliTools) {
        if (entry && entry.identifier) {
          prevMap.set(String(entry.identifier).toLowerCase(), entry);
        }
      }
    }

    const affected = [];
    for (const session of matching) {
      if (stopAllForProfile) {
        affected.push(session);
        continue;
      }
      const idKey = String(session.identifier || '').toLowerCase();
      const nextEntry = nextMap.get(idKey);
      const baseEntry = session.entry || prevMap.get(idKey) || null;
      if (!nextEntry || nextEntry.enabled === false || hasCliRuntimeConfigChanged(baseEntry, nextEntry)) {
        affected.push(session);
      }
    }

    if (!affected.length) return 0;

    for (const session of affected) {
      replSessions.delete(session.key);
      session.closedByHost = true;
      if (session.activeTurn && typeof session.activeTurn.onForceClose === 'function') {
        try { session.activeTurn.onForceClose(reason); } catch {}
      }
      if (!session.exited && session.pid) {
        try {
          if (session.child && session.child.stdin && !session.child.stdin.destroyed) {
            session.child.stdin.end();
          }
        } catch {}
        try { session.child?.stdout?.destroy(); } catch {}
        try { session.child?.stderr?.destroy(); } catch {}
        try { session.child?.unref?.(); } catch {}
        try { killJob({ pid: session.pid }); } catch {}
      }
    }

    onLog('info', `Stopped ${affected.length} affected CLI REPL session(s) (${reason})`);
    try { onReplStateChanged(); } catch {}
    return affected.length;
  }

  function stopAllReplSessions(reason = 'reset') {
    const entries = [...replSessions.values()];
    if (!entries.length) return 0;
    replSessions.clear();
    for (const session of entries) {
      session.closedByHost = true;
      if (session.activeTurn && typeof session.activeTurn.onForceClose === 'function') {
        try { session.activeTurn.onForceClose(reason); } catch {}
      }
      if (!session.exited && session.pid) {
        try {
          if (session.child && session.child.stdin && !session.child.stdin.destroyed) {
            session.child.stdin.end();
          }
        } catch {}
        try { session.child?.stdout?.destroy(); } catch {}
        try { session.child?.stderr?.destroy(); } catch {}
        try { session.child?.unref?.(); } catch {}
        try { killJob({ pid: session.pid }); } catch {}
      }
    }
    onLog('info', `Stopped ${entries.length} active CLI REPL session(s) (${reason})`);
    try { onReplStateChanged(); } catch {}
    return entries.length;
  }

  const idleReaper = setInterval(() => {
    const now = Date.now();
    for (const session of [...replSessions.values()]) {
      if (session.exited || session.activeTurn) continue;
      const maxIdle = Number(session.entry?.maxSessionIdleMs) || 600000;
      if (now - session.lastActivityAt > maxIdle) {
        closeReplSession(session.key, { reason: `idle > ${Math.round(maxIdle / 1000)}s`, graceful: true }).catch(() => {});
      }
    }
  }, IDLE_REAPER_INTERVAL_MS);
  if (typeof idleReaper.unref === 'function') idleReaper.unref();

  function attachSessionHandlers(session) {
    const child = session.child;
    if (child.stdin) {
      child.stdin.on('error', () => {});
    }
    const onData = (chunk) => {
      const s = chunk.toString('utf8');
      session.lastActivityAt = Date.now();
      appendTranscript(session, s);
      if (session.activeTurn) {
        session.activeTurn.onChunk(s);
      } else {
        session.bgBuffer += s;
        if (session.bgBuffer.length > MAX_BG_BUFFER_CHARS) {
          session.bgBuffer = session.bgBuffer.slice(-MAX_BG_BUFFER_CHARS);
        }
      }
    };
    const onClose = (code) => {
      session.exited = true;
      session.exitCode = code;
      appendTranscript(session, `\n[repl exited with code ${code ?? -1}]\n`);
      removeSessionRecord(session);
      if (session.activeTurn) {
        session.activeTurn.onClose(code, null);
      }
    };
    const onError = (err) => {
      session.exited = true;
      session.exitCode = -1;
      session.lastError = err?.message || String(err);
      appendTranscript(session, `\n[repl error: ${session.lastError}]\n`);
      removeSessionRecord(session);
      if (session.activeTurn) {
        session.activeTurn.onClose(-1, err);
      }
    };
    session._listeners = { onData, onClose, onError };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', onClose);
    child.on('error', onError);
  }

  async function drainInitialBanner(session, { appendLiveOutput = null, signal = null } = {}) {
    const entry = session.entry;
    const promptRe = compilePromptRegex(entry.promptPattern);
    const quietMs = Math.min(Number(entry.idleTimeoutMs) || 500, 600);
    const maxWaitMs = Math.min(Math.max(quietMs * 2, 1000), Number(entry.timeoutMs) || 60000);
    const initialWaitMs = Math.min(Math.max(quietMs, 500), maxWaitMs);

    return await new Promise((resolve) => {
      let out = '';
      let settled = false;
      let quietTimer = null;
      let debounceTimer = null;
      let onAbort = null;

      const finish = (res) => {
        if (settled) return;
        settled = true;
        session.activeTurn = null;
        clearTimeout(maxTimer);
        if (quietTimer) clearTimeout(quietTimer);
        if (debounceTimer) clearTimeout(debounceTimer);
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        resolve(res);
      };

      const maxTimer = setTimeout(() => finish({ banner: out, exited: false, exitCode: null }), maxWaitMs);
      // Deliberately ref'd: resolves the awaited drainInitialBanner() Promise.

      const armQuiet = (ms = quietMs) => {
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => finish({ banner: out, exited: false, exitCode: null }), ms);
        // Deliberately ref'd: quiet-settle timer resolves the awaited banner drain.
      };
      armQuiet(initialWaitMs);

      if (signal) {
        onAbort = () => finish({ banner: out, exited: false, exitCode: null, aborted: true });
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }

      session.activeTurn = {
        onChunk: (s) => {
          out += s;
          if (out.length > MAX_TURN_BUFFER_CHARS) out = out.slice(-MAX_TURN_BUFFER_CHARS);
          if (typeof appendLiveOutput === 'function') {
            try { appendLiveOutput(s); } catch {}
          }
          if (matchesTrailingPrompt(out, promptRe)) {
            if (quietTimer) clearTimeout(quietTimer);
            if (!debounceTimer) {
              debounceTimer = setTimeout(() => {
                finish({ banner: stripTrailingMatchedPrompt(stripAnsi(out), promptRe), exited: false, exitCode: null, promptMatched: true });
              }, 40);
              // Deliberately ref'd: prompt debounce resolves the awaited banner drain.
            }
            return;
          }
          armQuiet();
        },
        onClose: (code, err) => {
          const extra = err ? `\n${err.message}` : '';
          finish({ banner: (out + extra).trim(), exited: true, exitCode: code });
        },
        onForceClose: () => {
          finish({ banner: out, exited: true, exitCode: -1 });
        }
      };

      if (session.exited) {
        finish({ banner: out, exited: true, exitCode: session.exitCode });
      }
    });
  }

  async function spawnReplSession(profileId, entry, initialArgs, projectRoot, { appendLiveOutput = null, signal = null } = {}) {
    if (replSessions.size >= MAX_REPL_SESSIONS) {
      throw new Error(`Maximum concurrent CLI REPL sessions (${MAX_REPL_SESSIONS}) reached; close an existing session first.`);
    }
    await assertExecutableFileAsync(entry.executablePath, entry.identifier);
    const fullArgs = [...(entry.defaultArgs || []), ...(initialArgs || [])];
    const spec = await resolveWin32PresetSpawn(entry.executablePath, fullArgs, projectRoot);
    const child = spawn(spec.file, spec.args, {
      cwd: projectRoot,
      env: getUnbufferedEnv(),
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const now = Date.now();
    const key = sessionKeyOf(profileId, entry.identifier);
    const session = {
      key,
      profileId,
      identifier: entry.identifier,
      entry: JSON.parse(JSON.stringify(entry)),
      child,
      pid: child.pid,
      startedAt: now,
      lastActivityAt: now,
      busyChain: Promise.resolve(),
      bgBuffer: '',
      transcript: '',
      activeTurn: null,
      exited: false,
      exitCode: null,
      unresponsive: false,
      closedByHost: false,
      cwd: projectRoot,
      mode: 'repl'
    };
    attachSessionHandlers(session);
    replSessions.set(key, session);
    try { onReplStateChanged(); } catch {}

    const startup = await drainInitialBanner(session, { appendLiveOutput, signal });
    return { session, ...startup };
  }

  function sendReplTurn(session, command, { timeoutMs, signal = null, appendLiveOutput = null } = {}) {
    const runTurn = async () => {
      if (signal && signal.aborted) {
        return {
          output: '',
          statusNote: '[repl: aborted before turn started]',
          exited: session.exited,
          exitCode: session.exitCode,
          isError: true,
          error: 'Aborted while waiting for REPL session'
        };
      }
      if (session.exited) {
        return {
          output: session.bgBuffer || '',
          statusNote: `[repl: process already exited with code ${session.exitCode ?? -1}]`,
          exited: true,
          exitCode: session.exitCode,
          isError: true,
          error: `REPL session "${session.identifier}" already exited (code ${session.exitCode ?? -1})`
        };
      }
      if (session.unresponsive) {
        throw new Error(
          `REPL session "${session.identifier}" (pid ${session.pid}) previously timed out and may be unresponsive. Call execute(identifier: "${session.identifier}", action: "session_status") to inspect or action: "reset_session" / "close_session" to recover.`
        );
      }

      const entry = session.entry;
      const promptRe = compilePromptRegex(entry.promptPattern);
      const effTimeout = Math.min(Math.max(1000, Number(timeoutMs ?? entry.timeoutMs ?? 60000)), 300000);
      const idleMs = Math.min(Math.max(100, Number(entry.idleTimeoutMs) || 500), 10000);
      const noOutputMs = Math.min(Math.max(300, Number(entry.noOutputSettleMs) || 1200), 15000);

      // Clear any stale background output before this turn (keep accessible via status if needed)
      session.bgBuffer = '';

      return await new Promise((resolve) => {
        let turnOut = '';
        let gotBytes = false;
        let settled = false;
        let idleTimer = null;
        let noOutputTimer = null;
        let debounceTimer = null;
        let onAbort = null;

        const finish = (res) => {
          if (settled) return;
          settled = true;
          session.activeTurn = null;
          clearTimeout(hardTimer);
          if (idleTimer) clearTimeout(idleTimer);
          if (noOutputTimer) clearTimeout(noOutputTimer);
          if (debounceTimer) clearTimeout(debounceTimer);
          if (signal && onAbort) {
            try { signal.removeEventListener('abort', onAbort); } catch {}
          }
          try { onReplStateChanged(); } catch {}
          resolve(res);
        };

        const hardTimer = setTimeout(() => {
          session.unresponsive = true;
          appendTranscript(session, `\n[repl: timed out after ${effTimeout}ms — marked unresponsive]\n`);
          try { onReplStateChanged(); } catch {}
          const msg = `REPL turn timed out after ${effTimeout}ms; process (pid ${session.pid}) is still running — call execute(identifier: "${session.identifier}", action: "session_status") to inspect or action: "reset_session" to restart.`;
          finish({
            output: turnOut,
            statusNote: `[repl: timed out after ${effTimeout}ms]`,
            timedOut: true,
            exited: false,
            exitCode: null,
            isError: true,
            error: msg
          });
        }, effTimeout);
        // Deliberately ref'd: hard timeout resolves the awaited REPL turn Promise.

        noOutputTimer = setTimeout(() => {
          if (!gotBytes && !session.exited) {
            finish({
              output: '',
              statusNote: `(no output — REPL still running, pid ${session.pid})`,
              exited: false,
              exitCode: null,
              isError: false
            });
          }
        }, noOutputMs);
        // Deliberately ref'd: no-output settle resolves the awaited REPL turn.

        if (signal) {
          onAbort = () => {
            finish({
              output: turnOut,
              statusNote: `[repl: client disconnected; session pid ${session.pid} left open]`,
              aborted: true,
              exited: false,
              exitCode: null,
              isError: false
            });
          };
          if (signal.aborted) return onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const armIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            finish({
              output: turnOut,
              statusNote: `[repl: settled after ${idleMs}ms]`,
              exited: false,
              exitCode: null,
              isError: false
            });
          }, idleMs);
          // Deliberately ref'd: idle settle resolves the awaited REPL turn.
        };

        session.activeTurn = {
          onChunk: (s) => {
            gotBytes = true;
            if (noOutputTimer) {
              clearTimeout(noOutputTimer);
              noOutputTimer = null;
            }
            turnOut += s;
            if (turnOut.length > MAX_TURN_BUFFER_CHARS) {
              turnOut = turnOut.slice(-MAX_TURN_BUFFER_CHARS);
            }
            if (typeof appendLiveOutput === 'function') {
              try { appendLiveOutput(s); } catch {}
            }
            if (matchesTrailingPrompt(turnOut, promptRe)) {
              if (idleTimer) clearTimeout(idleTimer);
              if (!debounceTimer) {
                debounceTimer = setTimeout(() => {
                  finish({
                    output: stripTrailingMatchedPrompt(stripAnsi(turnOut), promptRe),
                    statusNote: '[repl: prompt ready]',
                    promptMatched: true,
                    exited: false,
                    exitCode: null,
                    isError: false
                  });
                }, 40);
                // Deliberately ref'd: prompt debounce resolves the awaited REPL turn.
              }
              return;
            }
            armIdle();
          },
          onClose: (code, err) => {
            const extra = err ? `\n${err.message}` : '';
            const combined = (turnOut + extra).trim();
            finish({
              output: combined,
              statusNote: `[repl: process exited with code ${code ?? -1}]`,
              exited: true,
              exitCode: code,
              isError: code !== 0 && code !== null,
              error: (code !== 0 && code !== null) ? `REPL crashed or exited with code ${code}${combined ? ': ' + combined.slice(0, 400) : ''}` : ''
            });
          },
          onForceClose: (reason) => {
            finish({
              output: turnOut,
              statusNote: `[repl: session stopped (${reason})]`,
              exited: true,
              exitCode: -1,
              isError: true,
              error: `REPL session stopped (${reason})`
            });
          }
        };

        const payload = command.endsWith('\n') ? command : (command + '\n');
        const cmdPreview = String(command || '').replace(/\r\n/g, '\n').trimEnd();
        if (cmdPreview) {
          appendTranscript(session, (session.transcript && !session.transcript.endsWith('\n') ? '\n' : '') + `> ${cmdPreview}\n`);
        }
        try { onReplStateChanged(); } catch {}
        try {
          if (!session.child || !session.child.stdin || session.child.stdin.destroyed || !session.child.stdin.writable) {
            throw new Error('REPL stdin is closed');
          }
          session.child.stdin.write(payload, 'utf8', (writeErr) => {
            if (writeErr && !settled) {
              removeSessionRecord(session);
              finish({
                output: turnOut,
                statusNote: `[repl: write failed (${writeErr.code || writeErr.message})]`,
                exited: true,
                exitCode: session.exitCode ?? -1,
                isError: true,
                error: `REPL crashed (exit code ${session.exitCode ?? -1}): ${writeErr.message}`
              });
            }
          });
        } catch (err) {
          removeSessionRecord(session);
          finish({
            output: turnOut,
            statusNote: `[repl: write failed (${err.code || err.message})]`,
            exited: true,
            exitCode: session.exitCode ?? -1,
            isError: true,
            error: `REPL crashed (exit code ${session.exitCode ?? -1}): ${err.message}`
          });
        }
      });
    };

    const next = session.busyChain.then(runTurn, runTurn);
    session.busyChain = next.then(() => {}, () => {});
    return next;
  }

  async function runOneshot(entry, callArgs, { input, timeoutMs, detachAfterMs, signal = null, appendLiveOutput = null, onDetachedJob = null, force = false } = {}) {
    if (signal && signal.aborted) {
      throw new Error('Request aborted before CLI execution started');
    }
    const projectRoot = getProjectRoot();
    await assertExecutableFileAsync(entry.executablePath, entry.identifier);
    const fullArgs = [...(entry.defaultArgs || []), ...(callArgs || [])];
    const guard = acquireOneshotLaunchGuard(entry.identifier, fullArgs, { force, input, projectRoot });
    if (guard.cached) {
      return { ...guard.result, cached: true, ageMs: guard.ageMs };
    }
    const { release: releaseDup, recordCompleted, startedAt: now } = guard;

    let spec;
    try {
      spec = await resolveWin32PresetSpawn(entry.executablePath, fullArgs, projectRoot);
    } catch (err) {
      releaseDup();
      throw err;
    }

    const effTimeout = Math.min(Math.max(1000, Number(timeoutMs ?? entry.timeoutMs ?? 60000)), 300000);
    const effDetach = clampDetachAfterMs(detachAfterMs);
    const jobLabel = `cli:${entry.identifier}${fullArgs.length ? ' ' + fullArgs.join(' ') : ''}`;

    return await new Promise((resolve) => {
      const hasInput = input !== undefined && input !== null;
      const child = spawn(spec.file, spec.args, {
        cwd: projectRoot,
        env: buildSafeChildEnv(),
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
        detached: process.platform !== 'win32',
        stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe']
      });

      if (hasInput && child.stdin) {
        child.stdin.on('error', () => {});
        try {
          child.stdin.write(String(input), 'utf8', () => {});
          child.stdin.end();
        } catch {}
      }

      let out = '';
      let settled = false;
      let detachedJob = null;
      let forceTimer = null;
      let detachTimer = null;
      let onAbort = null;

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
        releaseDup();
        resolve({ mode: 'oneshot', ...res });
      };

      const push = (d) => {
        const s = d.toString('utf8');
        if (typeof appendLiveOutput === 'function') {
          try { appendLiveOutput(s); } catch {}
        }
        if (detachedJob) {
          detachedJob.log += s;
          if (detachedJob.log.length > 200000) detachedJob.log = detachedJob.log.slice(-200000);
          return;
        }
        out += s;
        if (out.length > MAX_TURN_BUFFER_CHARS) out = out.slice(-MAX_TURN_BUFFER_CHARS);
      };

      child.stdout.on('data', push);
      child.stderr.on('data', push);

      const timer = setTimeout(() => {
        if (detachedJob) {
          if (detachedJob.status === 'running') {
            detachedJob.status = 'timed_out';
            if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
            detachedJob.log += '\n[timed out]';
            killJob(detachedJob);
            pruneFinishedJobs();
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
        // Deliberately ref'd: resolves the awaited CLI oneshot Promise.
      }, effTimeout);

      if (effDetach > 0 && effDetach < effTimeout && typeof promoteChildToJob === 'function') {
        detachTimer = setTimeout(() => {
          if (settled) return;
          const job = promoteChildToJob(child, jobLabel, out, now);
          if (!job) return;
          detachedJob = job;
          if (typeof onDetachedJob === 'function') {
            try { onDetachedJob(job.id); } catch {}
          }
          if (typeof timer.unref === 'function') timer.unref();
          done({ exitCode: null, detached: true, jobId: job.id, pid: job.pid, output: out.trim() }, { keepTimer: true });
        }, effDetach);
        // Deliberately ref'd: detach timer resolves the awaited CLI oneshot.
      }

      if (signal) {
        onAbort = () => {
          if (settled || detachedJob) return;
          const job = typeof promoteChildToJob === 'function' ? promoteChildToJob(child, jobLabel, out, now) : null;
          if (job) {
            detachedJob = job;
            if (typeof onDetachedJob === 'function') {
              try { onDetachedJob(job.id); } catch {}
            }
            if (typeof timer.unref === 'function') timer.unref();
            done({ exitCode: null, detached: true, aborted: true, jobId: job.id, pid: job.pid, output: out.trim() }, { keepTimer: true });
          } else {
            killJob({ pid: child.pid });
            done({ exitCode: -1, aborted: true, output: (out + '\n[aborted: client disconnected]').trim() });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      child.on('close', (code) => {
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'exited';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.exitCode = code;
          pruneFinishedJobs();
          return;
        }
        const trimmedOut = out.trim();
        recordCompleted({ exitCode: code, output: trimmedOut });
        done({ exitCode: code, output: trimmedOut });
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'error';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.log += `\n${err.message}`;
          pruneFinishedJobs();
          return;
        }
        done({ exitCode: -1, output: err.message, errorCode: err.code || '' });
      });
    });
  }

  async function runAutoFresh(profileId, entry, callArgs, command, { timeoutMs, detachAfterMs, signal = null, appendLiveOutput = null, onDetachedJob = null, force = false } = {}) {
    if (signal && signal.aborted) {
      throw new Error('Request aborted before CLI execution started');
    }
    const projectRoot = getProjectRoot();
    await assertExecutableFileAsync(entry.executablePath, entry.identifier);
    const fullArgs = [...(entry.defaultArgs || []), ...(callArgs || [])];
    const guard = acquireOneshotLaunchGuard(entry.identifier, fullArgs, { force, projectRoot });
    if (guard.cached) {
      return { promoted: false, mode: 'oneshot', ...guard.result, cached: true, ageMs: guard.ageMs };
    }
    const { release: releaseDup, recordCompleted, startedAt: spawnStartedAt } = guard;
    let spec;
    try {
      spec = await resolveWin32PresetSpawn(entry.executablePath, fullArgs, projectRoot);
    } catch (err) {
      releaseDup();
      throw err;
    }

    const effTimeout = Math.min(Math.max(1000, Number(timeoutMs ?? entry.timeoutMs ?? 60000)), 300000);
    const effDetach = clampDetachAfterMs(detachAfterMs);
    const probeMs = Math.min(Math.max(300, Number(entry.probeMs) || 1500), 10000);
    const promptRe = compilePromptRegex(entry.promptPattern);
    const jobLabel = `cli:${entry.identifier}${fullArgs.length ? ' ' + fullArgs.join(' ') : ''}`;

    let child;
    try {
      child = spawn(spec.file, spec.args, {
        cwd: projectRoot,
        env: getUnbufferedEnv(),
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      releaseDup();
      throw err;
    }
    if (child.stdin) child.stdin.on('error', () => {});

    const probeResult = await new Promise((resolve) => {
      let out = '';
      let chunkCount = 0;
      let lastChunkAt = 0;
      let settled = false;
      let detachedJob = null;
      let probeTimer = null;
      let promptDebounce = null;
      let detachTimer = null;
      let forceTimer = null;
      let onAbort = null;
      let decidedOneshot = false;

      const cleanupListeners = () => {
        child.stdout.removeListener('data', onData);
        child.stderr.removeListener('data', onData);
        child.removeListener('close', onClose);
        child.removeListener('error', onError);
      };

      const cleanupSignal = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
          onAbort = null;
        }
      };

      const finish = (res, { keepTimer = false, keepListeners = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        if (!keepTimer) clearTimeout(hardTimer);
        if (probeTimer) clearTimeout(probeTimer);
        if (promptDebounce) clearTimeout(promptDebounce);
        if (detachTimer) clearTimeout(detachTimer);
        if (forceTimer) clearTimeout(forceTimer);
        if (!keepListeners) cleanupListeners();
        releaseDup();
        resolve(res);
      };

      const promoteToRepl = (triggerReason) => {
        if (settled || decidedOneshot) return;
        if (replSessions.size >= MAX_REPL_SESSIONS) {
          // Cannot promote — fall back to oneshot
          decidedOneshot = true;
          try { child.stdin?.end(); } catch {}
          return;
        }
        cleanupListeners();
        const now = Date.now();
        const key = sessionKeyOf(profileId, entry.identifier);
        const session = {
          key,
          profileId,
          identifier: entry.identifier,
          entry: JSON.parse(JSON.stringify(entry)),
          child,
          pid: child.pid,
          startedAt: spawnStartedAt,
          lastActivityAt: now,
          busyChain: Promise.resolve(),
          bgBuffer: '',
          transcript: out ? String(out).slice(-MAX_TRANSCRIPT_CHARS) : '',
          activeTurn: null,
          exited: false,
          exitCode: null,
          unresponsive: false,
          closedByHost: false,
          cwd: projectRoot,
          mode: 'repl'
        };
        attachSessionHandlers(session);
        replSessions.set(key, session);
        try { onReplStateChanged(); } catch {}
        const cleanBanner = promptRe ? stripTrailingMatchedPrompt(stripAnsi(out), promptRe) : out;
        finish({ promoted: true, session, banner: cleanBanner, triggerReason }, { keepListeners: true });
      };

      const onData = (d) => {
        const s = d.toString('utf8');
        chunkCount++;
        lastChunkAt = Date.now();
        if (typeof appendLiveOutput === 'function') {
          try { appendLiveOutput(s); } catch {}
        }
        if (detachedJob) {
          detachedJob.log += s;
          if (detachedJob.log.length > 200000) detachedJob.log = detachedJob.log.slice(-200000);
          return;
        }
        out += s;
        if (out.length > MAX_TURN_BUFFER_CHARS) out = out.slice(-MAX_TURN_BUFFER_CHARS);

        if (!decidedOneshot && matchesTrailingPrompt(out, promptRe)) {
          if (probeTimer) clearTimeout(probeTimer);
          if (!promptDebounce) {
            promptDebounce = setTimeout(() => promoteToRepl('prompt'), 40);
            // Deliberately ref'd: prompt debounce resolves the awaited auto-probe.
          }
        }
      };

      const onClose = (code) => {
        clearTimeout(hardTimer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'exited';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.exitCode = code;
          pruneFinishedJobs();
          return;
        }
        const trimmedOut = out.trim();
        recordCompleted({ exitCode: code, output: trimmedOut });
        finish({ promoted: false, mode: 'oneshot', exitCode: code, output: trimmedOut });
      };

      const onError = (err) => {
        clearTimeout(hardTimer);
        if (detachedJob) {
          if (detachedJob.status === 'running') detachedJob.status = 'error';
          if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
          detachedJob.log += `\n${err.message}`;
          pruneFinishedJobs();
          return;
        }
        finish({ promoted: false, mode: 'oneshot', exitCode: -1, output: err.message, errorCode: err.code || '' });
      };

      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('close', onClose);
      child.on('error', onError);

      const hardTimer = setTimeout(() => {
        if (detachedJob) {
          if (detachedJob.status === 'running') {
            detachedJob.status = 'timed_out';
            if (!detachedJob.finishedAt) detachedJob.finishedAt = new Date().toISOString();
            detachedJob.log += '\n[timed out]';
            killJob(detachedJob);
            pruneFinishedJobs();
          }
          return;
        }
        killJob({ pid: child.pid });
        out += '\n[timed out]';
        forceTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          finish({ promoted: false, mode: 'oneshot', exitCode: -1, output: out.trim() });
        }, 2500);
        // Deliberately ref'd: resolves the awaited auto-probe oneshot Promise.
      }, effTimeout);

      probeTimer = setTimeout(() => {
        if (settled) return;
        const tail = stripAnsi(out.slice(-512));
        const heuristicA = matchesTrailingPrompt(out, promptRe) || AUTO_PROMPT_RE.test(tail);
        const heuristicB = (callArgs.length === 0) && (chunkCount === 0 || (Date.now() - lastChunkAt) >= 400);
        if (heuristicA || heuristicB) {
          return promoteToRepl(heuristicA ? 'prompt-signature' : 'quiet-interactive');
        }
        // Stay in oneshot mode — close stdin so it cannot hang waiting for EOF
        decidedOneshot = true;
        try { child.stdin?.end(); } catch {}
        const remainingDetach = effDetach > 0 ? Math.max(50, effDetach - (Date.now() - spawnStartedAt)) : 0;
        if (effDetach > 0 && effDetach < effTimeout && typeof promoteChildToJob === 'function') {
          detachTimer = setTimeout(() => {
            if (settled) return;
            const job = promoteChildToJob(child, jobLabel, out, spawnStartedAt);
            if (!job) return;
            detachedJob = job;
            if (typeof onDetachedJob === 'function') {
              try { onDetachedJob(job.id); } catch {}
            }
            if (typeof hardTimer.unref === 'function') hardTimer.unref();
            finish({ promoted: false, mode: 'oneshot', exitCode: null, detached: true, jobId: job.id, pid: job.pid, output: out.trim() }, { keepTimer: true, keepListeners: true });
          }, remainingDetach);
          // Deliberately ref'd: detach timer resolves the awaited auto-probe.
        }
      }, probeMs);
      // Deliberately ref'd: probe timer resolves the awaited auto-mode decision.

      if (signal) {
        onAbort = () => {
          if (settled || detachedJob) return;
          if (decidedOneshot && typeof promoteChildToJob === 'function') {
            const job = promoteChildToJob(child, jobLabel, out, spawnStartedAt);
            if (job) {
              detachedJob = job;
              if (typeof onDetachedJob === 'function') {
                try { onDetachedJob(job.id); } catch {}
              }
              if (typeof hardTimer.unref === 'function') hardTimer.unref();
              finish({ promoted: false, mode: 'oneshot', exitCode: null, detached: true, aborted: true, jobId: job.id, pid: job.pid, output: out.trim() }, { keepTimer: true, keepListeners: true });
              return;
            }
          }
          killJob({ pid: child.pid });
          finish({ promoted: false, mode: 'oneshot', exitCode: -1, aborted: true, output: (out + '\n[aborted: client disconnected]').trim() });
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    if (!probeResult.promoted) {
      return probeResult;
    }

    const { session, banner } = probeResult;
    if (typeof command === 'string' && command.length > 0) {
      const turn = await sendReplTurn(session, command, { timeoutMs, signal, appendLiveOutput });
      const combined = [banner ? banner.trimEnd() : '', turn.output ? turn.output.trimEnd() : ''].filter(Boolean).join('\n');
      return {
        mode: 'repl',
        promoted: true,
        pid: session.pid,
        output: combined,
        statusNote: turn.statusNote,
        exited: turn.exited,
        exitCode: turn.exitCode,
        isError: turn.isError,
        error: turn.error
      };
    }

    return {
      mode: 'repl',
      promoted: true,
      pid: session.pid,
      output: banner || '',
      statusNote: `[auto-mode: detected interactive REPL session (pid ${session.pid}); subsequent execute(identifier: "${entry.identifier}", command: "...") calls will send input to this live session. Use action: "close_session" when done.]`,
      exited: false,
      exitCode: null,
      isError: false
    };
  }

  async function executeCli(profile, entry, {
    action = 'run',
    args,
    command,
    input,
    timeoutMs,
    detachAfterMs,
    maxOutputChars = 20000,
    force = false,
    ctx = {}
  } = {}) {
    const profileId = profile.id || 'default';
    const key = sessionKeyOf(profileId, entry.identifier);
    const maxOut = Math.min(Math.max(2000, Number(maxOutputChars) || 20000), 60000);
    const wrapOut = (prefix, rawOut, suffix = '', emptyFallback = '(no output)') => {
      const pfx = String(prefix ?? '');
      const sfx = String(suffix ?? '');
      const avail = maxOut - pfx.length - sfx.length;
      if (avail <= 0) return (pfx + sfx).slice(0, maxOut).replace(/[\uD800-\uDBFF]$/, '');
      const redacted = redactSecrets(stripAnsi(rawOut || ''));
      const body = redacted ? sliceCommandOutput(redacted, avail) : emptyFallback.slice(0, avail);
      return pfx + body + sfx;
    };
    const projectRoot = getProjectRoot();

    // Session inspection / lifecycle actions
    if (action === 'session_status') {
      const session = replSessions.get(key);
      if (!session) {
        const text = `CLI "${entry.identifier}" (${entry.mode} mode): no active REPL session running.`;
        return { text, meta: { identifier: entry.identifier, action, mode: entry.mode, running: false }, isError: false };
      }
      const now = Date.now();
      const uptimeSec = Math.max(0, Math.floor((now - session.startedAt) / 1000));
      const idleSec = Math.max(0, Math.floor((now - session.lastActivityAt) / 1000));
      const unread = redactSecrets(stripAnsi(session.bgBuffer || '')).slice(-4096).trim();
      const lines = [
        `CLI "${entry.identifier}" REPL session: running`,
        `PID: ${session.pid}`,
        `Uptime: ${uptimeSec}s · Idle: ${idleSec}s${session.unresponsive ? ' · UNRESPONSIVE (use reset_session or close_session)' : ''}`
      ];
      if (unread) {
        lines.push('', 'Buffered output since last turn:', unread);
      }
      return {
        text: lines.join('\n'),
        meta: {
          identifier: entry.identifier,
          action,
          mode: 'repl',
          running: true,
          pid: session.pid,
          uptimeSec,
          idleSec,
          unresponsive: !!session.unresponsive
        },
        isError: false
      };
    }

    if (action === 'close_session') {
      const res = await closeReplSession(key, { reason: 'close_session', graceful: true });
      const text = res.closed
        ? `Closed REPL session for "${entry.identifier}" (pid ${res.pid}).`
        : `No active REPL session for "${entry.identifier}".`;
      return {
        text,
        meta: { identifier: entry.identifier, action, mode: entry.mode, closed: res.closed, pid: res.pid },
        isError: false
      };
    }

    if (action === 'reset_session') {
      await closeReplSession(key, { reason: 'reset_session', graceful: true });
      const initArgs = Array.isArray(args) ? args : [];
      if (entry.mode === 'oneshot') {
        return {
          text: `CLI "${entry.identifier}" is configured in oneshot mode (no persistent session to reset).`,
          meta: { identifier: entry.identifier, action, mode: 'oneshot', reset: false },
          isError: false
        };
      }
      const spawned = await spawnReplSession(profileId, entry, initArgs, projectRoot, {
        appendLiveOutput: ctx.appendLiveOutput,
        signal: ctx.signal
      });
      if (spawned.exited) {
        const text = wrapOut(`Reset REPL "${entry.identifier}" exited immediately (code ${spawned.exitCode ?? -1}).\n\n`, spawned.banner);
        return {
          text,
          meta: { identifier: entry.identifier, action, mode: 'repl', exited: true, exitCode: spawned.exitCode },
          isError: spawned.exitCode !== 0,
          error: spawned.exitCode !== 0 ? text : ''
        };
      }
      if (typeof command === 'string' && command.length > 0) {
        const turn = await sendReplTurn(spawned.session, command, {
          timeoutMs,
          signal: ctx.signal,
          appendLiveOutput: ctx.appendLiveOutput
        });
        const text = wrapOut(
          `Reset REPL "${entry.identifier}" (new pid ${spawned.session.pid}).\n\n`,
          turn.output,
          turn.statusNote ? `\n\n${turn.statusNote}` : ''
        );
        return {
          text,
          meta: { identifier: entry.identifier, action, mode: 'repl', pid: spawned.session.pid, exited: !!turn.exited, exitCode: turn.exitCode },
          isError: !!turn.isError,
          error: turn.error ? redactSecrets(turn.error) : ''
        };
      }
      const pfx = `Reset REPL "${entry.identifier}" (new pid ${spawned.session.pid}).`;
      const redactedBanner = redactSecrets(stripAnsi(spawned.banner || ''));
      const text = redactedBanner ? wrapOut(`${pfx}\n\n`, spawned.banner, '', '') : pfx;
      return {
        text,
        meta: { identifier: entry.identifier, action, mode: 'repl', pid: spawned.session.pid, running: true },
        isError: false
      };
    }

    // action === 'run'
    const mode = entry.mode || 'oneshot';
    const hasArgs = Array.isArray(args) && args.length > 0;
    const hasCmd = typeof command === 'string' && command.length > 0;

    if (mode === 'oneshot') {
      if (hasArgs && hasCmd) {
        throw new Error('Provide either args or command in oneshot mode, not both.');
      }
      let callArgs = hasArgs ? args : [];
      if (!hasArgs && hasCmd) {
        callArgs = parsePresetCommand(command);
      }
      const r = await runOneshot(entry, callArgs, {
        input,
        timeoutMs,
        detachAfterMs,
        signal: ctx.signal,
        appendLiveOutput: ctx.appendLiveOutput,
        onDetachedJob: ctx.onDetachedJob,
        force: !!force
      });
      if (r.cached) {
        const text = wrapOut(`[Deduplicated: CLI "${entry.identifier}" finished ${r.ageMs}ms ago; pass force: true to re-run.]\nExit code: ${r.exitCode}\n\n`, r.output);
        return {
          text,
          meta: { identifier: entry.identifier, action, mode: 'oneshot', coalesced: true, cached: true, exitCode: r.exitCode },
          isError: r.exitCode !== 0,
          error: r.exitCode !== 0 ? text : ''
        };
      }
      if (r.detached) {
        const text = wrapOut(`CLI "${entry.identifier}" is still running — detached to background job ${r.jobId} (pid ${r.pid}).\nUse background_job(action: "status", id: "${r.jobId}") to check progress or action: "stop" to terminate it.\n\nPartial output so far:\n`, r.output, '', '(no output yet)');
        return {
          text,
          meta: { identifier: entry.identifier, action, mode: 'oneshot', detached: true, jobId: r.jobId, pid: r.pid },
          isError: false
        };
      }
      const text = wrapOut(`Exit code: ${r.exitCode}\n\n`, r.output);
      return {
        text,
        meta: { identifier: entry.identifier, action, mode: 'oneshot', exitCode: r.exitCode },
        isError: r.exitCode !== 0,
        error: r.exitCode !== 0 ? text : ''
      };
    }

    if (mode === 'repl') {
      let session = replSessions.get(key);
      let bannerText = '';
      if (!session) {
        const spawned = await spawnReplSession(profileId, entry, hasArgs ? args : [], projectRoot, {
          appendLiveOutput: ctx.appendLiveOutput,
          signal: ctx.signal
        });
        session = spawned.session;
        bannerText = spawned.banner || '';
        if (spawned.exited) {
          const text = wrapOut(
            `Exit code: ${spawned.exitCode}\n\n`,
            bannerText,
            `\n\n[repl: process exited during startup with code ${spawned.exitCode ?? -1}]`
          );
          return {
            text,
            meta: { identifier: entry.identifier, action, mode: 'repl', exited: true, exitCode: spawned.exitCode },
            isError: spawned.exitCode !== 0,
            error: spawned.exitCode !== 0 ? text : ''
          };
        }
        if (!hasCmd) {
          const text = wrapOut(
            '',
            bannerText,
            `\n\n[repl: session running (pid ${session.pid}) — send commands via execute(identifier: "${entry.identifier}", command: "...")]`,
            '(REPL started with no startup banner)'
          );
          return {
            text,
            meta: { identifier: entry.identifier, action, mode: 'repl', pid: session.pid, running: true },
            isError: false
          };
        }
      } else if (hasArgs) {
        throw new Error(
          `REPL session "${entry.identifier}" (pid ${session.pid}) is already running; pass "command" to send stdin, or use action: "reset_session" with "args" to restart it.`
        );
      } else if (!hasCmd) {
        throw new Error(`Provide "command" to send to the running REPL session "${entry.identifier}" (or use action: "session_status" / "close_session").`);
      }

      const turn = await sendReplTurn(session, command, {
        timeoutMs,
        signal: ctx.signal,
        appendLiveOutput: ctx.appendLiveOutput
      });
      const combined = [bannerText ? bannerText.trimEnd() : '', turn.output ? turn.output.trimEnd() : ''].filter(Boolean).join('\n');
      const text = wrapOut('', combined, turn.statusNote ? `\n\n${turn.statusNote}` : '');
      return {
        text,
        meta: {
          identifier: entry.identifier,
          action,
          mode: 'repl',
          pid: session.pid,
          exited: !!turn.exited,
          exitCode: turn.exitCode ?? null,
          timedOut: !!turn.timedOut
        },
        isError: !!turn.isError,
        error: turn.error ? redactSecrets(turn.error) : ''
      };
    }

    // mode === 'auto'
    const existingSession = replSessions.get(key);
    if (existingSession) {
      if (hasArgs) {
        throw new Error(
          `Active auto-promoted REPL session "${entry.identifier}" (pid ${existingSession.pid}) is already running; pass "command" to send stdin, or use action: "reset_session" with "args" to restart it.`
        );
      }
      if (!hasCmd) {
        throw new Error(`Provide "command" to send to the active REPL session "${entry.identifier}" (or use action: "session_status" / "close_session").`);
      }
      const turn = await sendReplTurn(existingSession, command, {
        timeoutMs,
        signal: ctx.signal,
        appendLiveOutput: ctx.appendLiveOutput
      });
      const text = wrapOut('', turn.output, turn.statusNote ? `\n\n${turn.statusNote}` : '');
      return {
        text,
        meta: {
          identifier: entry.identifier,
          action,
          mode: 'repl',
          pid: existingSession.pid,
          exited: !!turn.exited,
          exitCode: turn.exitCode ?? null,
          timedOut: !!turn.timedOut
        },
        isError: !!turn.isError,
        error: turn.error ? redactSecrets(turn.error) : ''
      };
    }

    // Fresh auto execution
    if (input !== undefined && input !== null) {
      if (hasArgs && hasCmd) {
        throw new Error('Provide either args or command when passing input, not both.');
      }
      const callArgs = hasArgs ? args : (hasCmd ? parsePresetCommand(command) : []);
      const r = await runOneshot(entry, callArgs, {
        input,
        timeoutMs,
        detachAfterMs,
        signal: ctx.signal,
        appendLiveOutput: ctx.appendLiveOutput,
        onDetachedJob: ctx.onDetachedJob,
        force: !!force
      });
      if (r.cached) {
        const text = wrapOut(`[Deduplicated: CLI "${entry.identifier}" finished ${r.ageMs}ms ago; pass force: true to re-run.]\nExit code: ${r.exitCode}\n\n`, r.output);
        return {
          text,
          meta: { identifier: entry.identifier, action, mode: 'oneshot', coalesced: true, cached: true, exitCode: r.exitCode },
          isError: r.exitCode !== 0,
          error: r.exitCode !== 0 ? text : ''
        };
      }
      if (r.detached) {
        const text = wrapOut(`CLI "${entry.identifier}" is still running — detached to background job ${r.jobId} (pid ${r.pid}).\nUse background_job(action: "status", id: "${r.jobId}") to check progress or action: "stop" to terminate it.\n\nPartial output so far:\n`, r.output, '', '(no output yet)');
        return {
          text,
          meta: { identifier: entry.identifier, action, mode: 'oneshot', detached: true, jobId: r.jobId, pid: r.pid },
          isError: false
        };
      }
      const text = wrapOut(`Exit code: ${r.exitCode}\n\n`, r.output);
      return {
        text,
        meta: { identifier: entry.identifier, action, mode: 'oneshot', exitCode: r.exitCode },
        isError: r.exitCode !== 0,
        error: r.exitCode !== 0 ? text : ''
      };
    }

    const r = await runAutoFresh(profileId, entry, hasArgs ? args : [], hasCmd ? command : '', {
      timeoutMs,
      detachAfterMs,
      signal: ctx.signal,
      appendLiveOutput: ctx.appendLiveOutput,
      onDetachedJob: ctx.onDetachedJob,
      force: !!force
    });

    if (r.cached) {
      const text = wrapOut(`[Deduplicated: CLI "${entry.identifier}" finished ${r.ageMs}ms ago; pass force: true to re-run.]\nExit code: ${r.exitCode}\n\n`, r.output);
      return {
        text,
        meta: { identifier: entry.identifier, action, mode: 'oneshot', coalesced: true, cached: true, exitCode: r.exitCode },
        isError: r.exitCode !== 0,
        error: r.exitCode !== 0 ? text : ''
      };
    }
    if (r.mode === 'repl') {
      const text = wrapOut('', r.output, r.statusNote ? `\n\n${r.statusNote}` : '');
      return {
        text,
        meta: {
          identifier: entry.identifier,
          action,
          mode: 'repl',
          promoted: true,
          pid: r.pid ?? null,
          exited: !!r.exited,
          exitCode: r.exitCode ?? null
        },
        isError: !!r.isError,
        error: r.error ? redactSecrets(r.error) : ''
      };
    }
    if (r.detached) {
      const text = wrapOut(`CLI "${entry.identifier}" is still running — detached to background job ${r.jobId} (pid ${r.pid}).\nUse background_job(action: "status", id: "${r.jobId}") to check progress or action: "stop" to terminate it.\n\nPartial output so far:\n`, r.output, '', '(no output yet)');
      return {
        text,
        meta: { identifier: entry.identifier, action, mode: 'oneshot', detached: true, jobId: r.jobId, pid: r.pid },
        isError: false
      };
    }
    const text = wrapOut(`Exit code: ${r.exitCode}\n\n`, r.output);
    return {
      text,
      meta: { identifier: entry.identifier, action, mode: 'oneshot', exitCode: r.exitCode },
      isError: r.exitCode !== 0,
      error: r.exitCode !== 0 ? text : ''
    };
  }

  return {
    MAX_REPL_SESSIONS,
    checkEntryStatus,
    listReplSessions,
    getRunningCount,
    getSessionFor,
    getReplLogs,
    closeReplSession,
    stopAllReplSessions,
    stopAffectedReplSessions,
    clearCompletedCache,
    executeCli
  };
}

module.exports = {
  MAX_REPL_SESSIONS,
  AUTO_PROMPT_RE,
  createCliRunner
};
