#!/usr/bin/env node
/*
 * Easy MCP — launcher
 *
 * Starts the MCP server, opens a Cloudflare quick tunnel (or Tailscale Funnel),
 * and opens the local web dashboard in your browser.
 *
 * Usage:
 *   node easy-mcp.js [project-folder] [--port 9494] [--funnel] [--cloudflare] [--no-tunnel]
 *                    [--no-open] [--read-only] [--enable-shell] [--allow-secrets]
 *                    [--token <token>] [--rotate-token] [--dangerously-skip-jail]
 */
'use strict';

const { spawn, spawnSync, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { tightenWin32Acl } = require('./server/security');

let VERSION = '0.0.0';
try { VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || VERSION; } catch {}

const easyMcpHome = process.env.EASY_MCP_HOME || path.join(os.homedir(), '.easy-mcp');

function isNewerSemver(latest, current) {
  const parse = (v) => String(v || '').replace(/^v/i, '').split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0);
  const a = parse(latest);
  const b = parse(current);
  const len = Math.max(a.length, b.length, 3);
  for (let i = 0; i < len; i++) {
    const av = a[i] || 0;
    const bv = b[i] || 0;
    if (av !== bv) return av > bv;
  }
  return false;
}

// npx caches the downloaded tarball, so an installed copy never updates
// itself. Check GitHub for a newer release (or a newer build of the same
// version) and tell the user how to refresh. Silent on any failure.
function checkForUpdate() {
  const configFile = path.join(easyMcpHome, 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {}
  const req = https.get('https://api.github.com/repos/doc-shashank/easy-mcp/releases/latest', { headers: { 'User-Agent': 'easy-mcp' }, timeout: 4000 }, (res) => {
    let body = '';
    res.on('data', d => { body += d; });
    res.on('end', () => {
      try {
        const rel = JSON.parse(body);
        const rawTag = String(rel.tag_name || '').trim();
        const latest = rawTag.replace(/^v/i, '');
        const tag = rawTag || `v${latest}`;
        const relId = rel.id;
        const seenId = cfg.lastSeenReleaseId;
        const newer = latest && (isNewerSemver(latest, VERSION) || (latest === VERSION && seenId && relId && relId !== seenId));
        if (newer) {
          const repoUrl = 'https://github.com/doc-shashank/easy-mcp';
          console.log(`\nUpdate available: v${latest} (you have v${VERSION}).`);
          console.log(`To update, run: npx -y ${repoUrl}/archive/refs/tags/${tag}.tar.gz`);
          console.log('Or if running from a cloned repo, run: git pull');
        }
        if (relId && relId !== seenId) {
          let latestCfg = {};
          try { latestCfg = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {}
          latestCfg.lastSeenReleaseId = relId;
          const tmp = `${configFile}.tmp.${process.pid}.${Date.now()}`;
          try {
            fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
            fs.writeFileSync(tmp, JSON.stringify(latestCfg, null, 2) + '\n', { mode: 0o600 });
            fs.renameSync(tmp, configFile);
          } catch {
            try { fs.unlinkSync(tmp); } catch {}
          }
        }
      } catch {}
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
}

const args = process.argv.slice(2);
require('./server/cli-options').checkCliOptions(args);
const VALUE_FLAGS = new Set(['--port', '--token', '--tunnel-idle-minutes']);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--')) return args[i + 1];
  return fallback;
}
function findPositionalArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.has(a)) {
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) i++;
      continue;
    }
    if (a.startsWith('--')) continue;
    return a;
  }
  return '';
}

const rawPort = argValue('--port', '9494');
let PORT = Number(rawPort);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`Invalid --port value: ${rawPort}`);
  process.exit(1);
}

const VALID_TOKEN_RE = /^[A-Za-z0-9._~-]{12,256}$/;

function writeSecretFile(filePath, content) {
  fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') tightenWin32Acl(easyMcpHome, { isDir: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  if (process.platform !== 'win32') fs.chmodSync(filePath, 0o600);
  else tightenWin32Acl(filePath, { isDir: false, onWarn: (msg) => console.warn(msg) });
}

