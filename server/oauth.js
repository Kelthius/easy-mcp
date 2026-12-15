'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  sha256hex,
  safeEqual,
  getClientRateKey,
  createRateLimiter,
  tightenWin32Acl
} = require('./security');

const SUPPORTED_SCOPES = ['mcp', 'mcp:read', 'mcp:write', 'mcp:shell'];
const SUPPORTED_SCOPE_SET = new Set(SUPPORTED_SCOPES);

/**
 * Parse and validate an OAuth `scope` string against `SUPPORTED_SCOPES`.
 * Omitted or whitespace-only scope defaults to `'mcp'`.
 */
function parseScopes(rawScope) {
  const trimmed = rawScope === undefined || rawScope === null ? '' : String(rawScope).trim();
  if (!trimmed) {
    return { ok: true, scope: 'mcp', scopes: new Set(['mcp']), invalid: [] };
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  const invalid = [];
  const valid = new Set();
  for (const p of parts) {
    if (SUPPORTED_SCOPE_SET.has(p)) valid.add(p);
    else invalid.push(p);
  }
  if (invalid.length) {
    return { ok: false, scope: '', scopes: new Set(), invalid };
  }
  const ordered = SUPPORTED_SCOPES.filter(s => valid.has(s));
  return {
    ok: true,
    scope: ordered.join(' '),
    scopes: new Set(ordered),
    invalid: []
  };
}

/**
 * Expand a set of OAuth scope strings into capability flags:
 * - `mcp`: read + write + shell
 * - `mcp:read`: read only
 * - `mcp:write`: read + write (no shell)
 * - `mcp:shell`: shell only
 */
function expandCapabilities(scopeSet) {
  const caps = new Set();
  if (!scopeSet) return caps;
  if (scopeSet.has('mcp')) {
    caps.add('read');
    caps.add('write');
    caps.add('shell');
  }
  if (scopeSet.has('mcp:read')) {
    caps.add('read');
  }
  if (scopeSet.has('mcp:write')) {
    caps.add('read');
    caps.add('write');
  }
  if (scopeSet.has('mcp:shell')) {
    caps.add('shell');
  }
  return caps;
}

function scopeAllowsRead(scopeSet) {
  return expandCapabilities(scopeSet).has('read');
}

function scopeAllowsWrite(scopeSet) {
  return expandCapabilities(scopeSet).has('write');
}

function scopeAllowsShell(scopeSet) {
  return expandCapabilities(scopeSet).has('shell');
}

function isScopeSubset(requestedSet, grantedSet) {
  const reqCaps = expandCapabilities(requestedSet);
  const grantedCaps = expandCapabilities(grantedSet);
  for (const c of reqCaps) {
    if (!grantedCaps.has(c)) return false;
  }
  return true;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function isLoopbackRedirectHost(hostname) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(String(hostname || '').toLowerCase());
}

function validRedirectUri(u) {
  try {
    const x = new URL(String(u));
    if (x.hash || x.username || x.password) return false;
    if (x.protocol === 'https:') return true;
    return x.protocol === 'http:' && isLoopbackRedirectHost(x.hostname);
  } catch { return false; }
}

/**
 * OAuth 2.1 / RFC 8252 redirect URI matching: exact match for https URIs,
 * and exact match modulo dynamic port for native loopback http URIs.
 */
function redirectUriMatches(registered, candidate) {
  if (registered === candidate) return true;
  try {
    const a = new URL(registered);
    const b = new URL(candidate);
    if (a.protocol !== 'http:' || b.protocol !== 'http:') return false;
    if (!isLoopbackRedirectHost(a.hostname) || a.hostname.toLowerCase() !== b.hostname.toLowerCase()) return false;
    return a.pathname === b.pathname && a.search === b.search && !b.hash && !b.username && !b.password;
  } catch { return false; }
}

function generateVerifyCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let raw = '';
  for (let i = 0; i < 6; i++) raw += alphabet[bytes[i] % alphabet.length];
  return raw.slice(0, 3) + '-' + raw.slice(3, 6);
}

