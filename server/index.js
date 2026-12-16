#!/usr/bin/env node
/*
 * Easy MCP — server composition root
 *
 * A small, dependency-free MCP server that exposes one local project folder
 * to web AI clients, plus a local-only web dashboard for the human running it.
 *
 * Routes:
 *   MCP / Tool routes (token or OAuth Bearer gated, bearer-failure rate-limited):
 *     POST/GET/DELETE /mcp      Streamable HTTP & SSE MCP transport (also /mcp/<token>)
 *     GET  /sse                 Legacy MCP SSE transport (endpoint event -> /messages)
 *     POST /messages            Legacy MCP SSE transport messages
 *     POST /call                { name, arguments } convenience tool call
 *   OAuth 2.1 routes (discovery + master-token / dashboard consent, scoped & rate-limited):
 *     GET  /.well-known/oauth-authorization-server, /.well-known/openid-configuration
 *     GET  /.well-known/oauth-protected-resource[/*]
 *     POST /oauth/register
 *     GET/POST /oauth/authorize (requires dashboard or master TOKEN approval)
 *     GET  /oauth/authorize/status, /oauth/authorize/complete
 *     POST /oauth/token
 *   Local dashboard routes (loopback only + per-process X-Easy-Mcp-Admin):
 *     GET  /, /dashboard        Dashboard HTML
 *     GET  /dashboard/style.css, /dashboard/app.js
 *     GET  /api/dashboard       Dashboard telemetry JSON
 *     GET  /api/call-details    Full call arguments & error details by id
 *     POST /api/set-project     Switch active project folder
 *     POST /api/pick-folder     Native OS folder picker
 *     POST /api/set-tunnel      Switch tunnel mode (cloudflare / funnel / none)
 *     POST /api/settings        Toggle readOnly / disableShell / skipJail / protectSecrets / disabledTools
 *     POST /api/tools           Toggle individual tools or tool categories
 *     POST /api/revert-call     Revert a recent file mutation using its in-memory snapshot
 *     POST /api/stop-job        Stop a background job
 *     POST /api/clear-sessions  Clear tracked sessions & session event log
 *     POST /api/clear-transport-errors Clear recorded HTTP/transport errors
 *     POST /api/clear-console   Clear live server/tool shell console history
 *     POST /api/revoke-oauth    Revoke all OAuth clients & tokens
 *     POST /api/revoke-oauth-client Revoke a single OAuth client & its tokens
 *     POST /api/oauth/decide    Approve/deny pending OAuth login in dashboard
 *     POST /api/keys/add|select|delete|rotate Manage saved master tokens
 *     POST /api/restart         Soft or hard server restart
 *
 * Auth: Authorization: Bearer <token>, x-easy-mcp-token header, ?token=, or /mcp/<token>.
 * Binds 127.0.0.1 only; remote access goes through the tunnel.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const os = require('os');
const crypto = require('crypto');

const {
  HttpError,
  ScopeError,
  safeEqual,
  tightenWin32Acl,
  realpathOrAncestor,
  createPathGuard,
  getClientRateKey,
  createRateLimiter,
  isLoopbackHost,
  isLocalAdminRequest,
  hostAllowed,
  parsePresetCommand,
  validatePresetEntry
} = require('./security');
const { createSnapshotStore } = require('./snapshots');
const { createTunnelManager } = require('./tunnel');
const { pickFolderNative, pickFileNative } = require('./folder-picker');
const { createOAuthManager, scopeAllowsRead } = require('./oauth');
const { createProfileManager } = require('./profiles');
const {
  createEphemeralTokenStore,
  createAuditLogger,
  requiresApprovalForCall,
  createApprovalGate,
  createTunnelIdleWatchdog
} = require('./hardening');
const {
  READ_ONLY_TOOLS,
  TOOL_CATEGORIES,
  FRIENDLY_TOOL_NAMES,
  stripAnsi,
  formatCallSummary,
  createToolRegistry
} = require('./tools');

let VERSION = '0.0.0';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || VERSION;
} catch {}

const dashboardDir = path.join(__dirname, '..', 'dashboard');
const DASHBOARD_HTML = fs.readFileSync(path.join(dashboardDir, 'index.html'), 'utf8');
const DASHBOARD_CSS = fs.readFileSync(path.join(dashboardDir, 'style.css'), 'utf8');
const DASHBOARD_JS = fs.readFileSync(path.join(dashboardDir, 'app.js'), 'utf8');

// ---------------------------------------------------------------------------
// Live server/tool shell console ring buffer (surfaced in dashboard drawer)
// ---------------------------------------------------------------------------
const MAX_SERVER_LOGS = 300;
let logSeq = 0;
const serverLogs = [];
const REDACT_SECRETS = [];
let shuttingDown = false;

// ---------------------------------------------------------------------------
// Dashboard SSE push broadcaster (coalesced "dirty" notifications)
// ---------------------------------------------------------------------------
const MAX_DASHBOARD_SSE = 8;
const dashboardSseClients = new Set(); // Set<{ res, keepAlive }>
let dashboardPushSeq = 0;
let dashboardPushTimer = null;
const pendingDashboardPushReasons = new Set();
let isBroadcastingDashboard = false;

function closeDashboardSseClient(client) {
  if (!client) return;
  dashboardSseClients.delete(client);
  if (client.keepAlive) {
    clearInterval(client.keepAlive);
    client.keepAlive = null;
  }
  try {
    if (client.res && !client.res.writableEnded && !client.res.destroyed) client.res.end();
  } catch {}
}

function closeAllDashboardSse() {
  if (dashboardPushTimer) {
    clearTimeout(dashboardPushTimer);
    dashboardPushTimer = null;
  }
  pendingDashboardPushReasons.clear();
  for (const client of [...dashboardSseClients]) {
    closeDashboardSseClient(client);
  }
}

function flushDashboardPush() {
  dashboardPushTimer = null;
  if (isBroadcastingDashboard || dashboardSseClients.size === 0) {
    pendingDashboardPushReasons.clear();
    return;
  }
  isBroadcastingDashboard = true;
  const reasons = [...pendingDashboardPushReasons];
  pendingDashboardPushReasons.clear();
  const payload = `event: dirty\ndata: ${JSON.stringify({ seq: ++dashboardPushSeq, reasons })}\n\n`;
  try {
    for (const client of [...dashboardSseClients]) {
      const r = client.res;
      if (!r || r.writableEnded || r.destroyed) {
        closeDashboardSseClient(client);
        continue;
      }
      try {
        r.write(payload);
      } catch {
        closeDashboardSseClient(client);
      }
    }
  } finally {
    isBroadcastingDashboard = false;
  }
}

function scheduleDashboardPush(reason = 'state') {
  if (shuttingDown || dashboardSseClients.size === 0 || isBroadcastingDashboard) return;
  if (reason) pendingDashboardPushReasons.add(String(reason));
  if (dashboardPushTimer) return;
  dashboardPushTimer = setTimeout(flushDashboardPush, 100);
  if (typeof dashboardPushTimer.unref === 'function') dashboardPushTimer.unref();
}

function redactLogSecrets(text) {
  let out = String(text ?? '');
  for (const secret of REDACT_SECRETS) {
    if (secret && out.includes(secret)) out = out.split(secret).join('<redacted>');
  }
  return out;
}

function pushServerLog(level, source, text, extra = {}) {
  const clean = redactLogSecrets(text).replace(/\r\n/g, '\n').trimEnd();
  if (!clean) return;
  serverLogs.push({
    id: ++logSeq,
    ts: new Date().toISOString(),
    level: level || 'info',
    source: source || 'server',
    text: clean.slice(0, 2000),
    ...(extra.callId ? { callId: extra.callId } : {})
  });
  if (serverLogs.length > MAX_SERVER_LOGS) serverLogs.splice(0, serverLogs.length - MAX_SERVER_LOGS);
  scheduleDashboardPush('logs');
}

const origConsoleLog = console.log.bind(console);
const origConsoleWarn = console.warn.bind(console);
const origConsoleError = console.error.bind(console);
function formatConsoleArgs(parts) {
  return parts.map(p => (typeof p === 'string' ? p : (() => { try { return JSON.stringify(p); } catch { return String(p); } })())).join(' ');
}
console.log = (...parts) => { origConsoleLog(...parts); pushServerLog('info', 'server', formatConsoleArgs(parts)); };
console.warn = (...parts) => { origConsoleWarn(...parts); pushServerLog('warn', 'server', formatConsoleArgs(parts)); };
console.error = (...parts) => { origConsoleError(...parts); pushServerLog('error', 'server', formatConsoleArgs(parts)); };

// ---------------------------------------------------------------------------
// Config, CLI flags, keystore & runtime settings
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
require('./cli-options').checkCliOptions(args);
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

const rawPort = process.env.EASY_MCP_PORT || argValue('--port', '9494');
const PORT = Number(rawPort);
let boundPort = PORT;
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  console.error(`Invalid port: ${rawPort}`);
  process.exit(1);
}

const VALID_TOKEN_RE = /^[A-Za-z0-9._~-]{12,256}$/;
const MAX_SAVED_KEYS = 50;
const easyMcpHome = process.env.EASY_MCP_HOME || path.join(os.homedir(), '.easy-mcp');
const configFile = path.join(easyMcpHome, 'config.json');
const pidFile = path.join(easyMcpHome, 'server.pid');
const keysFile = path.join(easyMcpHome, 'keys.json');
const tokenFile = path.join(easyMcpHome, 'token');
const recentFile = path.join(easyMcpHome, 'recent-projects.json');

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return {}; }
}
function saveConfig(patch) {
  const tmp = `${configFile}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') tightenWin32Acl(easyMcpHome, { isDir: true });
    fs.writeFileSync(tmp, JSON.stringify({ ...loadConfig(), ...patch }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, configFile);
    if (process.platform !== 'win32') fs.chmodSync(configFile, 0o600);
    else tightenWin32Acl(configFile, { isDir: false, onWarn: (m) => pushServerLog('warn', 'server', m) });
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw new HttpError(500, `Failed to save config: ${err?.message || 'write error'}`);
  }
}
function writePrivateFile(filePath, content) {
  fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') tightenWin32Acl(easyMcpHome, { isDir: true });
  const tmp = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  if (process.platform !== 'win32') fs.chmodSync(filePath, 0o600);
  else tightenWin32Acl(filePath, { isDir: false, onWarn: (m) => pushServerLog('warn', 'server', m) });
}
function registerRedactSecret(secret) {
  if (typeof secret === 'string' && secret.length >= 8 && !REDACT_SECRETS.includes(secret)) {
    REDACT_SECRETS.push(secret);
  }
}

const TOKEN_EXPLICIT_OVERRIDE = process.env.EASY_MCP_TOKEN_EXPLICIT === '1' || !!argValue('--token', '');
let TOKEN = process.env.EASY_MCP_TOKEN || argValue('--token', '');
let keyStore = { activeKeyId: null, keys: [] };
let tokenSource = 'saved'; // 'saved' | 'ephemeral' | 'cli'
let activeKeyId = null;

function getPersistentActiveKey() {
  return keyStore.keys.find(k => k.id === keyStore.activeKeyId) || keyStore.keys[0] || null;
}
function saveKeyStore() {
  try {
    writePrivateFile(keysFile, JSON.stringify(keyStore, null, 2) + '\n');
    const active = getPersistentActiveKey();
    if (active && active.token) writePrivateFile(tokenFile, active.token + '\n');
  } catch {}
}
function applyRuntimeToken(nextToken, source, keyId) {
  TOKEN = nextToken;
  tokenSource = source;
  activeKeyId = keyId || null;
  registerRedactSecret(nextToken);
}
function restorePersistentToken() {
  const k = getPersistentActiveKey();
  if (k) applyRuntimeToken(k.token, 'saved', k.id);
}
function loadKeyStore(fallbackToken) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(keysFile, 'utf8')); } catch {}
  const cleaned = [];
  const seenTokens = new Set();
  if (raw && Array.isArray(raw.keys)) {
    for (const item of raw.keys) {
      if (!item || typeof item !== 'object') continue;
      const tok = String(item.token || '').trim();
      if (!VALID_TOKEN_RE.test(tok) || seenTokens.has(tok)) continue;
      seenTokens.add(tok);
      const id = (typeof item.id === 'string' && item.id.trim()) ? item.id.trim() : ('key_' + crypto.randomBytes(6).toString('hex'));
      const name = String(item.name || 'Saved Key').trim().slice(0, 60) || 'Saved Key';
      const createdAt = (typeof item.createdAt === 'string' && item.createdAt) ? item.createdAt : new Date().toISOString();
      cleaned.push({ id, name, token: tok, createdAt });
      if (cleaned.length >= MAX_SAVED_KEYS) break;
    }
  }
  if (!cleaned.length) {
    let initial = VALID_TOKEN_RE.test(String(fallbackToken || '').trim()) ? String(fallbackToken).trim() : '';
    if (!initial) {
      try {
        const fromDisk = fs.readFileSync(tokenFile, 'utf8').trim();
        if (VALID_TOKEN_RE.test(fromDisk)) initial = fromDisk;
      } catch {}
    }
    if (!initial) initial = crypto.randomBytes(24).toString('hex');
    cleaned.push({ id: 'key_default', name: 'Default Token', token: initial, createdAt: new Date().toISOString() });
    keyStore = { activeKeyId: 'key_default', keys: cleaned };
    saveKeyStore();
  } else {
    const requestedActive = raw && typeof raw.activeKeyId === 'string' && cleaned.some(k => k.id === raw.activeKeyId)
      ? raw.activeKeyId
      : cleaned[0].id;
    keyStore = { activeKeyId: requestedActive, keys: cleaned };
  }
  for (const k of keyStore.keys) registerRedactSecret(k.token);
}

loadKeyStore(!TOKEN_EXPLICIT_OVERRIDE ? TOKEN : '');
if (TOKEN_EXPLICIT_OVERRIDE && TOKEN) {
  applyRuntimeToken(TOKEN, 'cli', null);
} else {
  restorePersistentToken();
}

// Scrub internal bootstrap secrets from server process.env so child shells never inherit them
delete process.env.EASY_MCP_TOKEN;
delete process.env.EASY_MCP_TOKEN_EXPLICIT;
delete process.env.EASY_MCP_LAUNCH_CMD;

// Per-process secret for the local dashboard control plane (/api/*).
const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
registerRedactSecret(ADMIN_SECRET);

let INCLUDE_TOKEN_IN_LINK = loadConfig().includeTokenInLink === true;
let CLOUDFLARE_ROTATE_TOKEN = loadConfig().cloudflareRotateToken === true;

let DISABLE_SHELL = !args.includes('--enable-shell') && process.env.EASY_MCP_ENABLE_SHELL !== '1';
let READ_ONLY = args.includes('--read-only') || process.env.EASY_MCP_READ_ONLY === '1';
let SKIP_JAIL = args.includes('--dangerously-skip-jail') || process.env.EASY_MCP_SKIP_JAIL === '1';
let PROTECT_SECRETS = !args.includes('--allow-secrets') && process.env.EASY_MCP_PROTECT_SECRETS !== '0';
let ALLOW_QUERY_TOKEN = args.includes('--allow-query-token') || process.env.EASY_MCP_ALLOW_QUERY_TOKEN === '1';
let AUDIT_LOG_ENABLED = args.includes('--audit-log') || process.env.EASY_MCP_AUDIT_LOG === '1' || loadConfig().auditLogEnabled === true;
let CONFIRM_WRITES = args.includes('--confirm-writes') || process.env.EASY_MCP_CONFIRM_WRITES === '1' || loadConfig().confirmWrites === true;
const rawTunnelIdleMin = argValue('--tunnel-idle-minutes', process.env.EASY_MCP_TUNNEL_IDLE_MINUTES ?? loadConfig().tunnelIdleMinutes ?? '0');
let TUNNEL_IDLE_MINUTES = Math.max(0, Math.min(1440, Number.isFinite(Number(rawTunnelIdleMin)) ? Math.floor(Number(rawTunnelIdleMin)) : 0));
let lastMcpActivityAt = Date.now();
let projectRoot = path.resolve(process.env.EASY_MCP_PROJECT || findPositionalArg(args) || process.cwd());

const MAX_GLOBAL_PRESETS = 100;
const MAX_PROJECT_PRESETS = 100;
const MAX_PRESET_PROJECTS = 200;

function presetProjectKey(dir = projectRoot) {
  const canon = realpathOrAncestor(path.resolve(String(dir || projectRoot)));
  return process.platform === 'win32' ? canon.toLowerCase() : canon;
}

function normalizePresetMap(raw, limit = 100) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= limit) break;
    try {
      const clean = validatePresetEntry(k, v);
      out[clean.name] = clean.argv;
      count++;
    } catch {}
  }
  return out;
}

function loadPresetsDetailed(dir = projectRoot) {
  const cfg = loadConfig();
  const globalPresets = normalizePresetMap(cfg.presets, MAX_GLOBAL_PRESETS);
  const projectKey = presetProjectKey(dir);
  const rawAllProj = (cfg.projectPresets && typeof cfg.projectPresets === 'object' && !Array.isArray(cfg.projectPresets))
    ? cfg.projectPresets
    : {};
  let rawProj = rawAllProj[projectKey];
  if (!rawProj && process.platform === 'win32') {
    for (const [k, v] of Object.entries(rawAllProj)) {
      if (k.toLowerCase() === projectKey) { rawProj = v; break; }
    }
  }
  const projectPresets = normalizePresetMap(rawProj, MAX_PROJECT_PRESETS);
  const effectivePresets = { ...globalPresets, ...projectPresets };
  return { globalPresets, projectPresets, effectivePresets, projectKey };
}

function loadPresets() {
  return loadPresetsDetailed().effectivePresets;
}

function saveScopedPreset({ scope, name, originalName, argv }) {
  if (scope !== 'global' && scope !== 'project') {
    throw new HttpError(400, 'scope must be "project" or "global"');
  }
  let clean;
  try {
    clean = validatePresetEntry(name, argv);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  const cfg = loadConfig();
  const orig = typeof originalName === 'string' ? originalName.trim() : '';

  if (scope === 'global') {
    const next = normalizePresetMap(cfg.presets, MAX_GLOBAL_PRESETS);
    if (orig && orig !== clean.name) delete next[orig];
    if (!Object.prototype.hasOwnProperty.call(next, clean.name) && Object.keys(next).length >= MAX_GLOBAL_PRESETS) {
      throw new HttpError(400, `Maximum of ${MAX_GLOBAL_PRESETS} global presets reached`);
    }
    next[clean.name] = clean.argv;
    saveConfig({ presets: next });
  } else {
    const key = presetProjectKey(projectRoot);
    const rawAllProj = (cfg.projectPresets && typeof cfg.projectPresets === 'object' && !Array.isArray(cfg.projectPresets))
      ? { ...cfg.projectPresets }
      : {};
    let existingBucket = rawAllProj[key];
    if (process.platform === 'win32') {
      for (const k of Object.keys(rawAllProj)) {
        if (k !== key && k.toLowerCase() === key) {
          existingBucket = existingBucket || rawAllProj[k];
          delete rawAllProj[k];
        }
      }
    }
    const cur = normalizePresetMap(existingBucket, MAX_PROJECT_PRESETS);
    if (orig && orig !== clean.name) delete cur[orig];
    if (!Object.prototype.hasOwnProperty.call(cur, clean.name) && Object.keys(cur).length >= MAX_PROJECT_PRESETS) {
      throw new HttpError(400, `Maximum of ${MAX_PROJECT_PRESETS} presets per project reached`);
    }
    if (!Object.prototype.hasOwnProperty.call(rawAllProj, key) && Object.keys(rawAllProj).length >= MAX_PRESET_PROJECTS) {
      throw new HttpError(400, `Maximum of ${MAX_PRESET_PROJECTS} project preset workspaces reached`);
    }
    rawAllProj[key] = cur;
    cur[clean.name] = clean.argv;
    saveConfig({ projectPresets: rawAllProj });
  }
  broadcastToolsListChanged();
  pushServerLog('info', 'server', `Preset saved (${scope}): ${clean.name} -> ${clean.argv.join(' ')}`);
  return { ...loadPresetsDetailed(), saved: clean };
}

function deleteScopedPreset({ scope, name }) {
  if (scope !== 'global' && scope !== 'project') {
    throw new HttpError(400, 'scope must be "project" or "global"');
  }
  const targetName = String(name || '').trim();
  if (!targetName) throw new HttpError(400, 'Preset name is required');
  const cfg = loadConfig();
  let removed = false;

  if (scope === 'global') {
    const next = normalizePresetMap(cfg.presets, MAX_GLOBAL_PRESETS);
    if (Object.prototype.hasOwnProperty.call(next, targetName)) {
      delete next[targetName];
      removed = true;
      saveConfig({ presets: next });
    }
  } else {
    const key = presetProjectKey(projectRoot);
    const rawAllProj = (cfg.projectPresets && typeof cfg.projectPresets === 'object' && !Array.isArray(cfg.projectPresets))
      ? { ...cfg.projectPresets }
      : {};
    let existingBucket = rawAllProj[key];
    if (process.platform === 'win32') {
      for (const k of Object.keys(rawAllProj)) {
        if (k !== key && k.toLowerCase() === key) {
          existingBucket = existingBucket || rawAllProj[k];
          delete rawAllProj[k];
        }
      }
    }
    const cur = normalizePresetMap(existingBucket, MAX_PROJECT_PRESETS);
    if (Object.prototype.hasOwnProperty.call(cur, targetName)) {
      delete cur[targetName];
      removed = true;
      if (Object.keys(cur).length === 0) delete rawAllProj[key];
      else rawAllProj[key] = cur;
      saveConfig({ projectPresets: rawAllProj });
    }
  }
  if (!removed) throw new HttpError(404, `Preset "${targetName}" not found in ${scope} scope`);
  broadcastToolsListChanged();
  pushServerLog('info', 'server', `Preset deleted (${scope}): ${targetName}`);
  return loadPresetsDetailed();
}

async function detectPresetSuggestionsAsync(rootDir = projectRoot) {
  const suggestions = [];
  const seenNames = new Set();
  const addSuggestion = (name, argv, source) => {
    const cleanName = String(name || '').trim().replace(/[^A-Za-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!cleanName || seenNames.has(cleanName)) return;
    try {
      const valid = validatePresetEntry(cleanName, argv);
      seenNames.add(valid.name);
      suggestions.push({ name: valid.name, argv: valid.argv, source });
    } catch {}
  };

  try {
    const pkgRaw = await fs.promises.readFile(path.join(rootDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw);
    const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
    let pm = 'npm';
    try { await fs.promises.access(path.join(rootDir, 'pnpm-lock.yaml')); pm = 'pnpm'; } catch {
      try { await fs.promises.access(path.join(rootDir, 'yarn.lock')); pm = 'yarn'; } catch {}
    }
    for (const s of scripts.slice(0, 12)) {
      const argv = (pm === 'npm' && (s === 'test' || s === 'start')) ? ['npm', s] : [pm, 'run', s];
      addSuggestion(s, argv, `package.json (${pm})`);
    }
  } catch {}

  try {
    await fs.promises.access(path.join(rootDir, 'pyproject.toml'));
    addSuggestion('pytest', ['pytest'], 'pyproject.toml');
  } catch {
    try {
      await fs.promises.access(path.join(rootDir, 'pytest.ini'));
      addSuggestion('pytest', ['pytest'], 'pytest.ini');
    } catch {}
  }

  try {
    await fs.promises.access(path.join(rootDir, 'Cargo.toml'));
    addSuggestion('cargo-test', ['cargo', 'test'], 'Cargo.toml');
    addSuggestion('cargo-build', ['cargo', 'build'], 'Cargo.toml');
  } catch {}

  try {
    await fs.promises.access(path.join(rootDir, 'go.mod'));
    addSuggestion('go-test', ['go', 'test', './...'], 'go.mod');
  } catch {}

  try {
    const mk = (await fs.promises.readFile(path.join(rootDir, 'Makefile'), 'utf8')).slice(0, 16384);
    const targets = [...mk.matchAll(/^([A-Za-z0-9_.-]+)\s*:/gm)].map(m => m[1]).filter(t => !t.startsWith('.')).slice(0, 8);
    for (const t of targets) {
      addSuggestion(t, ['make', t], 'Makefile');
    }
  } catch {}

  try {
    const entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
    const names = entries.filter(e => e.isFile()).map(e => e.name);
    const dotnetFile = names.find(n => /\.(sln|csproj|fsproj)$/i.test(n));
    if (dotnetFile) {
      addSuggestion('dotnet-build', ['dotnet', 'build', '--nologo', '-v', 'minimal'], dotnetFile);
      addSuggestion('dotnet-test', ['dotnet', 'test', '--nologo'], dotnetFile);
      addSuggestion('dotnet-format', ['dotnet', 'format', '--verify-no-changes'], dotnetFile);
    }
    if (names.includes('pom.xml')) {
      addSuggestion('mvn-test', ['mvn', 'test'], 'pom.xml');
      addSuggestion('mvn-build', ['mvn', 'package', '-DskipTests'], 'pom.xml');
    }
    if (names.includes('build.gradle') || names.includes('build.gradle.kts')) {
      const src = names.includes('build.gradle.kts') ? 'build.gradle.kts' : 'build.gradle';
      addSuggestion('gradle-test', ['gradle', 'test'], src);
      addSuggestion('gradle-build', ['gradle', 'build'], src);
    }
    if (names.includes('CMakeLists.txt')) {
      addSuggestion('cmake-build', ['cmake', '--build', 'build'], 'CMakeLists.txt');
      addSuggestion('ctest', ['ctest', '--test-dir', 'build', '--output-on-failure'], 'CMakeLists.txt');
    }
  } catch {}

  return suggestions;
}

function loadDisabledTools() {
  const raw = loadConfig().disabledTools;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter(x => typeof x === 'string' && x.length > 0));
}
const disabledTools = loadDisabledTools();
function saveDisabledTools() {
  saveConfig({ disabledTools: [...disabledTools].sort() });
}

function loadRecents() {
  try {
    const list = JSON.parse(fs.readFileSync(recentFile, 'utf8'));
    return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
  } catch { return []; }
}
function saveRecents() {
  try {
    fs.mkdirSync(path.dirname(recentFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(recentFile, JSON.stringify(recentProjects.slice(0, 12), null, 2), { mode: 0o600 });
  } catch {}
}
const recentProjects = [...new Set([projectRoot, ...loadRecents()])].slice(0, 12);

const profileManager = createProfileManager({
  easyMcpHome,
  projectKeyOf: presetProjectKey,
  onLog: (level, text) => pushServerLog(level || 'info', 'server', text)
});

function stopActiveReplSessions(reason = '') {
  if (typeof toolRegistry !== 'undefined' && toolRegistry && toolRegistry.cliRunner) {
    toolRegistry.cliRunner.stopAllReplSessions(reason || 'reset');
  }
}

async function setProjectAsync(p) {
  const abs = path.resolve(String(p));
  let st;
  try { st = await fs.promises.stat(abs); } catch { st = null; }
  if (!st || !st.isDirectory()) throw new Error(`Not a folder: ${p}`);
  const changed = abs !== projectRoot;
  projectRoot = abs;
  const i = recentProjects.indexOf(abs);
  if (i >= 0) recentProjects.splice(i, 1);
  recentProjects.unshift(abs);
  if (recentProjects.length > 12) recentProjects.length = 12;
  saveRecents();
  if (changed) {
    stopActiveReplSessions('project-changed');
    if (toolRegistry && typeof toolRegistry.clearCommandDedupCache === 'function') {
      toolRegistry.clearCommandDedupCache();
    }
    const switched = profileManager.handleProjectChanged(projectRoot);
    if (switched.switched) {
      pushServerLog('info', 'server', `Auto-switched profile to "${switched.profile.name}" for active folder ${projectRoot}`);
    }
    broadcastToolsListChanged();
    broadcastResourcesListChanged();
  }
  scheduleDashboardPush('project');
  return projectRoot;
}

function removeRecentProject(p) {
  const target = String(p || '');
  if (!target) throw new Error('Missing workspace path');
  const abs = path.resolve(target);
  if (abs === projectRoot || target === projectRoot) {
    throw new Error('Cannot remove the currently active workspace');
  }
  const before = recentProjects.length;
  for (let i = recentProjects.length - 1; i >= 0; i--) {
    const entry = recentProjects[i];
    if (entry === target || path.resolve(entry) === abs) {
      recentProjects.splice(i, 1);
    }
  }
  const removed = recentProjects.length !== before;
  if (removed) saveRecents();
  return { removed, recentProjects };
}

// ---------------------------------------------------------------------------
// Activity stats, sessions, security guard, snapshots, tools, tunnel, OAuth
// ---------------------------------------------------------------------------
let startedAt = Date.now();
let totalCalls = 0;
let totalErrors = 0;
let callSeq = 0;
const recentCalls = [];
const inFlightCalls = new Map();
const transportErrors = [];

const SESSION_IDLE_MS = 45 * 60 * 1000;
const SESSION_PROBE_IDLE_MS = 15 * 60 * 1000;
const MAX_MCP_SESSIONS = 50;
const MAX_SSE_SESSIONS = 50;
const MAX_RPC_BATCH = 25;

const sseSessions = new Map();
// sessionId -> { token, kind, clientId, scope, scopes } (bound to the originating auth context)
const sseSessionTokens = new Map();
const mcpSessions = new Map();
const sseSessionMeta = new Map();
const sessionEvents = [];

function logSessionEvent(kind, action, id) {
  sessionEvents.unshift({ ts: new Date().toISOString(), kind, action, id: String(id).slice(0, 8) });
  if (sessionEvents.length > 60) sessionEvents.length = 60;
  scheduleDashboardPush('sessions');
}
function noteSessionActivity(sessionId) {
  if (!sessionId) return;
  const m = mcpSessions.get(sessionId) || sseSessionMeta.get(sessionId);
  if (m) { m.lastActivity = Date.now(); m.calls = (m.calls || 0) + 1; }
}
function pruneIdleSessions() {
  const now = Date.now();
  for (const [id, m] of mcpSessions) {
    const idleLimit = (m.calls || 0) > 0 ? SESSION_IDLE_MS : SESSION_PROBE_IDLE_MS;
    if (now - (m.lastActivity || m.createdAt) > idleLimit) {
      mcpSessions.delete(id);
      logSessionEvent('streamable-http', 'expired', id);
    }
  }
  if (mcpSessions.size > MAX_MCP_SESSIONS) {
    const oldest = [...mcpSessions.entries()].sort((a, b) => (a[1].lastActivity || a[1].createdAt) - (b[1].lastActivity || b[1].createdAt));
    for (const [id] of oldest.slice(0, mcpSessions.size - MAX_MCP_SESSIONS)) {
      mcpSessions.delete(id);
      logSessionEvent('streamable-http', 'evicted', id);
    }
  }
}
function closeSseSession(sessionId, action = 'closed') {
  const sseRes = sseSessions.get(sessionId);
  const meta = sseSessionMeta.get(sessionId);
  const hadAny = sseSessions.delete(sessionId) | sseSessionTokens.delete(sessionId) | sseSessionMeta.delete(sessionId);
  if (sseRes) {
    try { if (!sseRes.writableEnded && !sseRes.destroyed) sseRes.end(); } catch {}
  }
  if (hadAny) logSessionEvent(meta?.kind || 'sse', action, sessionId);
  return !!hadAny;
}
function clearTrackedSessions() {
  const count = mcpSessions.size + sseSessions.size;
  for (const res of sseSessions.values()) { try { res.end(); } catch {} }
  sseSessions.clear();
  sseSessionTokens.clear();
  mcpSessions.clear();
  sseSessionMeta.clear();
  sessionEvents.length = 0;
  return count;
}
function broadcastToolsListChanged() {
  const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`;
  for (const res of sseSessions.values()) {
    try { res.write(payload); } catch {}
  }
  scheduleDashboardPush('tools');
}
function broadcastResourcesListChanged() {
  const payload = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' })}\n\n`;
  for (const res of sseSessions.values()) {
    try { res.write(payload); } catch {}
  }
}

function recordTransportError(req, status, message, extra = {}) {
  let cleanPath = '';
  try {
    const rawUrl = String(req?.url || '');
    cleanPath = rawUrl.split('?')[0].replace(/^(\/mcp)\/[^/]+$/, '$1/<token>');
  } catch {}
  transportErrors.unshift({
    ts: new Date().toISOString(),
    method: String(req?.method || ''),
    path: cleanPath || '/',
    status: Number(status) || 0,
    message: String(message || 'Transport error').slice(0, 400),
    bytes: Number(extra.bytes ?? req?.headers?.['content-length'] ?? 0) || 0,
    host: String(req?.headers?.host || '').slice(0, 120),
    ua: String(req?.headers?.['user-agent'] || '').slice(0, 120)
  });
  if (transportErrors.length > 60) transportErrors.length = 60;
  pushServerLog('error', 'http', `${String(req?.method || 'REQ')} ${cleanPath || '/'} -> HTTP ${Number(status) || 0}: ${String(message || 'Transport error').slice(0, 240)}`);
}

const RESULT_PREVIEW_TOOLS = new Set([
  'execute_command', 'run_preset', 'background_job',
  'project_summary', 'list_directory', 'find_files', 'get_file_info', 'git',
  'dotnet_build', 'dotnet_test', 'dotnet_format', 'dotnet_project',
  'cargo_check', 'cargo_build', 'cargo_test', 'cargo_lint',
  'node_script', 'node_test', 'node_typecheck',
  'python_test', 'python_lint', 'python_typecheck',
  'available_paths', 'execute',
  'batch', 'read_batch'
]);

function recordCall(tool, ok, ms, extra = {}) {
  lastMcpActivityAt = Date.now();
  totalCalls++;
  if (!ok) totalErrors++;
  let argsStr = '';
  try { argsStr = JSON.stringify(extra.args ?? {}); } catch { argsStr = String(extra.args); }
  const fullArgs = redactLogSecrets(argsStr).slice(0, 20000);
  const fullError = extra.error ? redactLogSecrets(String(extra.error)).slice(0, 20000) : '';
  const fullResult = (ok && RESULT_PREVIEW_TOOLS.has(tool) && extra.result != null)
    ? redactLogSecrets(String(extra.result)).slice(0, 20000)
    : '';
  const summary = redactLogSecrets(extra.summary || formatCallSummary(tool, extra.args, extra.meta));
  const callId = extra.id || ++callSeq;
  const ts = extra.ts || new Date().toISOString();
  recentCalls.unshift({
    id: callId,
    ts,
    tool,
    ok,
    ms,
    summary: String(summary || '').slice(0, 300),
    meta: extra.meta || null,
    args: fullArgs.slice(0, 400),
    error: fullError.slice(0, 600),
    argsFull: fullArgs,
    errorFull: fullError,
    resultFull: fullResult,
    sessionId: extra.sessionId ? String(extra.sessionId).slice(0, 8) : '',
    source: extra.source || 'MCP',
    ua: String(extra.userAgent || '').slice(0, 200)
  });
  if (recentCalls.length > 150) recentCalls.length = 150;
  auditLogger.write({
    ts,
    callId,
    tool,
    ok,
    ms,
    source: extra.source || 'MCP',
    authKind: extra.authKind || '',
    scope: extra.scope || '',
    clientId: extra.clientId || '',
    summary,
    error: ok ? '' : fullError.split(/\r?\n/)[0]
  });
  const logText = ok
    ? `$ ${tool} — ${String(summary || tool).slice(0, 220)} (${ms} ms)`
    : `$ ${tool} — FAILED (${ms} ms): ${fullError.split(/\r?\n/)[0].slice(0, 240)}`;
  pushServerLog(ok ? 'ok' : 'error', 'tool', logText, { callId });
  noteSessionActivity(extra.sessionId);
}

const ephemeralTokens = createEphemeralTokenStore({
  onChange: () => scheduleDashboardPush('security')
});

const auditLogger = createAuditLogger({
  easyMcpHome,
  isEnabled: () => AUDIT_LOG_ENABLED,
  redact: redactLogSecrets,
  onWarn: (msg) => pushServerLog('warn', 'server', msg)
});

const approvalGate = createApprovalGate({
  onChange: () => scheduleDashboardPush('approvals'),
  redact: redactLogSecrets
});

const pathGuard = createPathGuard({
  getProjectRoot: () => projectRoot,
  isSkipJail: () => SKIP_JAIL,
  isDisableShell: () => DISABLE_SHELL,
  isProtectSecrets: () => PROTECT_SECRETS,
  onIgnoreProblem: (problem) => pushServerLog('error', 'server', `.easy-mcpignore cannot be applied: ${problem}. All file access is blocked until it is fixed.`)
});

const snapshots = createSnapshotStore({
  pathGuard,
  getProjectRoot: () => projectRoot,
  pushServerLog
});

const toolRegistry = createToolRegistry({
  pathGuard,
  snapshots,
  getProjectRoot: () => projectRoot,
  setProjectAsync,
  isReadOnly: () => READ_ONLY,
  isDisableShell: () => DISABLE_SHELL,
  isSkipJail: () => SKIP_JAIL,
  isProtectSecrets: () => PROTECT_SECRETS,
  getDisabledTools: () => disabledTools,
  getActiveProfile: () => profileManager.getActiveProfile(),
  loadPresets,
  redactSecrets: redactLogSecrets,
  onLog: (level, text) => pushServerLog(level || 'info', 'server', text),
  nextCallId: () => ++callSeq,
  onJobsChanged: () => { scheduleDashboardPush('jobs'); },
  onJobActivity: () => scheduleDashboardPush('jobs'),
  onReplStateChanged: () => scheduleDashboardPush('repl'),
  onCallStarted: (entry) => {
    inFlightCalls.set(entry.id, entry);
    scheduleDashboardPush('calls');
  },
  onBatchProgress: () => scheduleDashboardPush('batch'),
  onCallCompleted: (name, ok, ms, extra) => {
    inFlightCalls.delete(extra.id);
    recordCall(name, ok, ms, extra);
    scheduleDashboardPush('calls');
  }
});

let oauth = null;

function rotateMasterToken({ revokeOAuthAndSessions = true, saveToActiveKey = true, ephemeral = false } = {}) {
  const fresh = crypto.randomBytes(24).toString('hex');
  if (ephemeral) {
    applyRuntimeToken(fresh, 'ephemeral', null);
  } else if (saveToActiveKey) {
    const current = getPersistentActiveKey();
    if (current) {
      current.token = fresh;
      current.createdAt = new Date().toISOString();
      keyStore.activeKeyId = current.id;
      saveKeyStore();
      applyRuntimeToken(fresh, 'saved', current.id);
    } else {
      const entry = { id: 'key_' + crypto.randomBytes(6).toString('hex'), name: 'Default Token', token: fresh, createdAt: new Date().toISOString() };
      keyStore.keys.push(entry);
      keyStore.activeKeyId = entry.id;
      saveKeyStore();
      applyRuntimeToken(fresh, 'saved', entry.id);
    }
  } else {
    applyRuntimeToken(fresh, 'ephemeral', null);
  }
  let closedSessions = 0;
  let revokedClients = 0;
  let revokedTokens = 0;
  let revokedEphemeral = 0;
  if (revokeOAuthAndSessions) {
    closedSessions = clearTrackedSessions();
    if (oauth) ({ revokedClients, revokedTokens } = oauth.revokeAllOAuthState());
    revokedEphemeral = ephemeralTokens.revokeAll();
  }
  console.log(`Security: master token rotated (${ephemeral ? 'ephemeral' : 'persistent'}; closed ${closedSessions} session(s), revoked ${revokedClients} OAuth client(s) / ${revokedTokens} OAuth token(s) / ${revokedEphemeral} ephemeral token(s))`);
  return { closedSessions, revokedClients, revokedTokens, revokedEphemeral };
}

const tunnel = createTunnelManager({
  easyMcpHome,
  pidFile,
  port: PORT,
  loadConfig,
  saveConfig,
  getProjectRoot: () => projectRoot,
  realpathOrAncestor: pathGuard.realpathOrAncestor,
  getToken: () => TOKEN,
  getTokenSource: () => tokenSource,
  getTokenExplicitOverride: () => TOKEN_EXPLICIT_OVERRIDE,
  restorePersistentToken,
  rotateMasterToken,
  getCloudflareRotateToken: () => CLOUDFLARE_ROTATE_TOKEN,
  getIncludeTokenInLink: () => INCLUDE_TOKEN_IN_LINK,
  pushServerLog,
  origConsoleWarn,
  origConsoleError,
  onStateChanged: () => scheduleDashboardPush('tunnel')
});

// ---------------------------------------------------------------------------
// HTTP plumbing & Auth
// ---------------------------------------------------------------------------
function sendJson(res, code, obj) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    try { res.end(); } catch {}
    return;
  }
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, maxBytes = 10_000_000, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;
    const armTimer = () => {
      if (timer) clearTimeout(timer);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(new HttpError(408, 'Request body read timed out'));
          try { req.destroy(); } catch {}
        }, timeoutMs);
      }
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    armTimer();
    req.on('data', d => {
      if (settled) return;
      armTimer();
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        finish(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', err => finish(err));
    req.on('aborted', () => finish(new HttpError(400, 'Request aborted')));
  });
}

async function readJsonBody(req, maxBytes = 10_000_000) {
  const raw = await readBody(req, maxBytes);
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

oauth = createOAuthManager({
  easyMcpHome,
  version: VERSION,
  port: PORT,
  getPort: () => boundPort,
  getMasterToken: () => TOKEN,
  getPublicUrl: () => tunnel.getPublicUrl(),
  sendJson,
  readBody,
  pushServerLog,
  onStateChanged: () => scheduleDashboardPush('oauth')
});

const bearerFailLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 20, maxGlobal: 60 });

const PUBLIC_PATHS = new Set([
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/.well-known/oauth-protected-resource',
  '/oauth/register',
  '/oauth/authorize',
  '/oauth/authorize/status',
  '/oauth/authorize/complete',
  '/oauth/token'
]);
function isPublicPath(p) {
  return PUBLIC_PATHS.has(p) || p.startsWith('/.well-known/oauth-protected-resource/');
}

function bearerOf(req, url) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7);
  if (req.headers['x-easy-mcp-token']) return req.headers['x-easy-mcp-token'];
  if (ALLOW_QUERY_TOKEN) {
    const qTok = url && url.searchParams.get('token');
    if (qTok) return qTok;
  }
  return req._pathToken || '';
}

const ALL_MASTER_SCOPES = new Set(['mcp', 'mcp:read', 'mcp:write', 'mcp:shell']);
function authorized(req, url) {
  if (!TOKEN) return null; // fail closed
  const given = bearerOf(req, url);
  if (given) {
    if (safeEqual(given, TOKEN)) {
      return { ok: true, kind: 'master', clientId: null, scope: 'mcp', scopes: ALL_MASTER_SCOPES };
    }
  }
  // Ephemeral RAM-only SSE session tokens are bound to their sessionId and passed
  // on the SSE endpoint URL (/messages?sessionId=...&token=... or /mcp?sessionId=...&token=...).
  const sid = url.searchParams.get('sessionId');
  const sseAuth = sid ? sseSessionTokens.get(sid) : null;
  const sseGiven = given || (sseAuth ? (url.searchParams.get('token') || '') : '');
  if (sseAuth && sseGiven && safeEqual(sseGiven, sseAuth.token)) {
    return {
      ok: true,
      kind: sseAuth.kind || 'sse',
      clientId: sseAuth.clientId || null,
      scope: sseAuth.scope,
      scopes: sseAuth.scopes
    };
  }
  if (!given) return null;
  const eph = ephemeralTokens.verify(given);
  if (eph) return eph;
  return oauth.verifyOAuthBearer(given);
}

const tunnelIdleWatchdog = createTunnelIdleWatchdog({
  getTunnelMode: () => tunnel.getTunnelMode(),
  stopTunnel: () => {
    tunnel.stopTunnel();
    tunnel.setTunnelStatus('Stopped automatically after idle timeout', 'info');
    scheduleDashboardPush('tunnel');
  },
  getIdleMinutes: () => TUNNEL_IDLE_MINUTES,
  getLastActivityTs: () => lastMcpActivityAt,
  onIdleStop: (mins, mode) => {
    pushServerLog('info', 'tunnel', `Auto-stopped ${mode} tunnel after ${mins} minute(s) of MCP inactivity`);
  }
});

// ---------------------------------------------------------------------------
// Dashboard restart helpers
// ---------------------------------------------------------------------------
function softRestart() {
  approvalGate.denyAll('Server soft-restarted');
  stopActiveReplSessions('soft-restart');
  toolRegistry.resetJobs();
  clearTrackedSessions();
  recentCalls.length = 0;
  snapshots.clearSnapshots();
  transportErrors.length = 0;
  serverLogs.length = 0;
  logSeq = 0;
  totalCalls = 0;
  totalErrors = 0;
  startedAt = Date.now();
  console.log('Dashboard: quick restart (sessions, history and jobs cleared)');
  scheduleDashboardPush('restart');
}

function scheduleFullRestart() {
  const launcher = path.join(__dirname, '..', 'easy-mcp.js');
  const tMode = tunnel.getTunnelMode();
  const cmd = fs.existsSync(launcher)
    ? [
        process.execPath,
        launcher,
        projectRoot,
        '--port', String(boundPort || PORT),
        '--no-open',
        ...(READ_ONLY ? ['--read-only'] : []),
        ...(!DISABLE_SHELL ? ['--enable-shell'] : []),
        ...(!PROTECT_SECRETS ? ['--allow-secrets'] : []),
        ...(SKIP_JAIL ? ['--dangerously-skip-jail'] : []),
        ...(ALLOW_QUERY_TOKEN ? ['--allow-query-token'] : []),
        ...(AUDIT_LOG_ENABLED ? ['--audit-log'] : []),
        ...(CONFIRM_WRITES ? ['--confirm-writes'] : []),
        ...(TUNNEL_IDLE_MINUTES > 0 ? ['--tunnel-idle-minutes', String(TUNNEL_IDLE_MINUTES)] : []),
        ...(tMode === 'none' ? ['--no-tunnel'] : [])
      ]
    : [process.execPath, path.join(__dirname, 'index.js'), ...process.argv.slice(2)];
  const restartEnv = { ...process.env };
  delete restartEnv.EASY_MCP_TUNNEL;
  if (TOKEN_EXPLICIT_OVERRIDE && TOKEN) {
    restartEnv.EASY_MCP_TOKEN = TOKEN;
    restartEnv.EASY_MCP_TOKEN_EXPLICIT = '1';
  } else {
    delete restartEnv.EASY_MCP_TOKEN;
    delete restartEnv.EASY_MCP_TOKEN_EXPLICIT;
  }
  const helper = [
    "const cp=require('child_process');",
    "setTimeout(()=>{ try {",
    "const c=cp.spawn(process.argv[1],process.argv.slice(2),{detached:true,stdio:'ignore',windowsHide:true,env:process.env});",
    "c.unref(); } catch(e){ console.error('restart spawn failed:',e.message); } }, 1500);"
  ].join('\n');
  try {
    const p = spawn(process.execPath, ['-e', helper, ...cmd], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: restartEnv
    });
    p.unref();
  } catch (err) {
    console.error('Could not schedule restart:', err.message);
  }
  console.log('Dashboard: full restart requested — process will exit');
  stopActiveReplSessions('full-restart');
  closeAllDashboardSse();
  setTimeout(() => {
    try { tunnel.stopTunnel(); } catch {}
    tunnelIdleWatchdog.stop();
  approvalGate.denyAll('Server shutting down');
  tunnel.clearPidFile();
    oauth.saveOAuthSync();
    try {
      server.close(() => process.exit(0));
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch { process.exit(0); }
    setTimeout(() => process.exit(0), 500).unref();
  }, 300);
}

// ---------------------------------------------------------------------------
// Dashboard state & MCP JSON-RPC
// ---------------------------------------------------------------------------
function dashboardData() {
  pruneIdleSessions();
  const { approvedClients, pendingApprovals, oauthActiveAccessTokens, oauthActiveRefreshTokens } = oauth.getDashboardOAuthState();
  const exposedTools = toolRegistry.toolList();
  const exposedNames = new Set(exposedTools.map(t => t.name));
  const sessions = [
    ...[...mcpSessions.entries()].map(([id, m]) => ({
      kind: 'streamable-http', id: id.slice(0, 8),
      createdAt: new Date(m.createdAt).toISOString(),
      lastActivity: new Date(m.lastActivity || m.createdAt).toISOString(),
      calls: m.calls || 0,
      _ts: m.lastActivity || m.createdAt
    })),
    ...[...sseSessionMeta.entries()].map(([id, m]) => ({
      kind: m.kind, id: id.slice(0, 8),
      createdAt: new Date(m.createdAt).toISOString(),
      lastActivity: new Date(m.lastActivity || m.createdAt).toISOString(),
      calls: m.calls || 0,
      _ts: m.lastActivity || m.createdAt
    }))
  ].sort((a, b) => b._ts - a._ts).map(({ _ts, ...s }) => s);

  const activeKeyObj = activeKeyId ? keyStore.keys.find(k => k.id === activeKeyId) : null;
  const publicUrl = tunnel.getPublicUrl();
  const tunnelError = tunnel.getTunnelError();
  const tunnelErrorSeverity = tunnel.getTunnelErrorSeverity();
  const presetsInfo = loadPresetsDetailed();
  const replSessions = toolRegistry.cliRunner ? toolRegistry.cliRunner.listReplSessions() : [];
  const profilesSummary = profileManager.getSummary(projectRoot, { replRunningCount: replSessions.length });
  const profilesState = profileManager.getState();

  return {
    status: 'online',
    version: VERSION,
    project: projectRoot,
    recentProjects,
    readOnly: READ_ONLY,
    disableShell: DISABLE_SHELL,
    skipJail: SKIP_JAIL,
    protectSecrets: PROTECT_SECRETS,
    allowQueryToken: ALLOW_QUERY_TOKEN,
    auditLogEnabled: AUDIT_LOG_ENABLED,
    auditLogPath: auditLogger.logPath,
    confirmWrites: CONFIRM_WRITES,
    tunnelIdleMinutes: TUNNEL_IDLE_MINUTES,
    projectIgnore: pathGuard.getProjectIgnoreSummary(),
    ephemeralTokens: ephemeralTokens.list(),
    pendingToolApprovals: approvalGate.listPending(),
    profilesSummary,
    profilesState,
    replSessions,
    globalPresets: presetsInfo.globalPresets,
    projectPresets: presetsInfo.projectPresets,
    effectivePresets: presetsInfo.effectivePresets,
    presetsCount: Object.keys(presetsInfo.effectivePresets).length,
    toolsCount: exposedTools.length,
    toolLabels: FRIENDLY_TOOL_NAMES,
    toolCategories: TOOL_CATEGORIES,
    allTools: toolRegistry.TOOLS.map(t => {
      const vis = toolRegistry.getToolVisibility(t);
      return {
        name: t.name,
        category: t.category || 'Other',
        summary: toolRegistry.toolSummaryOf(t),
        description: t.description,
        write: !!t.write,
        shell: !!(t.shell || t.name === 'background_job'),
        profileExec: !!t.profileExec,
        profileKinds: t.profileKinds || null,
        profileBlocked: !!vis.profileBlocked,
        profileBlockReason: vis.profileBlockReason || null,
        policyHidden: !!vis.policyHidden,
        params: toolRegistry.toolParamsOf(t),
        disabled: disabledTools.has(t.name),
        hidden: !exposedNames.has(t.name)
      };
    }),
    activeSessions: sessions.length,
    sessions,
    sessionEvents: sessionEvents.slice(0, 30),
    startedAt: new Date(startedAt).toISOString(),
    totalCalls,
    totalErrors,
    inFlightCalls: [...inFlightCalls.values()].sort((a, b) => b.id - a.id).map(c => ({
      id: c.id,
      ts: c.ts,
      tool: c.tool,
      summary: c.summary,
      elapsedMs: Date.now() - c.startedAt,
      sessionId: c.sessionId,
      source: c.source,
      ...(c.totalSteps != null ? { totalSteps: c.totalSteps } : {}),
      ...(Array.isArray(c.liveSteps) ? { liveSteps: c.liveSteps } : {})
    })),
    transportErrors: transportErrors.slice(0, 40),
    jobs: [...toolRegistry.jobs.values()].map(j => ({
      id: j.id,
      command: j.command,
      pid: j.pid ?? null,
      status: j.status,
      exitCode: j.exitCode ?? null,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt ?? null
    })),
    tunnelMode: tunnel.getTunnelMode(),
    cloudflareProtocol: tunnel.getCloudflareProtocol(),
    tunnelError: tunnelError || null,
    tunnelErrorSeverity: tunnelError ? (tunnelErrorSeverity || 'error') : null,
    mcpBaseUrl: publicUrl ? `${publicUrl}/mcp` : null,
    mcpUrl: publicUrl ? `${publicUrl}/mcp${TOKEN ? '/' + TOKEN : ''}` : null,
    includeTokenInLink: INCLUDE_TOKEN_IN_LINK,
    cloudflareRotateToken: CLOUDFLARE_ROTATE_TOKEN,
    tokenSource,
    activeKeyId,
    activeKeyName: activeKeyObj ? activeKeyObj.name : null,
    persistentKeyId: keyStore.activeKeyId,
    savedKeys: keyStore.keys.map(k => ({
      id: k.id,
      name: k.name,
      token: k.token,
      createdAt: k.createdAt,
      isPersistentActive: k.id === keyStore.activeKeyId,
      isRuntimeActive: safeEqual(k.token, TOKEN)
    })),
    pendingOAuthRequests: pendingApprovals,
    oauthApprovedClients: approvedClients.length,
    oauthClients: approvedClients,
    oauthActiveAccessTokens,
    oauthActiveRefreshTokens,
    oauthActiveTokens: oauthActiveAccessTokens + oauthActiveRefreshTokens,
    masterToken: TOKEN,
    serverLogs: serverLogs.slice(-250),
    recentCalls: recentCalls.map(({ argsFull, errorFull, resultFull, ua, ...summary }) => {
      const snap = snapshots.getSnapshotMeta(summary.id);
      const compactMeta = ((summary.tool === 'batch' || summary.tool === 'read_batch') && summary.meta && typeof summary.meta === 'object')
        ? { ...summary.meta, steps: undefined }
        : summary.meta;
      return {
        ...summary,
        meta: compactMeta,
        canRevert: snap.canRevert,
        reverted: snap.reverted,
        partialReverted: snap.partialReverted,
        revertedCount: snap.revertedCount,
        totalEntryCount: snap.totalEntryCount
      };
    })
  };
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

const RPC_DEDUP_TTL_MS = 60000;
const RPC_DEDUP_MAX = 200;
const recentRpcCalls = new Map();

function pruneRecentRpcCalls() {
  const now = Date.now();
  for (const [k, entry] of recentRpcCalls.entries()) {
    if (!entry.inFlight && now - entry.ts > RPC_DEDUP_TTL_MS) {
      recentRpcCalls.delete(k);
    }
  }
  while (recentRpcCalls.size > RPC_DEDUP_MAX) {
    const oldestKey = recentRpcCalls.keys().next().value;
    if (oldestKey === undefined) break;
    recentRpcCalls.delete(oldestKey);
  }
}

async function handleRpc(msg, sessionId, source, userAgent, authCtx, signal = null, rpcOpts = {}) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize': {
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        return fail(-32602, 'Invalid params: expected object with protocolVersion');
      }
      const pv = params.protocolVersion;
      if (typeof pv !== 'string' || !SUPPORTED_PROTOCOL_VERSIONS.has(pv)) {
        return fail(-32602, `Unsupported protocolVersion ${JSON.stringify(pv)}. Supported: ${[...SUPPORTED_PROTOCOL_VERSIONS].join(', ')}`);
      }
      const presetNames = Object.keys(loadPresets());
      const { profile: activeProfile, effReadOnly, effDisableShell } = toolRegistry.getEffectivePolicy();
      const policyNotes = [`Active profile: ${activeProfile.name}`];
      if (activeProfile.kind === 'csharp') {
        policyNotes.push('Use structured dotnet_build, dotnet_test, dotnet_format, and dotnet_project tools for .NET workflows');
      } else if (activeProfile.kind === 'rust') {
        policyNotes.push('Use structured cargo_check, cargo_build, cargo_test, and cargo_lint tools for Rust / Cargo workflows');
      } else if (activeProfile.kind === 'node') {
        policyNotes.push('Use structured node_script, node_test, and node_typecheck tools for Node.js / TypeScript workflows');
      } else if (activeProfile.kind === 'python') {
        policyNotes.push('Use structured python_test, python_lint, and python_typecheck tools for Python workflows');
      } else if (activeProfile.kind === 'cli_restricted') {
        policyNotes.push('Restricted CLI Sandbox profile is active; call available_paths to inspect configured CLI executables and use execute to run them instead of arbitrary shell');
      }
      if (effReadOnly) {
        policyNotes.push(activeProfile.readOnlyOverride === 'force_read_only' && !READ_ONLY
          ? `Read-Only mode is enforced by profile "${activeProfile.name}" (file writes and command execution are disabled)`
          : 'Read-Only mode is ON (file writes and command execution are disabled)');
      }
      if (effDisableShell) {
        if (activeProfile.kind === 'csharp') {
          policyNotes.push('Arbitrary shell is OFF by profile; prefer dotnet_build, dotnet_test, dotnet_format, and dotnet_project');
        } else if (activeProfile.kind === 'rust') {
          policyNotes.push('Arbitrary shell is OFF by profile; prefer cargo_check, cargo_build, cargo_test, and cargo_lint');
        } else if (activeProfile.kind === 'node') {
          policyNotes.push('Arbitrary shell is OFF by profile; prefer node_script, node_test, and node_typecheck');
        } else if (activeProfile.kind === 'python') {
          policyNotes.push('Arbitrary shell is OFF by profile; prefer python_test, python_lint, and python_typecheck');
        } else if (activeProfile.kind === 'cli_restricted') {
          policyNotes.push('Arbitrary shell is OFF by profile; use available_paths and execute for allowlisted CLI executables');
        } else if (presetNames.length) {
          policyNotes.push(`Arbitrary shell is OFF; use run_preset (${presetNames.join(', ')}) for allowlisted commands`);
        } else {
          policyNotes.push('Arbitrary shell is OFF (ask the user to enable Shell in the Easy MCP dashboard if command execution is needed)');
        }
      }
      const exposedTools = toolRegistry.toolList(authCtx);
      const hasReadBatch = exposedTools.some(t => t.name === 'read_batch');
      const hasBatch = exposedTools.some(t => t.name === 'batch');
      const protocolRules = [
        'Always read files (read_file/read_files) before editing them',
        'For edit_file/edit_files, prefer old_text + new_text with 2–3 lines of surrounding context and never combine old_text with start_line/end_line/insert_after_line',
        hasReadBatch
          ? 'Prefer read_batch for parallel read-only exploration; use batch only when combining mutations'
          : (hasBatch ? 'Prefer batch meta tool for read only tasks' : ''),
        'Long-running commands automatically detach to background_job (default 10s, max 25s, cannot be disabled); never re-run a detached command — poll background_job(action: "status", id) until finished, and use background_job(action: "start") directly for dev servers or watchers',
        'On Windows, pass shell: "powershell" to execute_command when using pipes, regexes, or complex quoting'
      ].filter(Boolean);
      const instructions = [
        `Active project workspace: ${projectRoot}`,
        ...policyNotes,
        ...protocolRules
      ].join('. ') + '.';
      return reply({
        protocolVersion: pv,
        capabilities: {
          tools: { listChanged: true },
          prompts: { listChanged: true },
          resources: { subscribe: false, listChanged: true }
        },
        serverInfo: { name: 'Easy MCP', version: VERSION },
        instructions
      });
    }
    case 'notifications/initialized':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list': {
      if (params !== undefined && params !== null) {
        if (typeof params !== 'object' || Array.isArray(params)) {
          return fail(-32602, 'Invalid params: expected object');
        }
        const keys = Object.keys(params);
        for (const k of keys) {
          if (k !== 'cursor') return fail(-32602, `Invalid params: unexpected property "${k}"`);
        }
        if (params.cursor !== undefined && params.cursor !== null) {
          return fail(-32602, 'Invalid cursor');
        }
      }
      return reply({ tools: toolRegistry.toolList(authCtx) });
    }
    case 'tools/call': {
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        return fail(-32602, 'Invalid params: expected object with name and arguments');
      }
      if (typeof params.name !== 'string' || !params.name.trim()) {
        return fail(-32602, 'Invalid params: name must be a non-empty string');
      }
      if (params.arguments !== undefined && (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
        return fail(-32602, 'Invalid params: arguments must be an object');
      }
      pruneRecentRpcCalls();
      let callSig = '';
      try {
        callSig = crypto.createHash('sha256')
          .update(JSON.stringify({ name: params.name, arguments: params.arguments ?? {} }))
          .digest('hex')
          .slice(0, 16);
      } catch {}
      const authKey = sessionId || (authCtx?.clientId ? `client:${authCtx.clientId}` : 'master');
      const rpcKey = (id !== undefined && id !== null && callSig)
        ? `${authKey}:${typeof id}:${String(id)}:${callSig}`
        : '';
      if (rpcKey) {
        const existing = recentRpcCalls.get(rpcKey);
        if (existing) {
          if (existing.inFlight) {
            pushServerLog('warn', 'server', `Coalesced in-flight duplicate JSON-RPC tools/call id=${String(id)} (${params.name})`);
            const coalescedResult = await existing.promise;
            return reply(coalescedResult);
          }
          if (sessionId && (Date.now() - existing.ts <= RPC_DEDUP_TTL_MS)) {
            pushServerLog('warn', 'server', `Coalesced duplicate JSON-RPC tools/call id=${String(id)} (${params.name})`);
            return reply(existing.result);
          }
        }
      }
      const rawProgressToken = params._meta ? params._meta.progressToken : null;
      const progressToken = (typeof rawProgressToken === 'string' || (typeof rawProgressToken === 'number' && Number.isFinite(rawProgressToken)))
        ? rawProgressToken
        : null;
      const stopProgress = (progressToken !== null && typeof rpcOpts.startProgress === 'function')
        ? rpcOpts.startProgress(progressToken, params.name)
        : null;
      const execPromise = (async () => {
        try {
          lastMcpActivityAt = Date.now();
          if (CONFIRM_WRITES) {
            const toolMeta = toolRegistry.TOOLS.find(t => t.name === params.name) || null;
            if (requiresApprovalForCall(params.name, params.arguments, toolMeta, (n) => toolRegistry.TOOLS.find(t => t.name === n) || null)) {
              const summary = formatCallSummary(params.name, params.arguments, null);
              pushServerLog('warn', 'server', `Awaiting dashboard approval for ${params.name}: ${summary}`);
              const decision = await approvalGate.requestApproval({
                tool: params.name,
                args: params.arguments,
                summary,
                source,
                authCtx,
                signal
              });
              if (!decision.approved) {
                recordCall(params.name, false, 0, {
                  args: params.arguments,
                  error: decision.reason || 'Tool call denied by user',
                  sessionId,
                  source,
                  userAgent,
                  authKind: authCtx?.kind,
                  scope: authCtx?.scope,
                  clientId: authCtx?.clientId
                });
                return { content: [{ type: 'text', text: `Error: ${decision.reason || 'Tool call denied by user'}` }], isError: true };
              }
            }
          }
          const res = await toolRegistry.callToolDetailed(params.name, params.arguments, sessionId, source, userAgent, authCtx, { signal });
          return { content: [{ type: 'text', text: res.text }], isError: !!res.isError };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
        } finally {
          if (typeof stopProgress === 'function') {
            try { stopProgress(); } catch {}
          }
        }
      })();
      if (rpcKey) {
        recentRpcCalls.set(rpcKey, { inFlight: true, promise: execPromise, ts: Date.now() });
        pruneRecentRpcCalls();
      }
      const rpcResult = await execPromise;
      if (rpcKey) {
        recentRpcCalls.set(rpcKey, { inFlight: false, result: rpcResult, ts: Date.now() });
        pruneRecentRpcCalls();
      }
      return reply(rpcResult);
    }
    case 'prompts/list': {
      if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
        return fail(-32003, 'Insufficient OAuth scope for prompts/list (requires "mcp:read")');
      }
      return reply({ prompts: toolRegistry.listPrompts() });
    }
    case 'prompts/get': {
      if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
        return fail(-32003, 'Insufficient OAuth scope for prompts/get (requires "mcp:read")');
      }
      if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.name !== 'string' || !params.name.trim()) {
        return fail(-32602, 'Invalid params: expected object with non-empty name');
      }
      try {
        const res = await toolRegistry.getPrompt(params.name, params.arguments);
        return reply(res);
      } catch (err) {
        return fail(-32602, err.message);
      }
    }
    case 'resources/list': {
      if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
        return fail(-32003, 'Insufficient OAuth scope for resources/list (requires "mcp:read")');
      }
      return reply({ resources: await toolRegistry.listResources() });
    }
    case 'resources/templates/list': {
      if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
        return fail(-32003, 'Insufficient OAuth scope for resources/templates/list (requires "mcp:read")');
      }
      return reply({ resourceTemplates: toolRegistry.listResourceTemplates() });
    }
    case 'resources/read': {
      if (authCtx && authCtx.scopes && !scopeAllowsRead(authCtx.scopes)) {
        return fail(-32003, 'Insufficient OAuth scope for resources/read (requires "mcp:read")');
      }
      if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.uri !== 'string' || !params.uri.trim()) {
        return fail(-32602, 'Invalid params: expected object with non-empty uri');
      }
      try {
        const res = await toolRegistry.readResource(params.uri);
        return reply(res);
      } catch (err) {
        return fail(-32002, err.message);
      }
    }
    default:
      return id === undefined ? null : fail(-32601, `Method not found: ${method}`);
  }
}

function openSseStream(req, res, { kind, idBytes, padProxy, pingMs, pingEvent, endpointOf, authCtx, existingSessionId = '' }) {
  if (req.socket) {
    req.socket.setTimeout(0);
    req.socket.setKeepAlive(true, 10000);
    req.socket.setNoDelay(true);
  }
  if (typeof res.setTimeout === 'function') res.setTimeout(0);
  const headers = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': padProxy ? 'no-cache, no-transform' : 'no-cache',
    Connection: 'keep-alive'
  };
  if (padProxy) headers['X-Accel-Buffering'] = 'no';
  if (existingSessionId) headers['Mcp-Session-Id'] = existingSessionId;
  res.writeHead(200, headers);

  const sseId = existingSessionId || crypto.randomBytes(idBytes).toString('hex');
  const sseToken = crypto.randomBytes(16).toString('hex');
  if (sseSessions.has(sseId)) {
    closeSseSession(sseId, 'replaced');
  }
  if (sseSessions.size >= MAX_SSE_SESSIONS) {
    const oldest = [...sseSessionMeta.entries()].sort((a, b) => (a[1].lastActivity || a[1].createdAt) - (b[1].lastActivity || b[1].createdAt));
    for (const [oldId] of oldest.slice(0, sseSessions.size - MAX_SSE_SESSIONS + 1)) {
      const oldRes = sseSessions.get(oldId);
      const oldKind = sseSessionMeta.get(oldId)?.kind || 'sse';
      sseSessions.delete(oldId);
      sseSessionTokens.delete(oldId);
      sseSessionMeta.delete(oldId);
      try { oldRes?.end(); } catch {}
      logSessionEvent(oldKind, 'evicted', oldId);
    }
  }
  sseSessions.set(sseId, res);
  sseSessionTokens.set(sseId, {
    token: sseToken,
    kind: authCtx?.kind || 'master',
    clientId: authCtx?.clientId || null,
    scope: authCtx?.scope || 'mcp',
    scopes: authCtx?.scopes || ALL_MASTER_SCOPES
  });
  sseSessionMeta.set(sseId, { kind, createdAt: Date.now(), lastActivity: Date.now(), calls: 0 });
  logSessionEvent(kind, 'opened', sseId);

  let closed = false;
  let ping = null;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (ping) clearInterval(ping);
    if (sseSessions.get(sseId) === res) {
      sseSessions.delete(sseId);
      sseSessionTokens.delete(sseId);
      if (sseSessionMeta.delete(sseId)) logSessionEvent(kind, 'closed', sseId);
    }
  };

  try {
    if (padProxy) res.write(`: ${' '.repeat(4096)}\n\n`);
    res.write(`event: endpoint\ndata: ${endpointOf(sseId, sseToken)}\n\n`);
  } catch {
    cleanup();
    return;
  }

  ping = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return cleanup();
    try {
      res.write(': ping\n\n');
      if (pingEvent) res.write('event: ping\ndata: {}\n\n');
    } catch {
      cleanup();
    }
  }, pingMs);

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
      const pathTokenMatch = url.pathname.match(/^\/mcp\/([^/]+)$/);
      if (pathTokenMatch) {
        req._pathToken = decodeURIComponent(pathTokenMatch[1]);
        url.pathname = '/mcp';
      }
    } catch {
      throw new HttpError(400, 'Malformed request URL');
    }

    const publicUrl = tunnel.getPublicUrl();
    const listenPort = server.address()?.port || PORT;

    // Browser-to-localhost hardening
    if (req.headers['access-control-request-private-network'] === 'true') { res.writeHead(403); return res.end(); }
    if (!hostAllowed(req, listenPort, publicUrl)) { res.writeHead(403); return res.end(); }
    if (isLoopbackHost(req.headers.host, listenPort) && req.method !== 'GET' && req.method !== 'HEAD' && req.headers['sec-fetch-site'] === 'cross-site') {
      res.writeHead(403);
      return res.end();
    }

    const corsPath = url.pathname === '/mcp' || url.pathname === '/sse' || url.pathname === '/messages' || url.pathname.startsWith('/.well-known/');
    if (corsPath) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE, HEAD');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, x-easy-mcp-token, mcp-protocol-version, mcp-method, mcp-name, *');
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, *');
      res.setHeader('Access-Control-Max-Age', '86400');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const isAdminRoute = url.pathname === '/'
      || url.pathname === '/dashboard'
      || url.pathname === '/dashboard/style.css'
      || url.pathname === '/dashboard/app.js'
      || url.pathname.startsWith('/api/');

    if (isAdminRoute) {
      if (!isLocalAdminRequest(req, listenPort)) return sendJson(res, 404, { error: 'Not found' });
      if (url.pathname.startsWith('/api/') && !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
    } else if (!isPublicPath(url.pathname)) {
      const rateKey = getClientRateKey(req, { tunnelMode: tunnel.getTunnelMode() });
      const isProtectedTransport = url.pathname === '/mcp' || url.pathname === '/sse' || url.pathname === '/messages' || url.pathname === '/call';
      // Check per-key rate limit before auth so a single brute-forcing client is blocked,
      // while deferring the global cap to unauthenticated/failed requests so random internet
      // scanners cannot DoS an active authenticated AI session.
      const keyPreCheck = bearerFailLimiter.checkKeyOnly(rateKey);
      if (!keyPreCheck.allowed) {
        if (isProtectedTransport) recordTransportError(req, 429, 'Rate limit exceeded (too many authentication failures)');
        res.setHeader('Retry-After', String(keyPreCheck.retryAfterSec));
        return sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many authentication failures, try again in a minute' });
      }

      const authCtx = authorized(req, url);
      if (!authCtx) {
        const globalPreCheck = bearerFailLimiter.check(rateKey);
        if (!globalPreCheck.allowed) {
          if (isProtectedTransport) recordTransportError(req, 429, 'Rate limit exceeded (too many authentication failures)');
          res.setHeader('Retry-After', String(globalPreCheck.retryAfterSec));
          return sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many authentication failures, try again in a minute' });
        }
        const failRes = bearerFailLimiter.record(rateKey);
        if (!failRes.allowed) {
          if (isProtectedTransport) recordTransportError(req, 429, 'Rate limit exceeded (too many authentication failures)');
          res.setHeader('Retry-After', String(failRes.retryAfterSec));
          return sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many authentication failures, try again in a minute' });
        }
        const given = bearerOf(req, url);
        const hasToken = !!given;
        if (isProtectedTransport) {
          if (url.pathname === '/mcp' && !hasToken && ['GET', 'HEAD', 'POST'].includes(req.method)) {
            pushServerLog('info', 'http', `${req.method} /mcp -> HTTP 401 (OAuth discovery / client probe)`);
            logSessionEvent('mcp', 'oauth-probe', rateKey);
          } else if (hasToken && oauth.isExpiredOAuthToken(given)) {
            const cleanPath = String(url.pathname || '/').replace(/^(\/mcp)\/[^/]+$/, '$1/<token>');
            pushServerLog('warn', 'http', `${req.method} ${cleanPath} -> HTTP 401 (Expired OAuth access token — awaiting refresh)`);
            logSessionEvent('oauth', 'token-expired', rateKey);
          } else {
            recordTransportError(req, 401, hasToken ? 'Unauthorized (invalid or expired token)' : 'Unauthorized (missing bearer token)');
          }
        }
        if (url.pathname === '/mcp') {
          const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + listenPort}`;
          res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
        }
        if (req.method === 'HEAD') {
          res.writeHead(401);
          return res.end();
        }
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
      req._auth = authCtx;
    }

    if (await oauth.handleOAuthRoute(req, res, url)) {
      return;
    }

    // Dashboard routes
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; script-src-elem 'self'; script-src-attr 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
      });
      return res.end(DASHBOARD_HTML.replace('__EASY_MCP_ADMIN__', ADMIN_SECRET));
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/style.css') {
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(DASHBOARD_CSS);
    }
    if (req.method === 'GET' && url.pathname === '/dashboard/app.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(DASHBOARD_JS);
    }

    // Admin API routes
    if (req.method === 'GET' && url.pathname === '/api/events') {
      if (req.socket) {
        req.socket.setTimeout(0);
        req.socket.setKeepAlive(true, 10000);
        req.socket.setNoDelay(true);
      }
      if (typeof res.setTimeout === 'function') res.setTimeout(0);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      if (dashboardSseClients.size >= MAX_DASHBOARD_SSE) {
        const oldest = dashboardSseClients.values().next().value;
        if (oldest) closeDashboardSseClient(oldest);
      }
      const client = { res, keepAlive: null };
      dashboardSseClients.add(client);
      const cleanup = () => closeDashboardSseClient(client);
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      try {
        res.write(`event: ready\ndata: ${JSON.stringify({ seq: dashboardPushSeq })}\n\n`);
      } catch {
        cleanup();
        return;
      }
      client.keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) return cleanup();
        try { res.write(': keepalive\n\n'); } catch { cleanup(); }
      }, 20000);
      if (typeof client.keepAlive.unref === 'function') client.keepAlive.unref();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      return sendJson(res, 200, dashboardData());
    }
    if (req.method === 'GET' && url.pathname === '/api/call-details') {
      const id = Number(url.searchParams.get('id'));
      const live = inFlightCalls.get(id);
      if (live) {
        return sendJson(res, 200, {
          running: true,
          id: live.id,
          ts: live.ts,
          tool: live.tool,
          summary: live.summary,
          elapsedMs: Date.now() - live.startedAt,
          sessionId: live.sessionId,
          source: live.source,
          ua: live.ua,
          args: live.argsFull || live.args || '{}',
          output: redactLogSecrets(stripAnsi(live.liveLog || '')),
          detachedJobId: live.detachedJobId || null
        });
      }
      const c = recentCalls.find(x => x.id === id);
      if (!c) return sendJson(res, 404, { error: 'Call not found' });
      const snap = snapshots.getSnapshotMeta(c.id);
      return sendJson(res, 200, {
        running: false,
        id: c.id, ts: c.ts, tool: c.tool, ok: c.ok, ms: c.ms,
        summary: c.summary, meta: c.meta,
        sessionId: c.sessionId, source: c.source, ua: c.ua,
        args: c.argsFull, error: c.errorFull, result: c.resultFull || '',
        ...snap
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/revert-call') {
      const body = await readJsonBody(req);
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) return sendJson(res, 400, { success: false, error: 'Valid numeric call id is required' });
      try {
        const opts = Array.isArray(body.entryIndices) ? { entryIndices: body.entryIndices } : {};
        const result = await snapshots.revertCallSnapshotAsync(id, !!body.force, opts);
        if (toolRegistry && typeof toolRegistry.clearCommandDedupCache === 'function') {
          toolRegistry.clearCommandDedupCache();
        }
        scheduleDashboardPush('revert');
        return sendJson(res, 200, { success: true, ...result });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, conflict: !!err.conflict, conflicts: err.conflicts || undefined, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/restart') {
      const { mode } = await readJsonBody(req);
      if (mode !== 'soft' && mode !== 'hard') return sendJson(res, 400, { success: false, error: 'mode must be soft or hard' });
      if (mode === 'soft') {
        softRestart();
        return sendJson(res, 200, { success: true, mode: 'soft', reload: true });
      }
      sendJson(res, 200, { success: true, mode: 'hard', reload: true, tunnelUrlChanges: tunnel.getTunnelMode() !== 'none' });
      scheduleFullRestart();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/set-project') {
      const { path: p } = await readJsonBody(req);
      try { await setProjectAsync(p); return sendJson(res, 200, { success: true, project: projectRoot }); }
      catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/remove-recent-project') {
      const { path: p } = await readJsonBody(req);
      try {
        const out = removeRecentProject(p);
        scheduleDashboardPush('project');
        return sendJson(res, 200, { success: true, ...out });
      } catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/pick-folder') {
      const ac = new AbortController();
      req.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const result = await pickFolderNative(projectRoot, { signal: ac.signal });
      if (result.status === 'ok') {
        try { await setProjectAsync(result.path); return sendJson(res, 200, { success: true, status: 'ok', project: projectRoot }); }
        catch (err) { return sendJson(res, 400, { success: false, status: 'error', error: err.message }); }
      }
      return sendJson(res, 200, { success: false, status: result.status, error: result.error || null });
    }
    if (req.method === 'POST' && url.pathname === '/api/pick-file') {
      let body = {};
      try { body = await readJsonBody(req); } catch {}
      const initDir = (body && typeof body.initialDir === 'string' && body.initialDir.trim())
        ? body.initialDir.trim()
        : projectRoot;
      const ac = new AbortController();
      req.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const result = await pickFileNative(initDir, { signal: ac.signal });
      if (result.status === 'ok') {
        return sendJson(res, 200, { success: true, status: 'ok', path: result.path });
      }
      return sendJson(res, 200, { success: false, status: result.status, path: null, error: result.error || null });
    }
    if (req.method === 'POST' && url.pathname === '/api/set-tunnel') {
      const { mode } = await readJsonBody(req);
      try {
        await tunnel.setTunnel(mode);
        return sendJson(res, 200, {
          success: !tunnel.getTunnelError(),
          tunnelMode: tunnel.getTunnelMode(),
          publicUrl: tunnel.getPublicUrl() || null,
          error: tunnel.getTunnelError() || null
        });
      } catch (err) {
        return sendJson(res, 200, { success: false, tunnelMode: tunnel.getTunnelMode(), error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readJsonBody(req);
      let toolsChanged = false;
      if (typeof body.readOnly === 'boolean') { READ_ONLY = body.readOnly; toolsChanged = true; }
      if (typeof body.disableShell === 'boolean') { DISABLE_SHELL = body.disableShell; toolsChanged = true; }
      if (typeof body.skipJail === 'boolean') { SKIP_JAIL = body.skipJail; toolsChanged = true; }
      if (typeof body.protectSecrets === 'boolean') { PROTECT_SECRETS = body.protectSecrets; }
      if (typeof body.allowQueryToken === 'boolean') { ALLOW_QUERY_TOKEN = body.allowQueryToken; }
      if (typeof body.auditLogEnabled === 'boolean') {
        AUDIT_LOG_ENABLED = body.auditLogEnabled;
        saveConfig({ auditLogEnabled: AUDIT_LOG_ENABLED });
      }
      if (typeof body.confirmWrites === 'boolean') {
        CONFIRM_WRITES = body.confirmWrites;
        saveConfig({ confirmWrites: CONFIRM_WRITES });
        if (!CONFIRM_WRITES) approvalGate.denyAll('Interactive write confirmation turned off');
      }
      if (body.tunnelIdleMinutes !== undefined) {
        const mins = Number(body.tunnelIdleMinutes);
        if (!Number.isFinite(mins) || mins < 0 || mins > 1440) {
          return sendJson(res, 400, { success: false, error: 'tunnelIdleMinutes must be between 0 and 1440' });
        }
        TUNNEL_IDLE_MINUTES = Math.floor(mins);
        lastMcpActivityAt = Date.now();
        saveConfig({ tunnelIdleMinutes: TUNNEL_IDLE_MINUTES });
      }
      if (typeof body.includeTokenInLink === 'boolean') {
        INCLUDE_TOKEN_IN_LINK = body.includeTokenInLink;
        saveConfig({ includeTokenInLink: INCLUDE_TOKEN_IN_LINK });
      }
      if (typeof body.cloudflareRotateToken === 'boolean') {
        CLOUDFLARE_ROTATE_TOKEN = body.cloudflareRotateToken;
        saveConfig({ cloudflareRotateToken: CLOUDFLARE_ROTATE_TOKEN });
      }
      if (body.cloudflareProtocol === 'auto' || body.cloudflareProtocol === 'http2') {
        try {
          await tunnel.setCloudflareProtocol(body.cloudflareProtocol);
        } catch (err) {
          return sendJson(res, 400, { success: false, error: err.message });
        }
      }
      if (Array.isArray(body.disabledTools)) {
        const validNames = new Set(toolRegistry.TOOLS.map(t => t.name));
        disabledTools.clear();
        for (const n of body.disabledTools) {
          if (typeof n === 'string' && validNames.has(n)) disabledTools.add(n);
        }
        saveDisabledTools();
        toolsChanged = true;
      }
      if (toolsChanged) broadcastToolsListChanged();
      scheduleDashboardPush('settings');
      return sendJson(res, 200, {
        success: true,
        readOnly: READ_ONLY,
        disableShell: DISABLE_SHELL,
        skipJail: SKIP_JAIL,
        protectSecrets: PROTECT_SECRETS,
        allowQueryToken: ALLOW_QUERY_TOKEN,
        auditLogEnabled: AUDIT_LOG_ENABLED,
        confirmWrites: CONFIRM_WRITES,
        tunnelIdleMinutes: TUNNEL_IDLE_MINUTES,
        includeTokenInLink: INCLUDE_TOKEN_IN_LINK,
        cloudflareRotateToken: CLOUDFLARE_ROTATE_TOKEN,
        cloudflareProtocol: tunnel.getCloudflareProtocol(),
        disabledTools: [...disabledTools]
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/tools') {
      const body = await readJsonBody(req);
      const enabled = !!body.enabled;
      const validMap = new Map(toolRegistry.TOOLS.map(t => [t.name, t]));
      let changed = false;
      if (typeof body.name === 'string') {
        const toolObj = validMap.get(body.name);
        if (!toolObj) return sendJson(res, 400, { success: false, error: `Unknown tool: ${body.name}` });
        const vis = toolRegistry.getToolVisibility(toolObj);
        if (vis.profileBlocked || vis.policyHidden) {
          return sendJson(res, 400, {
            success: false,
            error: vis.profileBlocked
              ? `Tool "${body.name}" is blocked by the active profile and cannot be toggled.`
              : `Tool "${body.name}" is hidden by current dashboard settings and cannot be toggled.`
          });
        }
        if (enabled) changed = disabledTools.delete(body.name);
        else if (!disabledTools.has(body.name)) { disabledTools.add(body.name); changed = true; }
      } else if (typeof body.category === 'string') {
        for (const t of toolRegistry.TOOLS) {
          if ((t.category || 'Other') !== body.category) continue;
          const vis = toolRegistry.getToolVisibility(t);
          if (vis.profileBlocked || vis.policyHidden) continue;
          if (enabled) { if (disabledTools.delete(t.name)) changed = true; }
          else { if (!disabledTools.has(t.name)) { disabledTools.add(t.name); changed = true; } }
        }
      } else if (Array.isArray(body.names)) {
        for (const n of body.names) {
          const toolObj = validMap.get(n);
          if (!toolObj) continue;
          const vis = toolRegistry.getToolVisibility(toolObj);
          if (vis.profileBlocked || vis.policyHidden) continue;
          if (enabled) { if (disabledTools.delete(n)) changed = true; }
          else { if (!disabledTools.has(n)) { disabledTools.add(n); changed = true; } }
        }
      } else {
        return sendJson(res, 400, { success: false, error: 'Provide name, category, or names with enabled boolean' });
      }
      if (changed) {
        saveDisabledTools();
        broadcastToolsListChanged();
        scheduleDashboardPush('tools');
      }
      return sendJson(res, 200, { success: true, disabledTools: [...disabledTools], toolsCount: toolRegistry.toolList().length });
    }
    if (req.method === 'GET' && url.pathname === '/api/job-logs') {
      const id = url.searchParams.get('id') || '';
      const info = toolRegistry.getJobLog(id);
      if (!info) return sendJson(res, 404, { success: false, error: 'Job not found' });
      return sendJson(res, 200, { success: true, ...info });
    }
    if (req.method === 'GET' && url.pathname === '/api/presets/suggestions') {
      const suggestions = await detectPresetSuggestionsAsync(projectRoot);
      return sendJson(res, 200, { success: true, suggestions });
    }
    if (req.method === 'POST' && url.pathname === '/api/presets/save') {
      const body = await readJsonBody(req);
      try {
        const argv = Array.isArray(body.argv) ? body.argv : parsePresetCommand(body.command);
        const result = saveScopedPreset({
          scope: body.scope || 'project',
          name: body.name,
          originalName: body.originalName,
          argv
        });
        return sendJson(res, 200, {
          success: true,
          saved: result.saved,
          globalPresets: result.globalPresets,
          projectPresets: result.projectPresets,
          effectivePresets: result.effectivePresets
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/presets/delete') {
      const body = await readJsonBody(req);
      try {
        const result = deleteScopedPreset({ scope: body.scope || 'project', name: body.name });
        return sendJson(res, 200, {
          success: true,
          globalPresets: result.globalPresets,
          projectPresets: result.projectPresets,
          effectivePresets: result.effectivePresets
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/presets/test') {
      const body = await readJsonBody(req);
      try {
        const info = loadPresetsDetailed();
        const name = String(body.name || '').trim();
        let argv = null;
        if (body.scope === 'global') argv = info.globalPresets[name];
        else if (body.scope === 'project') argv = info.projectPresets[name];
        else if (name) argv = info.effectivePresets[name];
        if (!argv) return sendJson(res, 404, { success: false, error: `Unknown preset: ${name || '(empty)'}` });
        const t0 = Date.now();
        const r = await toolRegistry.runPresetDirect(argv, 30000);
        const ms = Date.now() - t0;
        const cleanOut = redactLogSecrets(String(r.output || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ''));
        return sendJson(res, 200, {
          success: true,
          name,
          exitCode: r.exitCode,
          output: cleanOut.slice(0, 15000),
          ms
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/profiles') {
      const pState = profileManager.getState();
      const replSessions = toolRegistry.cliRunner ? toolRegistry.cliRunner.listReplSessions() : [];
      const cliPathStatuses = {};
      for (const prof of Object.values(pState.profiles || {})) {
        if (prof.kind !== 'cli_restricted' || !Array.isArray(prof.cliTools)) continue;
        for (const entry of prof.cliTools) {
          const k = `${prof.id}::${String(entry.identifier || '').toLowerCase()}`;
          cliPathStatuses[k] = await toolRegistry.cliRunner.checkEntryStatus(entry);
        }
      }
      return sendJson(res, 200, {
        success: true,
        ...pState,
        summary: profileManager.getSummary(projectRoot, { replRunningCount: replSessions.length }),
        replSessions,
        cliPathStatuses
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/activate') {
      const body = await readJsonBody(req);
      try {
        const result = profileManager.activateProfile(body.id, {
          pinToProject: !!body.pinToProject,
          projectRoot
        });
        if (result.changed) {
          stopActiveReplSessions('profile-switch');
          broadcastToolsListChanged();
          pushServerLog('info', 'server', `Switched active profile to "${result.profile.name}" (${result.profile.id})`);
        }
        const replSessions = toolRegistry.cliRunner ? toolRegistry.cliRunner.listReplSessions() : [];
        return sendJson(res, 200, {
          success: true,
          ...result,
          state: profileManager.getState(),
          summary: profileManager.getSummary(projectRoot, { replRunningCount: replSessions.length }),
          replSessions,
          toolsCount: toolRegistry.toolList().length
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/save') {
      const body = await readJsonBody(req);
      try {
        const prevProfile = body?.profile?.id ? profileManager.getProfile(body.profile.id) : null;
        const result = profileManager.saveProfile(body.profile);
        if (result.isActive) {
          if (typeof toolRegistry !== 'undefined' && toolRegistry && toolRegistry.cliRunner) {
            toolRegistry.cliRunner.stopAffectedReplSessions(result.profile.id, prevProfile, result.profile, 'profile-updated');
          }
          broadcastToolsListChanged();
        }
        const warnings = [];
        const cliPathStatuses = {};
        if (result.profile.kind === 'cli_restricted' && Array.isArray(result.profile.cliTools)) {
          for (const entry of result.profile.cliTools) {
            const st = await toolRegistry.cliRunner.checkEntryStatus(entry);
            cliPathStatuses[`${result.profile.id}::${entry.identifier.toLowerCase()}`] = st;
            if (st !== 'ready') {
              warnings.push(`Executable for "${entry.identifier}" not found on disk: ${entry.executablePath}`);
            }
          }
        }
        pushServerLog('info', 'server', `${result.created ? 'Created' : 'Updated'} profile "${result.profile.name}" (${result.profile.id})`);
        const replSessions = toolRegistry.cliRunner ? toolRegistry.cliRunner.listReplSessions() : [];
        return sendJson(res, 200, {
          success: true,
          ...result,
          warnings,
          cliPathStatuses,
          state: profileManager.getState(),
          summary: profileManager.getSummary(projectRoot, { replRunningCount: replSessions.length }),
          replSessions,
          toolsCount: toolRegistry.toolList().length
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/delete') {
      const body = await readJsonBody(req);
      try {
        const result = profileManager.deleteProfile(body.id);
        if (result.fellBackToDefault) {
          stopActiveReplSessions('profile-deleted');
          broadcastToolsListChanged();
        }
        pushServerLog('info', 'server', `Deleted profile "${result.deletedId}"${result.fellBackToDefault ? ' (reverted active profile to Default)' : ''}`);
        const replSessions = toolRegistry.cliRunner ? toolRegistry.cliRunner.listReplSessions() : [];
        return sendJson(res, 200, {
          success: true,
          ...result,
          state: profileManager.getState(),
          summary: profileManager.getSummary(projectRoot, { replRunningCount: replSessions.length }),
          replSessions,
          toolsCount: toolRegistry.toolList().length
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/reset') {
      const body = await readJsonBody(req);
      try {
        const result = profileManager.resetBuiltInProfile(body.id);
        if (result.isActive) {
          stopActiveReplSessions('profile-reset');
          broadcastToolsListChanged();
        }
        pushServerLog('info', 'server', `Reset built-in profile "${result.profile.name}" to factory defaults`);
        const replSessions = toolRegistry.cliRunner ? toolRegistry.cliRunner.listReplSessions() : [];
        return sendJson(res, 200, {
          success: true,
          ...result,
          state: profileManager.getState(),
          summary: profileManager.getSummary(projectRoot, { replRunningCount: replSessions.length }),
          replSessions,
          toolsCount: toolRegistry.toolList().length
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles/project-binding') {
      const body = await readJsonBody(req);
      try {
        const result = profileManager.setProjectBinding({
          autoSwitchByProject: typeof body.autoSwitchByProject === 'boolean' ? body.autoSwitchByProject : undefined,
          pinCurrentProject: !!body.pinCurrentProject,
          unpinCurrentProject: !!body.unpinCurrentProject,
          profileId: body.profileId,
          projectRoot
        });
        const replSessions = toolRegistry.cliRunner ? toolRegistry.cliRunner.listReplSessions() : [];
        scheduleDashboardPush('profiles');
        return sendJson(res, 200, {
          success: true,
          ...result,
          state: profileManager.getState(),
          summary: profileManager.getSummary(projectRoot, { replRunningCount: replSessions.length })
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/cli/repl-logs') {
      const key = url.searchParams.get('key') || '';
      const info = toolRegistry.cliRunner && typeof toolRegistry.cliRunner.getReplLogs === 'function'
        ? toolRegistry.cliRunner.getReplLogs(key)
        : null;
      if (!info) return sendJson(res, 404, { success: false, error: 'REPL session not found or already closed' });
      return sendJson(res, 200, { success: true, ...info });
    }
    if (req.method === 'POST' && url.pathname === '/api/cli/repl-stop') {
      const body = await readJsonBody(req);
      try {
        let stopped = 0;
        if (body && body.all) {
          stopped = toolRegistry.cliRunner.stopAllReplSessions('dashboard-stop-all');
        } else if (body && typeof body.key === 'string' && body.key.trim()) {
          const r = await toolRegistry.cliRunner.closeReplSession(body.key.trim(), { reason: 'dashboard-stop', graceful: true });
          stopped = r.closed ? 1 : 0;
        } else if (body && typeof body.identifier === 'string' && body.identifier.trim()) {
          const pid = String(body.profileId || profileManager.getActiveProfile().id || 'default').toLowerCase();
          const k = `${pid}::${body.identifier.trim().toLowerCase()}`;
          const r = await toolRegistry.cliRunner.closeReplSession(k, { reason: 'dashboard-stop', graceful: true });
          stopped = r.closed ? 1 : 0;
        } else {
          throw new Error('Provide key, identifier, or all: true');
        }
        scheduleDashboardPush('repl');
        return sendJson(res, 200, {
          success: true,
          stopped,
          replSessions: toolRegistry.cliRunner.listReplSessions()
        });
      } catch (err) {
        const code = err instanceof HttpError ? err.statusCode : 400;
        return sendJson(res, code, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/stop-job') {
      const { id } = await readJsonBody(req);
      const job = toolRegistry.jobs.get(id);
      if (!job) return sendJson(res, 404, { success: false, error: 'Unknown job' });
      job.status = 'stopped';
      toolRegistry.killJob(job);
      toolRegistry.pruneFinishedJobs();
      scheduleDashboardPush('jobs');
      return sendJson(res, 200, { success: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-sessions') {
      const cleared = clearTrackedSessions();
      scheduleDashboardPush('sessions');
      return sendJson(res, 200, { success: true, cleared });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-transport-errors') {
      const cleared = transportErrors.length;
      transportErrors.length = 0;
      scheduleDashboardPush('transport');
      return sendJson(res, 200, { success: true, cleared });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-console') {
      const cleared = serverLogs.length;
      serverLogs.length = 0;
      scheduleDashboardPush('logs');
      return sendJson(res, 200, { success: true, cleared });
    }
    if (req.method === 'POST' && url.pathname === '/api/revoke-oauth') {
      const { revokedClients, revokedTokens } = oauth.revokeAllOAuthState();
      console.log(`Dashboard: revoked OAuth state (${revokedClients} clients, ${revokedTokens} tokens)`);
      return sendJson(res, 200, { success: true, revokedClients, revokedTokens });
    }
    if (req.method === 'POST' && url.pathname === '/api/oauth/decide') {
      const { reqId, decision } = await readJsonBody(req);
      if (!reqId || typeof reqId !== 'string' || (decision !== 'approve' && decision !== 'deny')) {
        return sendJson(res, 400, { success: false, error: 'reqId and decision (approve|deny) are required' });
      }
      const outcome = oauth.decidePendingRequest(reqId, decision);
      if (!outcome.ok) {
        return sendJson(res, outcome.status, { success: false, error: outcome.error });
      }
      if (outcome.status === 'denied') {
        console.log(`Dashboard: denied OAuth request from ${outcome.pending.clientName || outcome.pending.redirectHost}`);
        return sendJson(res, 200, { success: true, status: 'denied' });
      }
      console.log(`Dashboard: approved OAuth client ${outcome.client.name || outcome.pending.clientId} (${outcome.pending.redirectHost}, scope: ${outcome.pending.scope || 'mcp'})`);
      return sendJson(res, 200, { success: true, status: 'approved' });
    }
    if (req.method === 'POST' && url.pathname === '/api/keys/add') {
      const { name, token, activate } = await readJsonBody(req);
      const cleanName = String(name || '').trim().slice(0, 60);
      if (!cleanName) return sendJson(res, 400, { success: false, error: 'Key name is required' });
      const cleanToken = String(token || '').trim() || crypto.randomBytes(24).toString('hex');
      if (!VALID_TOKEN_RE.test(cleanToken)) {
        return sendJson(res, 400, { success: false, error: 'Key must be 12–256 URL-safe characters (A-Z, a-z, 0-9, ., _, ~, -)' });
      }
      if (keyStore.keys.length >= MAX_SAVED_KEYS) {
        return sendJson(res, 400, { success: false, error: `Maximum of ${MAX_SAVED_KEYS} saved keys reached` });
      }
      if (keyStore.keys.some(k => safeEqual(k.token, cleanToken))) {
        return sendJson(res, 409, { success: false, error: 'That key value is already stored in your keyring' });
      }
      const entry = {
        id: 'key_' + crypto.randomBytes(6).toString('hex'),
        name: cleanName,
        token: cleanToken,
        createdAt: new Date().toISOString()
      };
      keyStore.keys.push(entry);
      registerRedactSecret(entry.token);
      const shouldActivate = activate !== false;
      if (shouldActivate) {
        keyStore.activeKeyId = entry.id;
        applyRuntimeToken(entry.token, 'saved', entry.id);
      }
      saveKeyStore();
      console.log(`Dashboard: stored master key "${entry.name}"${shouldActivate ? ' (set active)' : ''}`);
      return sendJson(res, 200, { success: true, key: { id: entry.id, name: entry.name, createdAt: entry.createdAt }, active: shouldActivate });
    }
    if (req.method === 'POST' && url.pathname === '/api/keys/select') {
      const { id } = await readJsonBody(req);
      const key = typeof id === 'string' ? keyStore.keys.find(k => k.id === id) : null;
      if (!key) return sendJson(res, 404, { success: false, error: 'Saved key not found' });
      keyStore.activeKeyId = key.id;
      applyRuntimeToken(key.token, 'saved', key.id);
      saveKeyStore();
      console.log(`Dashboard: switched active master key to "${key.name}"`);
      return sendJson(res, 200, { success: true, activeKeyId: key.id, activeKeyName: key.name });
    }
    if (req.method === 'POST' && url.pathname === '/api/keys/delete') {
      const { id } = await readJsonBody(req);
      const idx = typeof id === 'string' ? keyStore.keys.findIndex(k => k.id === id) : -1;
      if (idx < 0) return sendJson(res, 404, { success: false, error: 'Saved key not found' });
      if (keyStore.keys.length <= 1) {
        return sendJson(res, 400, { success: false, error: 'Cannot delete the only saved master key' });
      }
      const key = keyStore.keys[idx];
      if (safeEqual(key.token, TOKEN) || key.id === keyStore.activeKeyId) {
        return sendJson(res, 400, { success: false, error: 'Select another key as active before deleting this key' });
      }
      keyStore.keys.splice(idx, 1);
      saveKeyStore();
      console.log(`Dashboard: deleted saved master key "${key.name}"`);
      return sendJson(res, 200, { success: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/keys/rotate') {
      const body = await readJsonBody(req);
      const stats = rotateMasterToken({
        revokeOAuthAndSessions: body.revokeOAuthAndSessions !== false,
        saveToActiveKey: body.saveToActiveKey !== false,
        ephemeral: false
      });
      return sendJson(res, 200, { success: true, ...stats });
    }
    if (req.method === 'POST' && url.pathname === '/api/revoke-oauth-client') {
      const { clientId } = await readJsonBody(req);
      if (!clientId || typeof clientId !== 'string') {
        return sendJson(res, 400, { success: false, error: 'clientId is required' });
      }
      const revoked = oauth.revokeOAuthClient(clientId);
      if (!revoked) return sendJson(res, 404, { success: false, error: 'OAuth client not found' });
      console.log(`Dashboard: revoked OAuth client ${clientId} (${revoked.client.name || 'Unnamed'}, ${revoked.revokedTokens} tokens)`);
      return sendJson(res, 200, { success: true, clientId, revokedTokens: revoked.revokedTokens });
    }
    if (req.method === 'GET' && url.pathname === '/api/ephemeral-tokens') {
      return sendJson(res, 200, { success: true, tokens: ephemeralTokens.list() });
    }
    if (req.method === 'POST' && url.pathname === '/api/ephemeral-tokens/create') {
      const body = await readJsonBody(req);
      try {
        const created = ephemeralTokens.create({
          label: body.label,
          scope: body.scope || 'mcp:read',
          ttlMinutes: body.ttlMinutes ?? 60
        });
        registerRedactSecret(created.token);
        pushServerLog('info', 'server', `Minted ephemeral token "${created.meta.label}" (scope: ${created.meta.scope}, TTL: ${created.meta.ttlMinutes}m)`);
        return sendJson(res, 201, { success: true, ...created, tokens: ephemeralTokens.list() });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/ephemeral-tokens/revoke') {
      const body = await readJsonBody(req);
      if (body && body.all) {
        const revoked = ephemeralTokens.revokeAll();
        pushServerLog('info', 'server', `Revoked all ${revoked} ephemeral token(s)`);
        return sendJson(res, 200, { success: true, revoked, tokens: ephemeralTokens.list() });
      }
      const ok = ephemeralTokens.revoke(body && body.id);
      if (!ok) return sendJson(res, 404, { success: false, error: 'Ephemeral token not found' });
      pushServerLog('info', 'server', `Revoked ephemeral token ${body.id}`);
      return sendJson(res, 200, { success: true, id: body.id, tokens: ephemeralTokens.list() });
    }
    if (req.method === 'GET' && url.pathname === '/api/approvals/details') {
      const details = approvalGate.getDetails(url.searchParams.get('id'));
      if (!details) return sendJson(res, 404, { success: false, error: 'Approval request not found or already resolved' });
      return sendJson(res, 200, { success: true, ...details });
    }
    if (req.method === 'POST' && url.pathname === '/api/approvals/decide') {
      const { id, decision } = await readJsonBody(req);
      const outcome = approvalGate.decide(id, decision);
      if (!outcome.ok) {
        return sendJson(res, outcome.status, { success: false, error: outcome.error });
      }
      pushServerLog(
        decision === 'approve' ? 'ok' : 'warn',
        'server',
        `Dashboard: ${decision === 'approve' ? 'approved' : 'denied'} tool call ${outcome.record.tool} (${outcome.record.summary})`
      );
      return sendJson(res, 200, { success: true, id, decision });
    }

    // MCP & direct call routes
    if (req.method === 'POST' && url.pathname === '/call') {
      const { name, arguments: toolArgs } = await readJsonBody(req);
      const reqAbort = new AbortController();
      const onResClose = () => { if (!res.writableEnded) reqAbort.abort(); };
      res.once('close', onResClose);
      try {
        lastMcpActivityAt = Date.now();
        if (CONFIRM_WRITES) {
          const toolMeta = toolRegistry.TOOLS.find(t => t.name === name) || null;
          if (requiresApprovalForCall(name, toolArgs, toolMeta, (n) => toolRegistry.TOOLS.find(t => t.name === n) || null)) {
            const summary = formatCallSummary(name, toolArgs, null);
            pushServerLog('warn', 'server', `Awaiting dashboard approval for ${name}: ${summary}`);
            const decision = await approvalGate.requestApproval({
              tool: name,
              args: toolArgs,
              summary,
              source: 'Direct',
              authCtx: req._auth,
              signal: reqAbort.signal
            });
            if (!decision.approved) {
              recordCall(name, false, 0, {
                args: toolArgs,
                error: decision.reason || 'Tool call denied by user',
                source: 'Direct',
                userAgent: req.headers['user-agent'] || '',
                authKind: req._auth?.kind,
                scope: req._auth?.scope,
                clientId: req._auth?.clientId
              });
              return sendJson(res, 403, { success: false, error: decision.reason || 'Tool call denied by user' });
            }
          }
        }
        const resObj = await toolRegistry.callToolDetailed(name, toolArgs, undefined, 'Direct', req.headers['user-agent'] || '', req._auth, { signal: reqAbort.signal });
        if (resObj.isError) {
          return sendJson(res, 400, { success: false, result: resObj.text, error: resObj.error || resObj.text });
        }
        return sendJson(res, 200, { success: true, result: resObj.text });
      } catch (err) {
        if (err instanceof ScopeError || err?.statusCode === 403) {
          res.setHeader('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${err.requiredScope || 'mcp'}"`);
          return sendJson(res, 403, { success: false, error: err.message });
        }
        return sendJson(res, 400, { success: false, error: err.message });
      } finally {
        res.removeListener('close', onResClose);
      }
    }
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const raw = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(raw || '{}'); } catch {
        recordTransportError(req, 400, 'JSON-RPC Parse error (-32700)', { bytes: Buffer.byteLength(raw || '') });
        return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      if (messages.length > MAX_RPC_BATCH) {
        recordTransportError(req, 400, `JSON-RPC batch too large (${messages.length} > ${MAX_RPC_BATCH})`, { bytes: Buffer.byteLength(raw || '') });
        return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: `JSON-RPC batch too large (limit ${MAX_RPC_BATCH})` } });
      }
      pruneIdleSessions();
      const isInit = messages.some(m => m && m.method === 'initialize');
      const headerSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
      let sessionId = '';
      if (!isInit && headerSessionId) {
        if (!mcpSessions.has(headerSessionId) && !sseSessions.has(headerSessionId)) {
          recordTransportError(req, 404, 'Unknown or expired Mcp-Session-Id');
          return sendJson(res, 404, {
            jsonrpc: '2.0',
            id: (!Array.isArray(parsed) && parsed && parsed.id !== undefined) ? parsed.id : null,
            error: { code: -32001, message: 'Session not found or expired' }
          });
        }
        sessionId = headerSessionId;
        if (mcpSessions.has(sessionId)) mcpSessions.get(sessionId).lastActivity = Date.now();
        if (sseSessionMeta.has(sessionId)) sseSessionMeta.get(sessionId).lastActivity = Date.now();
      }
      const querySseId = url.searchParams.get('sessionId');
      const sseId = querySseId || sessionId;
      if (sseId && sseSessionMeta.has(sseId)) sseSessionMeta.get(sseId).lastActivity = Date.now();
      const source = querySseId ? 'SSE' : 'MCP';
      const ua = req.headers['user-agent'] || '';

      // If client accepts text/event-stream and RPC runs >2s (or immediately when progressToken is supplied),
      // upgrade to SSE with keep-alive pings / MCP notifications/progress so proxies and clients know the call was received.
      const acceptHdr = String(req.headers.accept || '');
      const canStreamSse = !isInit && !querySseId && acceptHdr.includes('text/event-stream') && messages.some(m => m && m.id !== undefined);
      let streamedSse = false;
      let sseUpgradeTimer = null;
      let ssePingTimer = null;
      const activeProgressTimers = new Set();
      const cleanupSseTimers = () => {
        if (sseUpgradeTimer) { clearTimeout(sseUpgradeTimer); sseUpgradeTimer = null; }
        if (ssePingTimer) { clearInterval(ssePingTimer); ssePingTimer = null; }
        for (const t of activeProgressTimers) clearInterval(t);
        activeProgressTimers.clear();
      };
      const upgradeToSse = () => {
        if (streamedSse || !canStreamSse || res.headersSent || res.writableEnded || res.destroyed) return streamedSse;
        if (sseUpgradeTimer) { clearTimeout(sseUpgradeTimer); sseUpgradeTimer = null; }
        streamedSse = true;
        req._streamedSse = true;
        const sseHeaders = {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        };
        if (sessionId) sseHeaders['Mcp-Session-Id'] = sessionId;
        try {
          res.writeHead(200, sseHeaders);
          res.write(': ping\n\n');
          ssePingTimer = setInterval(() => {
            if (res.writableEnded || res.destroyed) { cleanupSseTimers(); return; }
            try { res.write(': ping\n\n'); } catch { cleanupSseTimers(); }
          }, 15000);
          if (typeof ssePingTimer.unref === 'function') ssePingTimer.unref();
        } catch {}
        return streamedSse;
      };
      const emitSseNotification = (obj) => {
        const frame = `event: message\ndata: ${JSON.stringify(obj)}\n\n`;
        const legacySseRes = querySseId && sseSessions.get(querySseId);
        if (legacySseRes) {
          try { legacySseRes.write(frame); } catch {}
        }
        if (streamedSse && !res.writableEnded && !res.destroyed) {
          try { res.write(frame); } catch {}
        }
      };
      const startProgress = (progressToken, toolName) => {
        const hasLegacySse = !!(querySseId && sseSessions.get(querySseId));
        if (!canStreamSse && !hasLegacySse) return null;
        if (canStreamSse) upgradeToSse();
        let tick = 0;
        emitSseNotification({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken, progress: tick, message: `Received tools/call: ${toolName}` }
        });
        const iv = setInterval(() => {
          const legacySseRes = hasLegacySse ? sseSessions.get(querySseId) : null;
          const closed = hasLegacySse
            ? (!legacySseRes || legacySseRes.writableEnded || legacySseRes.destroyed)
            : (res.writableEnded || res.destroyed);
          if (closed) {
            clearInterval(iv);
            activeProgressTimers.delete(iv);
            return;
          }
          tick += 1;
          emitSseNotification({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress: tick, message: `Running ${toolName}...` }
          });
        }, 10000);
        if (typeof iv.unref === 'function') iv.unref();
        activeProgressTimers.add(iv);
        return () => {
          clearInterval(iv);
          activeProgressTimers.delete(iv);
        };
      };
      if (canStreamSse) {
        res.once('close', cleanupSseTimers);
        sseUpgradeTimer = setTimeout(upgradeToSse, 2000);
        if (typeof sseUpgradeTimer.unref === 'function') sseUpgradeTimer.unref();
      }

      const isReadOnlyRpcMsg = (m) => {
        if (!m || typeof m !== 'object') return false;
        if (['ping', 'tools/list', 'prompts/list', 'prompts/get', 'resources/list', 'resources/templates/list', 'resources/read'].includes(m.method)) return true;
        if (m.method === 'tools/call' && m.params && typeof m.params.name === 'string' && READ_ONLY_TOOLS.has(m.params.name)) return true;
        return false;
      };

      const reqAbort = new AbortController();
      const onResClose = () => { if (!res.writableEnded) reqAbort.abort(); };
      res.once('close', onResClose);

      let outs = [];
      try {
        if (messages.length > 1 && messages.every(isReadOnlyRpcMsg)) {
          const results = await Promise.all(messages.map(m => handleRpc(m, sseId, source, ua, req._auth, reqAbort.signal, { startProgress })));
          outs = results.filter(Boolean);
        } else {
          for (const m of messages) {
            const out = await handleRpc(m, sseId, source, ua, req._auth, reqAbort.signal, { startProgress });
            if (out) outs.push(out);
          }
        }
      } finally {
        res.removeListener('close', onResClose);
        cleanupSseTimers();
        res.removeListener('close', cleanupSseTimers);
      }

      if (isInit && outs.some(o => o && o.result && !o.error)) {
        sessionId = crypto.randomBytes(16).toString('hex');
        mcpSessions.set(sessionId, { createdAt: Date.now(), lastActivity: Date.now(), calls: 0 });
        logSessionEvent('streamable-http', 'opened', sessionId);
      }
      if (!outs.length) {
        if (streamedSse) { try { res.end(); } catch {} return; }
        res.writeHead(202); return res.end();
      }
      const payload = Array.isArray(parsed) ? outs : outs[0];
      const sseRes = querySseId && sseSessions.get(querySseId);
      if (sseRes) { try { sseRes.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`); } catch {} }
      if (streamedSse) {
        try {
          if (!res.writableEnded && !res.destroyed) {
            res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
            res.end();
          }
        } catch {}
        return;
      }
      const body = JSON.stringify(payload);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      res.writeHead(200, headers);
      return res.end(body);
    }
    if (url.pathname === '/mcp' && req.method === 'HEAD') {
      res.writeHead(200);
      return res.end();
    }
    if (url.pathname === '/mcp' && req.method === 'GET') {
      const accept = req.headers.accept || '';
      if (!accept.includes('text/event-stream')) {
        const exposed = toolRegistry.toolList(req._auth);
        return sendJson(res, 200, {
          status: 'online',
          service: 'Easy MCP',
          protocolVersion: '2025-03-26',
          toolsCount: exposed.length,
          tools: exposed.map(t => t.name)
        });
      }
      const headerSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
      if (headerSessionId && !mcpSessions.has(headerSessionId) && !sseSessions.has(headerSessionId)) {
        recordTransportError(req, 404, 'Unknown or expired Mcp-Session-Id on GET /mcp');
        return sendJson(res, 404, { error: 'Session not found or expired' });
      }
      const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + listenPort}`;
      openSseStream(req, res, {
        kind: 'streamable-sse',
        idBytes: 16,
        padProxy: true,
        pingMs: 20000,
        pingEvent: true,
        authCtx: req._auth,
        existingSessionId: headerSessionId,
        endpointOf: (id, tok) => `${base}/mcp?sessionId=${id}&token=${tok}`
      });
      return;
    }
    if (url.pathname === '/mcp' && req.method === 'DELETE') {
      const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
      if (!sessionId || (!mcpSessions.has(sessionId) && !sseSessionMeta.has(sessionId) && !sseSessions.has(sessionId))) {
        return sendJson(res, 404, { error: 'Session not found' });
      }
      const hadMcp = mcpSessions.delete(sessionId);
      const hadSse = closeSseSession(sessionId, 'closed');
      if (hadMcp && !hadSse) logSessionEvent('streamable-http', 'closed', sessionId);
      res.writeHead(200);
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/sse') {
      openSseStream(req, res, {
        kind: 'legacy-sse',
        idBytes: 8,
        padProxy: false,
        pingMs: 25000,
        pingEvent: false,
        authCtx: req._auth,
        endpointOf: (id, tok) => `/messages?token=${tok}&sessionId=${id}`
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/messages') {
      const sessionId = url.searchParams.get('sessionId');
      const sse = sessionId ? sseSessions.get(sessionId) : null;
      if (!sessionId || !sse) {
        return sendJson(res, 404, { error: 'Session not found' });
      }
      const msg = await readJsonBody(req);
      const reqAbort = new AbortController();
      const onResClose = () => { if (!res.writableEnded) reqAbort.abort(); };
      res.once('close', onResClose);
      let out;
      try {
        out = await handleRpc(msg, sessionId, 'Legacy SSE', req.headers['user-agent'] || '', req._auth, reqAbort.signal);
      } finally {
        res.removeListener('close', onResClose);
      }
      if (out && !sse.writableEnded && !sse.destroyed) {
        try { sse.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`); } catch {}
      }
      res.writeHead(202);
      return res.end();
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const code = err instanceof HttpError ? err.statusCode : 500;
    const rawUrl = String(req?.url || '');
    if (/^\/(mcp|sse|messages|call)(\/|\?|$)/.test(rawUrl)) {
      recordTransportError(req, code, err.message);
    }
    if (res.headersSent) {
      try {
        if (!res.writableEnded && !res.destroyed) {
          if (req._streamedSse) {
            const errPayload = { jsonrpc: '2.0', id: null, error: { code: -32603, message: err?.message || 'Internal error' } };
            res.write(`event: message\ndata: ${JSON.stringify(errPayload)}\n\n`);
          }
          res.end();
        }
      } catch {}
      return;
    }
    if (code === 413) {
      res.setHeader('Connection', 'close');
      sendJson(res, code, { error: err.message });
      res.once('finish', () => { try { req.destroy(); } catch {} });
      return;
    }
    return sendJson(res, code, { error: err.message });
  }
});

const cleanupTimer = setInterval(() => {
  pruneIdleSessions();
  pruneRecentRpcCalls();
  oauth.pruneOAuthTokens();
  oauth.prunePendingOAuthRequests();
  oauth.pruneRateLimiters();
  bearerFailLimiter.prune();
}, 60000);
cleanupTimer.unref();

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Easy MCP shutting down (${signal})…`);
  clearInterval(cleanupTimer);
  try { tunnel.stopTunnel(); } catch {}
  tunnelIdleWatchdog.stop();
  approvalGate.denyAll('Server shutting down');
  tunnel.clearPidFile();
  stopActiveReplSessions('shutdown');
  closeAllDashboardSse();
  toolRegistry.stopAllJobs();
  clearTrackedSessions();
  oauth.saveOAuthSync();
  try {
    server.close(() => process.exit(0));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — Easy MCP may already be running. Stop the old instance or use --port <n>.`);
    process.exit(1);
  }
  throw err;
});
server.requestTimeout = 0;
server.keepAliveTimeout = 65000;
server.listen(PORT, '127.0.0.1', () => {
  const actualPort = server.address()?.port || PORT;
  boundPort = actualPort;
  tunnel.writePidFile();
  console.log(`Easy MCP server on http://127.0.0.1:${actualPort} — project: ${projectRoot}`);
  tunnelIdleWatchdog.start();
  tunnel.startTunnel(tunnel.getTunnelMode()).catch(err => {
    const mode = tunnel.getTunnelMode();
    tunnel.setTunnelStatus(mode === 'cloudflare' ? tunnel.friendlyCloudflareMessage(err.message) : err.message, 'error');
    console.error(`Tunnel startup failed: ${err.message}`);
  });
  if (SKIP_JAIL) console.log('WARNING: --dangerously-skip-jail is ON. The AI can access the whole machine.');
});