function loadToken() {
  const rotate = args.includes('--rotate-token');
  if (rotate) {
    for (const f of ['oauth-tokens.json', 'oauth-clients.json']) {
      try { fs.unlinkSync(path.join(easyMcpHome, f)); } catch {}
    }
  }
  const fromCli = argValue('--token', '');
  const fromEnv = process.env.EASY_MCP_TOKEN || '';
  if (fromCli || fromEnv) return { token: fromCli || fromEnv, explicit: true };

  const tokenFile = path.join(easyMcpHome, 'token');
  const keysFile = path.join(easyMcpHome, 'keys.json');
  let keyStore = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
    if (parsed && Array.isArray(parsed.keys)) keyStore = parsed;
  } catch {}

  if (!rotate) {
    if (keyStore) {
      const activeKey = keyStore.keys.find(k => k && k.id === keyStore.activeKeyId && VALID_TOKEN_RE.test(String(k.token || '').trim()))
        || keyStore.keys.find(k => k && VALID_TOKEN_RE.test(String(k.token || '').trim()));
      if (activeKey) return { token: String(activeKey.token).trim(), explicit: false };
    }
    try {
      const saved = fs.readFileSync(tokenFile, 'utf8').trim();
      if (VALID_TOKEN_RE.test(saved)) return { token: saved, explicit: false };
    } catch {}
  }

  const fresh = crypto.randomBytes(24).toString('hex');
  try { writeSecretFile(tokenFile, fresh + '\n'); } catch {}
  if (rotate && keyStore) {
    try {
      const nowIso = new Date().toISOString();
      const idx = keyStore.keys.findIndex(k => k && k.id === keyStore.activeKeyId);
      if (idx >= 0) {
        keyStore.keys[idx].token = fresh;
        keyStore.keys[idx].createdAt = nowIso;
      } else {
        const newId = 'key_' + crypto.randomBytes(6).toString('hex');
        keyStore.keys.push({ id: newId, name: 'Rotated Key', token: fresh, createdAt: nowIso });
        keyStore.activeKeyId = newId;
      }
      writeSecretFile(keysFile, JSON.stringify(keyStore, null, 2) + '\n');
    } catch {}
  }
  return { token: fresh, explicit: false };
}
const { token: TOKEN, explicit: TOKEN_EXPLICIT } = loadToken();
const NO_TUNNEL = args.includes('--no-tunnel');
const TUNNEL_MODE = NO_TUNNEL ? 'none' : args.includes('--funnel') ? 'funnel' : args.includes('--cloudflare') ? 'cloudflare' : '';
const NO_OPEN = args.includes('--no-open');
const projectArg = findPositionalArg(args);
const SKIP_JAIL = args.includes('--dangerously-skip-jail');
const projectDir = path.resolve(projectArg || (SKIP_JAIL ? path.parse(process.cwd()).root : process.cwd()));

function openBrowser(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) return;
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(cmd, cmdArgs, () => {});
}

function findFreePort(start) {
  return new Promise((resolve) => {
    const tryPort = (port, left) => {
      const srv = require('net').createServer();
      srv.once('error', () => { if (left > 0) tryPort(port + 1, left - 1); else resolve(start); });
      srv.once('listening', () => srv.close(() => resolve(port)));
      srv.listen(port, '127.0.0.1');
    };
    tryPort(start, 20);
  });
}

async function waitForPidsExit(pids, timeoutMs = 2500) {
  if (!pids || !pids.length) return;
  const deadline = Date.now() + timeoutMs;
  const remaining = new Set(pids);
  while (remaining.size > 0 && Date.now() < deadline) {
    for (const pid of [...remaining]) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (err && err.code !== 'EPERM') remaining.delete(pid);
      }
    }
    if (remaining.size === 0) return;
    await new Promise(r => setTimeout(r, 50));
  }
  for (const pid of remaining) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch {}
  }
}