function createOAuthManager({
  easyMcpHome,
  port,
  getPort,
  getMasterToken,
  getPublicUrl,
  version = '',
  sendJson,
  readBody,
  pushServerLog,
  onStateChanged = () => {}
}) {
  const resolvePort = () => (typeof getPort === 'function' ? getPort() : port);
  const oauthClientsFile = path.join(easyMcpHome, 'oauth-clients.json');
  const oauthTokensFile = path.join(easyMcpHome, 'oauth-tokens.json');

  function loadOAuthStore(file) {
    try { return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); }
    catch { return new Map(); }
  }

  const oauthClients = loadOAuthStore(oauthClientsFile);
  const oauthTokens = loadOAuthStore(oauthTokensFile);
  const oauthCodes = new Map(); // code -> { exp, challenge, method, clientId, redirectUri, scope }
  const pendingOAuthRequests = new Map(); // reqId -> { ... scope }

  const registerLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 20, maxGlobal: 20 });
  const authorizeGetLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 20, maxGlobal: 60 });
  const authorizeFailLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 10, maxGlobal: 10 });
  const tokenRequestLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 30, maxGlobal: 60 });
  const tokenFailLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 15, maxGlobal: 30 });

  const EXPIRED_ACCESS_GRACE_MS = 10 * 60 * 1000;

  function pruneOAuthTokens() {
    const now = Date.now();
    for (const [hash, rec] of oauthTokens) {
      if (!rec || !rec.exp) continue;
      if (rec.type === 'access') {
        if (rec.exp + EXPIRED_ACCESS_GRACE_MS <= now) oauthTokens.delete(hash);
      } else if (rec.exp <= now) {
        oauthTokens.delete(hash);
      }
    }
  }
  pruneOAuthTokens();

  function prunePendingOAuthRequests() {
    const now = Date.now();
    for (const [k, v] of pendingOAuthRequests) {
      if (!v || v.exp <= now) pendingOAuthRequests.delete(k);
    }
  }

  function pruneRateLimiters() {
    registerLimiter.prune();
    authorizeGetLimiter.prune();
    authorizeFailLimiter.prune();
    tokenRequestLimiter.prune();
    tokenFailLimiter.prune();
  }

  function serializeActiveTokens() {
    const now = Date.now();
    const out = {};
    for (const [hash, rec] of oauthTokens.entries()) {
      if (!rec || (rec.exp && rec.exp <= now)) continue;
      out[hash] = rec;
    }
    return JSON.stringify(out);
  }

  let oauthSaveQueued = false;
  let oauthSaveInFlight = false;
  async function flushOAuthWrites() {
    if (oauthSaveInFlight) { oauthSaveQueued = true; return; }
    oauthSaveInFlight = true;
    try {
      do {
        oauthSaveQueued = false;
        pruneOAuthTokens();
        const clientsSnap = JSON.stringify(Object.fromEntries(oauthClients));
        const tokensSnap = serializeActiveTokens();
        await fs.promises.mkdir(easyMcpHome, { recursive: true, mode: 0o700 });
        for (const [file, data] of [[oauthClientsFile, clientsSnap], [oauthTokensFile, tokensSnap]]) {
          const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
          try {
            await fs.promises.writeFile(tmp, data, { mode: 0o600 });
            await fs.promises.rename(tmp, file);
            if (process.platform !== 'win32') await fs.promises.chmod(file, 0o600);
            else tightenWin32Acl(file, { isDir: false });
          } catch (err) {
            try { await fs.promises.unlink(tmp); } catch {}
            throw err;
          }
        }
      } while (oauthSaveQueued);
    } catch {} finally {
      oauthSaveInFlight = false;
    }
  }

  function saveOAuth() {
    pruneOAuthTokens();
    flushOAuthWrites();
  }

  function saveOAuthSync() {
    pruneOAuthTokens();
    try {
      fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
      for (const [file, data] of [
        [oauthClientsFile, JSON.stringify(Object.fromEntries(oauthClients))],
        [oauthTokensFile, serializeActiveTokens()]
      ]) {
        const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
        try {
          fs.writeFileSync(tmp, data, { mode: 0o600 });
          fs.renameSync(tmp, file);
          if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
        } catch (err) {
          try { fs.unlinkSync(tmp); } catch {}
          throw err;
        }
      }
    } catch {}
  }

  function pruneOAuthClients() {
    if (oauthClients.size <= 100) return;
    const activeClientIds = new Set();
    const now = Date.now();
    for (const rec of oauthTokens.values()) {
      if (rec && rec.clientId && (!rec.exp || rec.exp > now)) activeClientIds.add(rec.clientId);
    }
    const unauthorized = [];
    const authorizedList = [];
    for (const entry of oauthClients.entries()) {
      const [id, c] = entry;
      if (c.authorizedAt || activeClientIds.has(id)) authorizedList.push(entry);
      else unauthorized.push(entry);
    }
    unauthorized.sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
    authorizedList.sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
    const excess = oauthClients.size - 100;
    const toDelete = [...unauthorized, ...authorizedList].slice(0, excess);
    for (const [id] of toDelete) oauthClients.delete(id);
  }

  function buildOAuthRedirectUrl(pending, req, { code, error }) {
    const publicUrl = getPublicUrl();
    const issBase = publicUrl || `http://${req.headers.host || '127.0.0.1:' + resolvePort()}`;
    const target = new URL(pending.redirectUri);
    if (pending.state) target.searchParams.set('state', pending.state);
    target.searchParams.set('iss', issBase);
    if (code) target.searchParams.set('code', code);
    else if (error) target.searchParams.set('error', error);
    return target.toString();
  }

  function renderAuthorizePage(res, statusCode, { reqId, verifyCode, clientId, clientName, clientUri, redirectUri, scope, error, showFallbackOpen }) {
    const parsed = new URL(redirectUri);
    const isLoopback = parsed.protocol === 'http:' && isLoopbackRedirectHost(parsed.hostname);
    const displayName = clientName || parsed.host || 'Unnamed MCP Client';
    const nonce = crypto.randomBytes(16).toString('base64');
    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize Easy MCP</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#0d0c0a;color:#f5f0eb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}
.box{max-width:480px;width:100%;background:#151311;border:1px solid #29241f;border-radius:14px;padding:24px;box-sizing:border-box}
h1{font-size:18px;margin:0 0 12px}p{font-size:13px;color:#96897b;line-height:1.5;margin:0 0 12px}code{color:#f59e0b;word-break:break-all;font-family:monospace}
.meta{background:#100f0d;border:1px solid #29241f;border-radius:8px;padding:10px 12px;margin:0 0 14px;font-size:12px;color:#d6cdc2;word-break:break-all}
.meta div+div{margin-top:6px}.warn{background:rgba(245,158,11,.12);border:1px solid rgba(245,158,11,.45);color:#fcd34d;border-radius:8px;padding:9px 11px;font-size:12px;margin:0 0 14px;line-height:1.45}
.err{background:rgba(239,68,68,.12);border:1px solid #ef4444;color:#fca5a5;border-radius:8px;padding:9px 11px;font-size:12px;margin:0 0 14px;line-height:1.45}
.dash-wait{background:rgba(245,158,11,.08);border:1px solid rgba(245,158,11,.35);border-radius:10px;padding:14px;margin:0 0 14px;text-align:center}
.dash-wait-title{font-size:13px;font-weight:700;color:#f5f0eb;margin-bottom:6px}
.verify-code{display:inline-block;font-family:monospace;font-size:24px;font-weight:800;letter-spacing:.18em;color:#f59e0b;background:#0d0c0a;border:1px solid rgba(245,158,11,.45);border-radius:8px;padding:8px 16px;margin:8px 0}
.dash-status{font-size:12px;color:#d6cdc2;margin-top:6px}
details{margin-top:12px;border-top:1px solid #29241f;padding-top:12px}
summary{cursor:pointer;font-size:12px;color:#96897b;user-select:none}summary:hover{color:#f59e0b}
input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #29241f;background:#100f0d;color:#f5f0eb;font-family:monospace;font-size:13px;margin:8px 0 12px}
.row{display:flex;gap:10px}button{flex:1;padding:10px;border-radius:8px;border:1px solid #29241f;cursor:pointer;font-weight:600;font-size:13px}
.ok{background:#d9480f;border-color:#d9480f;color:#fff}.no{background:#1a1715;color:#f5f0eb}</style></head>
<body><div class="box">
<h1>Authorize MCP Client</h1>
<p><strong>${escapeHtml(displayName)}</strong> is requesting access to your Easy MCP server. Verify the destination and scope below before approving:</p>
<div class="meta">
<div><strong>Client Name:</strong> <code>${escapeHtml(displayName)}</code></div>
<div><strong>Client ID:</strong> <code>${escapeHtml(clientId)}</code></div>
${clientUri ? `<div><strong>Client URI:</strong> <code>${escapeHtml(clientUri)}</code></div>` : ''}
<div><strong>Requested Scope:</strong> <code>${escapeHtml(scope || 'mcp')}</code></div>
<div><strong>Redirect Host:</strong> <code>${escapeHtml(parsed.host)}</code></div>
<div><strong>Callback URI:</strong> <code>${escapeHtml(redirectUri)}</code></div>
</div>
${isLoopback ? '<div class="warn"><strong>Localhost callback:</strong> This client redirects to a local loopback address. Only approve if you just started this authorization yourself on this machine.</div>' : ''}
${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
<div class="dash-wait">
<div class="dash-wait-title">Confirm in your local Easy MCP Dashboard</div>
<p style="margin:0 0 4px;">Match this verification code in the popup on <code>http://127.0.0.1:${resolvePort()}/</code> and click <strong>Yes</strong>:</p>
<div class="verify-code">${escapeHtml(verifyCode || '------')}</div>
<div class="dash-status" id="authStatus">Waiting for Yes / No confirmation in your Easy MCP dashboard…</div>
<noscript><p class="warn" style="margin-top:10px;">JavaScript is disabled. After confirming in the dashboard, <a style="color:#f59e0b" href="/oauth/authorize/complete?req_id=${encodeURIComponent(reqId)}">click here to continue</a>.</p></noscript>
</div>
<details${showFallbackOpen ? ' open' : ''}>
<summary>Can't access local dashboard? Approve with Master Token instead</summary>
<p style="margin-top:10px;">Paste your Easy MCP master token (from the Security sidepanel or <code>~/.easy-mcp/token</code>):</p>
<form method="POST" action="/oauth/authorize">
<input type="hidden" name="req_id" value="${escapeHtml(reqId)}">
<input type="password" name="token" placeholder="Paste Easy MCP master token" autocomplete="off" required>
<div class="row">
<button type="submit" name="decision" value="deny" class="no" formnovalidate>Deny</button>
<button type="submit" name="decision" value="approve" class="ok">Approve Access</button>
</div></form></details>
<script nonce="${nonce}">
(function(){
  var reqId = ${JSON.stringify(reqId)};
  var statusEl = document.getElementById('authStatus');
  var timer = setInterval(function(){
    fetch('/oauth/authorize/status?req_id=' + encodeURIComponent(reqId), { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (!d || d.status === 'pending') return;
        clearInterval(timer);
        if (d.status === 'approved' || d.status === 'denied') {
          if (statusEl) statusEl.textContent = d.status === 'approved' ? 'Approved — redirecting back to client…' : 'Denied — redirecting back to client…';
          window.location.replace('/oauth/authorize/complete?req_id=' + encodeURIComponent(reqId));
        } else if (d.status === 'expired') {
          if (statusEl) statusEl.textContent = 'Authorization request expired. Please restart from your AI client.';
        }
      })
      .catch(function(){});
  }, 1500);
})();
</script>
</div></body></html>`;
    res.writeHead(statusCode, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Pragma': 'no-cache',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'`
    });
    return res.end(html);
  }

  function sendRateLimited(res, retryAfterSec, msg) {
    res.setHeader('Retry-After', String(retryAfterSec || 60));
    return sendJson(res, 429, { error: 'rate_limited', error_description: msg });
  }

  function isExpiredOAuthToken(token) {
    if (!token) return false;
    const rec = oauthTokens.get(sha256hex(token));
    return !!(rec && rec.type === 'access' && rec.exp && rec.exp <= Date.now());
  }

  function verifyOAuthBearer(token) {
    if (!token) return null;
    const rec = oauthTokens.get(sha256hex(token));
    if (!rec || rec.type !== 'access' || (rec.exp && rec.exp <= Date.now())) return null;
    const now = Date.now();
    if (!rec.lastUsedAt || now - rec.lastUsedAt > 60000) {
      rec.lastUsedAt = now;
      const client = rec.clientId ? oauthClients.get(rec.clientId) : null;
      if (client) client.lastUsedAt = now;
      saveOAuth();
    }
    const parsed = parseScopes(rec.scope || 'mcp');
    const scope = parsed.ok ? parsed.scope : 'mcp';
    return {
      ok: true,
      kind: 'oauth',
      clientId: rec.clientId || null,
      scope,
      scopes: new Set(scope.split(' '))
    };
  }

  function revokeAllOAuthState() {
    const revokedTokens = oauthTokens.size;
    const revokedClients = oauthClients.size;
    oauthTokens.clear();
    oauthClients.clear();
    oauthCodes.clear();
    pendingOAuthRequests.clear();
    saveOAuth();
    return { revokedClients, revokedTokens };
  }

  function revokeOAuthClient(clientId) {
    const client = oauthClients.get(clientId);
    if (!client) return null;
    oauthClients.delete(clientId);
    let revokedTokens = 0;
    for (const [hash, rec] of oauthTokens.entries()) {
      if (rec && rec.clientId === clientId) {
        oauthTokens.delete(hash);
        revokedTokens++;
      }
    }
    for (const [code, rec] of oauthCodes.entries()) {
      if (rec && rec.clientId === clientId) oauthCodes.delete(code);
    }
    for (const [rid, rec] of pendingOAuthRequests.entries()) {
      if (rec && rec.clientId === clientId) pendingOAuthRequests.delete(rid);
    }
    saveOAuth();
    return { client, revokedTokens };
  }

  function decidePendingRequest(reqId, decision) {
    prunePendingOAuthRequests();
    const pending = pendingOAuthRequests.get(reqId);
    if (!pending || pending.exp <= Date.now() || pending.status !== 'pending') {
      if (pending && pending.exp <= Date.now()) pendingOAuthRequests.delete(reqId);
      return { ok: false, status: 404, error: 'Authorization request expired or already handled' };
    }
    if (decision === 'deny') {
      pending.status = 'denied';
      pending.exp = Date.now() + 60000;
      return { ok: true, status: 'denied', pending };
    }
    const client = oauthClients.get(pending.clientId);
    if (!client) {
      pendingOAuthRequests.delete(reqId);
      return { ok: false, status: 400, error: 'Client registration no longer exists' };
    }
    client.authorizedAt = Date.now();
    client.grantedScope = pending.scope || client.scope || 'mcp';
    const code = crypto.randomBytes(32).toString('hex');
    oauthCodes.set(code, {
      exp: Date.now() + 60000,
      challenge: pending.challenge,
      method: 'S256',
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      scope: pending.scope || 'mcp'
    });
    if (oauthCodes.size > 100) {
      for (const [k, v] of oauthCodes) {
        if (v.exp < Date.now()) oauthCodes.delete(k);
      }
    }
    pending.status = 'approved';
    pending.code = code;
    pending.exp = Date.now() + 60000;
    saveOAuth();
    return { ok: true, status: 'approved', pending, client };
  }

  function getDashboardOAuthState() {
    pruneOAuthTokens();
    prunePendingOAuthRequests();
    const now = Date.now();
    let oauthActiveAccessTokens = 0;
    let oauthActiveRefreshTokens = 0;
    const clientAccessExp = new Map();
    const clientHasRefresh = new Set();
    for (const rec of oauthTokens.values()) {
      if (!rec || (rec.exp && rec.exp <= now)) continue;
      if (rec.type === 'access') {
        oauthActiveAccessTokens++;
        if (rec.clientId && rec.exp) {
          const prev = clientAccessExp.get(rec.clientId) || 0;
          if (rec.exp > prev) clientAccessExp.set(rec.clientId, rec.exp);
        }
      } else if (rec.type === 'refresh') {
        oauthActiveRefreshTokens++;
        if (rec.clientId) clientHasRefresh.add(rec.clientId);
      }
    }
    const approvedClients = [...oauthClients.entries()]
      .filter(([, c]) => c && c.authorizedAt)
      .map(([id, c]) => ({
        id,
        name: c.name || (Array.isArray(c.redirectHosts) && c.redirectHosts[0]) || 'Unnamed MCP Client',
        clientUri: c.clientUri || '',
        redirectHosts: Array.isArray(c.redirectHosts) ? c.redirectHosts : [],
        scope: c.grantedScope || c.scope || 'mcp',
        authorizedAt: new Date(c.authorizedAt).toISOString(),
        lastUsedAt: c.lastUsedAt ? new Date(c.lastUsedAt).toISOString() : null,
        accessTokenExpiresAt: clientAccessExp.has(id) ? new Date(clientAccessExp.get(id)).toISOString() : null,
        hasRefreshToken: clientHasRefresh.has(id)
      }))
      .sort((a, b) => new Date(b.authorizedAt).getTime() - new Date(a.authorizedAt).getTime());

    const pendingApprovals = [...pendingOAuthRequests.entries()]
      .filter(([, p]) => p && p.status === 'pending' && p.exp > now)
      .map(([reqId, p]) => ({
        reqId,
        verifyCode: p.verifyCode,
        clientId: p.clientId,
        clientName: p.clientName || p.redirectHost || 'Unnamed MCP Client',
        clientUri: p.clientUri || '',
        redirectHost: p.redirectHost || '',
        redirectUri: p.redirectUri,
        scope: p.scope || 'mcp',
        isLoopback: !!p.isLoopback,
        createdAt: new Date(p.createdAt || now).toISOString(),
        expiresAt: new Date(p.exp).toISOString()
      }))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return {
      approvedClients,
      pendingApprovals,
      oauthActiveAccessTokens,
      oauthActiveRefreshTokens
    };
  }

  /**
   * Handle public OAuth discovery, registration, authorization, and token routes.
   * Returns true if handled, false if path is not an OAuth route.
   */
  async function handleOAuthRoute(req, res, url) {
    const publicUrl = getPublicUrl();
    const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + resolvePort()}`;

    if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/openid-configuration') {
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        scopes_supported: SUPPORTED_SCOPES,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
        authorization_response_iss_parameter_supported: true
      });
      return true;
    }

    if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname.startsWith('/.well-known/oauth-protected-resource/')) {
      const suffix = url.pathname.slice('/.well-known/oauth-protected-resource'.length) || '/mcp';
      sendJson(res, 200, {
        resource: `${base}${suffix}`,
        resource_name: version ? `Easy MCP v${version}` : 'Easy MCP',
        authorization_servers: [base],
        bearer_methods_supported: ['header'],
        scopes_supported: SUPPORTED_SCOPES
      });
      return true;
    }

    if (url.pathname === '/oauth/register' && req.method === 'POST') {
      const rateKey = getClientRateKey(req);
      const regLimit = registerLimiter.consume(rateKey);
      if (!regLimit.allowed) {
        sendRateLimited(res, regLimit.retryAfterSec, 'Too many registrations, try again in a minute');
        return true;
      }
      let meta = {};
      try { meta = JSON.parse(await readBody(req, 65536) || '{}'); } catch {}
      const rawUris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris : [];
      const redirectUris = rawUris.filter(u => validRedirectUri(u));
      if (!rawUris.length || redirectUris.length !== rawUris.length) {
        sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'At least one valid https (or http loopback) redirect_uri is required' });
        return true;
      }
      const scopeParsed = parseScopes(meta.scope);
      if (!scopeParsed.ok) {
        sendJson(res, 400, { error: 'invalid_scope', error_description: `Supported scopes: ${SUPPORTED_SCOPES.join(', ')}` });
        return true;
      }
      const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(meta.token_endpoint_auth_method) ? meta.token_endpoint_auth_method : 'client_secret_post';
      const clientName = String(meta.client_name || '').trim().slice(0, 120);
      const clientUri = String(meta.client_uri || '').trim().slice(0, 300);
      const redirectHosts = [...new Set(redirectUris.map(u => { try { return new URL(u).host; } catch { return ''; } }).filter(Boolean))];
      const clientId = 'mcp_' + crypto.randomBytes(16).toString('hex');
      const clientSecret = authMethod === 'none' ? '' : crypto.randomBytes(32).toString('hex');
      oauthClients.set(clientId, {
        name: clientName || redirectHosts[0] || 'Unnamed MCP Client',
        clientUri,
        redirectHosts,
        secretHash: clientSecret ? sha256hex(clientSecret) : '',
        redirect_uris: redirectUris,
        authMethod,
        scope: scopeParsed.scope,
        createdAt: Date.now()
      });
      pruneOAuthClients();
      saveOAuth();
      const out = {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod,
        scope: scopeParsed.scope
      };
      if (clientName) out.client_name = clientName;
      if (clientUri) out.client_uri = clientUri;
      if (clientSecret) out.client_secret = clientSecret;
      sendJson(res, 201, out);
      return true;
    }

    if (url.pathname === '/oauth/authorize') {
      if (req.method === 'GET') {
        const redirectUri = url.searchParams.get('redirect_uri') || '';
        const state = url.searchParams.get('state') || '';
        const clientId = url.searchParams.get('client_id') || '';
        const challenge = url.searchParams.get('code_challenge') || '';
        const method = url.searchParams.get('code_challenge_method') || '';

        const authGetKey = getClientRateKey(req);
        const rl = authorizeGetLimiter.consume(authGetKey);
        if (!rl.allowed) {
          res.setHeader('Retry-After', String(rl.retryAfterSec));
          sendJson(res, 429, { error: 'too_many_requests', error_description: 'Too many authorization requests — try again shortly' });
          return true;
        }

        const client = oauthClients.get(clientId);

        if (!client) { sendJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id — register first' }); return true; }
        if (url.searchParams.get('response_type') !== 'code') { sendJson(res, 400, { error: 'unsupported_response_type' }); return true; }
        const uriOk = !!redirectUri && Array.isArray(client.redirect_uris) && client.redirect_uris.some(u => redirectUriMatches(u, redirectUri));
        if (!uriOk) { sendJson(res, 400, { error: 'invalid_redirect_uri' }); return true; }
        if (!challenge || method !== 'S256') {
          sendJson(res, 400, { error: 'invalid_request', error_description: 'PKCE with code_challenge_method=S256 is required' });
          return true;
        }
        const rawScopeParam = url.searchParams.has('scope') && url.searchParams.get('scope').trim() !== ''
          ? url.searchParams.get('scope')
          : (client.scope || 'mcp');
        const scopeParsed = parseScopes(rawScopeParam);
        if (!scopeParsed.ok) {
          sendJson(res, 400, { error: 'invalid_scope', error_description: `Supported scopes: ${SUPPORTED_SCOPES.join(', ')}` });
          return true;
        }

        const now = Date.now();
        prunePendingOAuthRequests();
        while (pendingOAuthRequests.size >= 100) {
          const oldestKey = pendingOAuthRequests.keys().next().value;
          pendingOAuthRequests.delete(oldestKey);
        }

        const parsedRedirect = new URL(redirectUri);
        const reqId = crypto.randomBytes(24).toString('hex');
        const verifyCode = generateVerifyCode();
        pendingOAuthRequests.set(reqId, {
          verifyCode,
          clientId,
          clientName: client.name || '',
          clientUri: client.clientUri || '',
          redirectUri,
          redirectHost: parsedRedirect.host,
          isLoopback: parsedRedirect.protocol === 'http:' && isLoopbackRedirectHost(parsedRedirect.hostname),
          state,
          challenge,
          method: 'S256',
          scope: scopeParsed.scope,
          status: 'pending',
          code: null,
          createdAt: now,
          exp: now + 300000
        });
        pushServerLog('info', 'server', `OAuth approval requested by ${client.name || parsedRedirect.host} (scope: ${scopeParsed.scope}, code ${verifyCode})`);
        try { onStateChanged('oauth'); } catch {}
        renderAuthorizePage(res, 200, {
          reqId,
          verifyCode,
          clientId,
          clientName: client.name || '',
          clientUri: client.clientUri || '',
          redirectUri,
          scope: scopeParsed.scope,
          error: '',
          showFallbackOpen: false
        });
        return true;
      }

      if (req.method === 'POST') {
        const rateKey = getClientRateKey(req);
        const preAuth = authorizeFailLimiter.check(rateKey);
        if (!preAuth.allowed) {
          sendRateLimited(res, preAuth.retryAfterSec, 'Too many failed authorization attempts, try again in a minute');
          return true;
        }
        const form = new URLSearchParams(await readBody(req, 16384));
        const reqId = form.get('req_id') || '';
        const decision = form.get('decision') || '';
        const submittedToken = (form.get('token') || '').trim();

        const pending = pendingOAuthRequests.get(reqId);
        if (!pending || pending.exp < Date.now() || pending.status !== 'pending') {
          pendingOAuthRequests.delete(reqId);
          sendJson(res, 400, { error: 'invalid_request', error_description: 'Authorization session expired; please restart from your AI client' });
          return true;
        }

        if (decision !== 'approve') {
          pendingOAuthRequests.delete(reqId);
          res.writeHead(302, { Location: buildOAuthRedirectUrl(pending, req, { error: 'access_denied' }), 'Cache-Control': 'no-store' });
          res.end();
          return true;
        }

        if (!safeEqual(submittedToken, getMasterToken())) {
          const failRes = authorizeFailLimiter.record(rateKey);
          if (!failRes.allowed) {
            pendingOAuthRequests.delete(reqId);
            sendRateLimited(res, failRes.retryAfterSec, 'Too many failed authorization attempts, try again in a minute');
            return true;
          }
          renderAuthorizePage(res, 403, {
            reqId,
            verifyCode: pending.verifyCode,
            clientId: pending.clientId,
            clientName: pending.clientName || oauthClients.get(pending.clientId)?.name || '',
            clientUri: pending.clientUri || oauthClients.get(pending.clientId)?.clientUri || '',
            redirectUri: pending.redirectUri,
            scope: pending.scope || 'mcp',
            error: 'Invalid Easy MCP token. Copy the master token from the Security sidepanel and try again.',
            showFallbackOpen: true
          });
          return true;
        }

        pendingOAuthRequests.delete(reqId);
        const client = oauthClients.get(pending.clientId);
        if (!client) {
          sendJson(res, 400, { error: 'invalid_client', error_description: 'Client registration no longer exists' });
          return true;
        }
        client.authorizedAt = Date.now();
        client.grantedScope = pending.scope || client.scope || 'mcp';
        saveOAuth();

        const code = crypto.randomBytes(32).toString('hex');
        oauthCodes.set(code, {
          exp: Date.now() + 60000,
          challenge: pending.challenge,
          method: 'S256',
          clientId: pending.clientId,
          redirectUri: pending.redirectUri,
          scope: pending.scope || 'mcp'
        });
        if (oauthCodes.size > 100) {
          for (const [k, v] of oauthCodes) { if (v.exp < Date.now()) oauthCodes.delete(k); }
        }

        res.writeHead(302, { Location: buildOAuthRedirectUrl(pending, req, { code }), 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }

      sendJson(res, 405, { error: 'method_not_allowed' });
      return true;
    }

    if (url.pathname === '/oauth/authorize/status' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const reqId = url.searchParams.get('req_id') || '';
      const pending = pendingOAuthRequests.get(reqId);
      if (!pending || pending.exp <= Date.now()) {
        if (pending) pendingOAuthRequests.delete(reqId);
        sendJson(res, 200, { status: 'expired' });
        return true;
      }
      sendJson(res, 200, { status: pending.status });
      return true;
    }

    if (url.pathname === '/oauth/authorize/complete' && req.method === 'GET') {
      const reqId = url.searchParams.get('req_id') || '';
      const pending = pendingOAuthRequests.get(reqId);
      if (!pending || pending.exp <= Date.now()) {
        if (pending) pendingOAuthRequests.delete(reqId);
        sendJson(res, 400, { error: 'invalid_request', error_description: 'Authorization request expired or already completed' });
        return true;
      }
      if (pending.status === 'pending') {
        sendJson(res, 409, { error: 'authorization_pending', error_description: 'Still waiting for dashboard approval' });
        return true;
      }
      pendingOAuthRequests.delete(reqId);
      const loc = pending.status === 'approved' && pending.code
        ? buildOAuthRedirectUrl(pending, req, { code: pending.code })
        : buildOAuthRedirectUrl(pending, req, { error: 'access_denied' });
      res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }

    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      const rateKey = getClientRateKey(req);
      const failCheck = tokenFailLimiter.check(rateKey);
      if (!failCheck.allowed) {
        sendRateLimited(res, failCheck.retryAfterSec, 'Too many failed token attempts, try again in a minute');
        return true;
      }
      const reqCheck = tokenRequestLimiter.consume(rateKey);
      if (!reqCheck.allowed) {
        sendRateLimited(res, reqCheck.retryAfterSec, 'Too many token requests, try again in a minute');
        return true;
      }

      const failToken = (statusCode, error, errorDescription) => {
        const failRes = tokenFailLimiter.record(rateKey);
        if (!failRes.allowed) {
          sendRateLimited(res, failRes.retryAfterSec, 'Too many failed token attempts, try again in a minute');
          return true;
        }
        sendJson(res, statusCode, { error, error_description: errorDescription });
        return true;
      };

      const raw = await readBody(req, 65536);
      const form = new URLSearchParams(raw);
      let secret = form.get('client_secret') || '';
      let clientId = form.get('client_id') || '';
      const basic = req.headers.authorization || '';
      if (basic.startsWith('Basic ')) {
        try {
          const [id, ...rest] = Buffer.from(basic.slice(6), 'base64').toString().split(':');
          if (!clientId) clientId = id;
          if (!secret) secret = rest.join(':');
        } catch {}
      }
      const grantType = form.get('grant_type') || 'authorization_code';

      const mintTokens = (cid, keepRefresh, tokenScope) => {
        const effectiveParsed = parseScopes(tokenScope);
        const effectiveScope = effectiveParsed.ok ? effectiveParsed.scope : 'mcp';
        const priorAccess = [];
        for (const [h, rec] of oauthTokens.entries()) {
          if (rec && rec.type === 'access' && rec.clientId === cid) priorAccess.push([h, rec.createdAt || 0]);
        }
        if (priorAccess.length > 1) {
          priorAccess.sort((a, b) => a[1] - b[1]);
          for (const [h] of priorAccess.slice(0, priorAccess.length - 1)) oauthTokens.delete(h);
        }
        const access = 'emcp_at_' + crypto.randomBytes(32).toString('hex');
        oauthTokens.set(sha256hex(access), {
          type: 'access',
          clientId: cid,
          scope: effectiveScope,
          exp: Date.now() + 86400000,
          createdAt: Date.now()
        });
        let refresh = keepRefresh;
        if (!refresh) {
          refresh = 'emcp_rt_' + crypto.randomBytes(32).toString('hex');
          oauthTokens.set(sha256hex(refresh), {
            type: 'refresh',
            clientId: cid,
            scope: effectiveScope,
            exp: 0,
            createdAt: Date.now()
          });
        }
        saveOAuth();
        return { access_token: access, token_type: 'Bearer', expires_in: 86400, refresh_token: refresh, scope: effectiveScope };
      };

      if (grantType === 'refresh_token') {
        const rt = form.get('refresh_token') || '';
        const rtHash = rt ? sha256hex(rt) : '';
        const rec = rtHash ? oauthTokens.get(rtHash) : null;
        if (!rec || rec.type !== 'refresh') {
          return failToken(401, 'invalid_grant', 'Unknown refresh token');
        }
        if (clientId && clientId !== rec.clientId) {
          return failToken(401, 'invalid_grant', 'Refresh token was issued to another client');
        }
        const client = oauthClients.get(rec.clientId);
        if (!client) {
          return failToken(401, 'invalid_client', 'Unknown client');
        }
        if (client.authMethod !== 'none' && (!secret || !safeEqual(sha256hex(secret), client.secretHash))) {
          return failToken(401, 'invalid_client', 'Client secret mismatch');
        }
        const grantedParsed = parseScopes(rec.scope || 'mcp');
        const grantedScope = grantedParsed.ok ? grantedParsed.scope : 'mcp';
        let effectiveScope = grantedScope;
        if (form.has('scope') && String(form.get('scope') || '').trim() !== '') {
          const reqParsed = parseScopes(form.get('scope'));
          if (!reqParsed.ok || !isScopeSubset(reqParsed.scopes, grantedParsed.scopes)) {
            sendJson(res, 400, {
              error: 'invalid_scope',
              error_description: `Requested scope is invalid or exceeds granted scope (${grantedScope})`
            });
            return true;
          }
          effectiveScope = reqParsed.scope;
        }
        if (client.authMethod === 'none') {
          oauthTokens.delete(rtHash);
          sendJson(res, 200, mintTokens(rec.clientId, '', effectiveScope));
          return true;
        }
        sendJson(res, 200, mintTokens(rec.clientId, rt, effectiveScope));
        return true;
      }

      if (grantType !== 'authorization_code') {
        sendJson(res, 400, { error: 'unsupported_grant_type' });
        return true;
      }
      const code = form.get('code') || '';
      const rec = oauthCodes.get(code);
      if (code) oauthCodes.delete(code); // single-use
      if (!rec || rec.exp < Date.now()) {
        return failToken(401, 'invalid_grant', 'Unknown or expired code');
      }
      if (!clientId || rec.clientId !== clientId) {
        return failToken(401, 'invalid_grant', 'client_id missing or mismatch');
      }
      const redirectUri = form.get('redirect_uri') || '';
      if (!redirectUri || redirectUri !== rec.redirectUri) {
        return failToken(401, 'invalid_grant', 'redirect_uri missing or mismatch');
      }
      const verifier = form.get('code_verifier') || '';
      const computedChallenge = verifier ? crypto.createHash('sha256').update(verifier).digest('base64url') : '';
      const pkceOk = !!verifier && safeEqual(computedChallenge, rec.challenge);
      const client = oauthClients.get(rec.clientId);
      if (!client) {
        return failToken(401, 'invalid_client', 'Unknown client');
      }
      const secretOk = client.authMethod === 'none'
        ? true
        : (!!secret && safeEqual(sha256hex(secret), client.secretHash));
      if (!pkceOk || !secretOk) {
        return failToken(401, 'invalid_client', 'PKCE verifier or client secret mismatch');
      }
      sendJson(res, 200, mintTokens(rec.clientId, '', rec.scope || 'mcp'));
      return true;
    }

    return false;
  }

  return {
    oauthClients,
    oauthTokens,
    oauthCodes,
    pendingOAuthRequests,
    pruneOAuthTokens,
    prunePendingOAuthRequests,
    pruneRateLimiters,
    saveOAuth,
    saveOAuthSync,
    verifyOAuthBearer,
    isExpiredOAuthToken,
    revokeAllOAuthState,
    revokeOAuthClient,
    decidePendingRequest,
    getDashboardOAuthState,
    handleOAuthRoute
  };
}

module.exports = {
  SUPPORTED_SCOPES,
  SUPPORTED_SCOPE_SET,
  parseScopes,
  expandCapabilities,
  scopeAllowsRead,
  scopeAllowsWrite,
  scopeAllowsShell,
  isScopeSubset,
  createOAuthManager
};