function getProcessCommandLine(pid) {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`
      ], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      if (r.status === 0 && typeof r.stdout === 'string') return r.stdout.trim();
      return '';
    }
    const r = spawnSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8', timeout: 2500 });
    if (r.status === 0 && typeof r.stdout === 'string') return r.stdout.trim();
  } catch {}
  return '';
}

function isExpectedEasyMcpProcess(pid, role) {
  const cmd = getProcessCommandLine(pid).toLowerCase();
  if (!cmd) return false;
  if (role === 'server') {
    return cmd.includes('node') && (cmd.includes('easy-mcp') || cmd.includes('server\\index.js') || cmd.includes('server/index.js'));
  }
  if (role === 'tunnel') {
    return cmd.includes('cloudflared') || cmd.includes('tailscale');
  }
  return false;
}

function killOldInstances() {
  // One Easy MCP at a time: stop only the previous Easy MCP instance recorded
  // in ~/.easy-mcp/server.pid after verifying process identity to avoid PID-reuse hazards.
  const pidFile = path.join(easyMcpHome, 'server.pid');
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(pidFile, 'utf8')); } catch {}
  if (!rec || typeof rec !== 'object') return [];
  const targets = [
    { pid: rec.tunnelPid, role: 'tunnel' },
    { pid: rec.serverPid, role: 'server' }
  ].filter(t => Number.isInteger(t.pid) && t.pid > 0 && t.pid !== process.pid);
  const killed = [];
  for (const { pid, role } of targets) {
    if (!isExpectedEasyMcpProcess(pid, role)) continue;
    killed.push(pid);
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch {}
  }
  try { fs.unlinkSync(pidFile); } catch {}
  return killed;
}

function buildRestartArgs(origArgs, resolvedPort) {
  const out = [];
  for (let i = 0; i < origArgs.length; i++) {
    const a = origArgs[i];
    if (a === '--rotate-token') continue; // Never rotate again on Full Restart
    if (a === '--port') {
      if (i + 1 < origArgs.length && !origArgs[i + 1].startsWith('--')) i++;
      continue;
    }
    out.push(a);
  }
  out.push('--port', String(resolvedPort));
  return out;
}

async function main() {
  const oldPids = killOldInstances();
  await waitForPidsExit(oldPids, 2500);
  PORT = await findFreePort(PORT);
  if (!fs.existsSync(projectDir)) {
    console.error(`Project folder does not exist: ${projectDir}`);
    process.exit(1);
  }

  const serverArgs = [path.join(__dirname, 'server', 'index.js')];
  if (args.includes('--read-only')) serverArgs.push('--read-only');
  if (args.includes('--enable-shell')) serverArgs.push('--enable-shell');
  if (args.includes('--disable-shell')) serverArgs.push('--disable-shell');
  if (args.includes('--allow-secrets')) serverArgs.push('--allow-secrets');
  if (args.includes('--allow-query-token')) serverArgs.push('--allow-query-token');
  if (args.includes('--audit-log')) serverArgs.push('--audit-log');
  if (args.includes('--confirm-writes')) serverArgs.push('--confirm-writes');
  const idleMin = argValue('--tunnel-idle-minutes', '');
  if (idleMin) serverArgs.push('--tunnel-idle-minutes', idleMin);
  if (SKIP_JAIL) serverArgs.push('--dangerously-skip-jail');
  // A full restart from the dashboard re-launches this exact command detached,
  // pinned to the resolved port and without repeating --rotate-token.
  const launchCmd = [process.execPath, __filename, ...buildRestartArgs(args, PORT)];
  const server = spawn(process.execPath, serverArgs, {
    env: { ...process.env, EASY_MCP_PORT: String(PORT), EASY_MCP_TOKEN: TOKEN, EASY_MCP_PROJECT: projectDir,
           ...(TOKEN_EXPLICIT ? { EASY_MCP_TOKEN_EXPLICIT: '1' } : {}),
           ...(TUNNEL_MODE ? { EASY_MCP_TUNNEL: TUNNEL_MODE } : {}),
           EASY_MCP_LAUNCH_CMD: JSON.stringify(launchCmd) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const localDashboard = `http://127.0.0.1:${PORT}/`;
  let browserOpened = false;
  let stdoutBuf = '';
  const openOnce = () => {
    if (browserOpened || NO_OPEN) return;
    browserOpened = true;
    openBrowser(localDashboard);
  };

  server.stdout.on('data', d => {
    process.stdout.write(d);
    if (!browserOpened && !NO_OPEN) {
      stdoutBuf = (stdoutBuf + String(d)).slice(-4096);
      if (stdoutBuf.includes('Easy MCP server on http://')) openOnce();
    }
  });
  server.stderr.on('data', d => process.stderr.write(d));

  console.log(`Easy MCP v${VERSION}`);
  console.log(`Project:   ${projectDir}`);
  if (args.includes('--check-updates') || process.env.EASY_MCP_CHECK_UPDATES === '1') {
    checkForUpdate();
  }
  if (SKIP_JAIL) console.log('WARNING: --dangerously-skip-jail is ON. The AI can read, write and run commands anywhere on this machine.');
  console.log(`Dashboard: ${localDashboard}`);

  if (!NO_OPEN) setTimeout(openOnce, 3000).unref();
  console.log('Press Ctrl+C to stop.');

  const stop = () => {
    try {
      if (process.platform === 'win32' && server.pid) {
        spawnSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        server.kill('SIGTERM');
      }
    } catch {}
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  server.on('exit', (code) => process.exit(code ?? 0));
}

main().catch(err => { console.error(err.message); process.exit(1); });
