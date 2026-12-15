'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// Windows NTFS ACL hardening (SID-based icacls)
// ---------------------------------------------------------------------------
let _cachedWin32Sid = undefined;

function getWin32CurrentUserSid() {
  if (process.platform !== 'win32') return null;
  if (_cachedWin32Sid !== undefined) return _cachedWin32Sid;
  try {
    const r = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000
    });
    if (r.status === 0 && typeof r.stdout === 'string') {
      const m = r.stdout.match(/S-1-[0-9-]+/);
      if (m) {
        _cachedWin32Sid = m[0];
        return _cachedWin32Sid;
      }
    }
  } catch {}
  _cachedWin32Sid = null;
  return null;
}

/**
 * Tightens NTFS ACLs on Windows so only the current user SID has access.
 * No-op on POSIX (which uses 0o600/0o700 mode bits). Never throws; optionally
 * reports failures via onWarn so callers do not fail silently.
 */
function tightenWin32Acl(targetPath, { isDir = false, onWarn = null } = {}) {
  if (process.platform !== 'win32' || !targetPath) return true;
  const sid = getWin32CurrentUserSid();
  if (!sid) {
    if (typeof onWarn === 'function') onWarn(`Could not resolve current Windows user SID for ACL tightening on ${targetPath}`);
    return false;
  }
  const grantSpec = isDir ? `*${sid}:(OI)(CI)F` : `*${sid}:F`;
  try {
    const r = spawnSync('icacls', [String(targetPath), '/inheritance:r', '/grant:r', grantSpec], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    });
    if (r.status !== 0) {
      if (typeof onWarn === 'function') onWarn(`icacls ACL tightening exited with status ${r.status} on ${targetPath}`);
      return false;
    }
    return true;
  } catch (err) {
    if (typeof onWarn === 'function') onWarn(`icacls ACL tightening failed on ${targetPath}: ${err.message}`);
    return false;
  }
}

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

class ScopeError extends HttpError {
  constructor(requiredScope, message) {
    super(403, message);
    this.name = 'ScopeError';
    this.requiredScope = requiredScope || 'mcp';
  }
}

function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// Secret Guard constants & pure path matching
// ---------------------------------------------------------------------------

const SAFE_SECRET_ALLOWLIST = new Set([
  '.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults', '.env.schema'
]);
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx']);
const SENSITIVE_BASENAMES = new Set([
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
  '.npmrc', '.pypirc', '.netrc', '.htpasswd', '.pgpass',
  'master.key', 'credentials.yml.enc'
]);

function normalizeSecretSegments(relPosix) {
  return String(relPosix || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map(s => s.split(':')[0].toLowerCase().replace(/[. ]+$/, ''));
}

/**
 * Pure Secret Guard path classifier on a slash-delimited relative (or arbitrary) path.
 * Normalizes Windows NTFS alternate data streams (`:stream`) and trailing dots/spaces.
 */
function isSensitiveRelPath(relPosix) {
  const segs = normalizeSecretSegments(relPosix);
  if (!segs.length) return false;
  const base = segs[segs.length - 1];
  // Safe allowlist: templates and public keys are never blocked
  if (SAFE_SECRET_ALLOWLIST.has(base) || base.endsWith('.pub')) return false;
  // Subpaths: .ssh/... or .aws/credentials
  if (segs.includes('.ssh')) return true;
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === '.aws' && segs[i + 1] === 'credentials') return true;
  }
  // Exact sensitive basenames
  if (SENSITIVE_BASENAMES.has(base)) return true;
  // .env or .env.*
  if (base === '.env' || base.startsWith('.env.')) return true;
  // Sensitive extensions
  const ext = path.posix.extname(base);
  if (ext && SENSITIVE_EXTS.has(ext)) return true;
  return false;
}

function hasGitInternalSegment(relPosix) {
  const segs = String(relPosix || '').replace(/\\/g, '/').split('/').filter(Boolean);
  for (const seg of segs) {
    if (process.platform === 'win32' && seg.includes(':')) return true;
    const norm = seg.split(':')[0].toLowerCase().replace(/[. ]+$/, '');
    if (norm === '.git' || norm === '.gitmodules' || norm === '.gitattributes') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Path jail & Secret Guard factory
// ---------------------------------------------------------------------------

function nativeRealpathSync(p) {
  // On win32, fs.realpathSync keeps 8.3 short names (e.g. RUNNER~1 under
  // os.tmpdir() on GitHub Actions) while fs.realpathSync.native expands them
  // to long names. Mixing the two makes realpathOrAncestor() and
  // resolveCanonicalPath() disagree, so isOutsideRoot() falsely rejects
  // in-jail files. Always use the native variant on Windows.
  return (process.platform === 'win32' && typeof fs.realpathSync.native === 'function')
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function realpathOrAncestor(abs) {
  let cur = abs;
  for (;;) {
    try { return nativeRealpathSync(cur); } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

/**
 * Resolves symlinks along every path component — including dangling symlinks
 * whose targets do not exist yet — so a symlink inside the project cannot
 * smuggle writes outside the folder jail.
 */
function resolveCanonicalPath(absPath) {
  try { return nativeRealpathSync(absPath); } catch {}
  let parsed = path.parse(absPath);
  let cur = parsed.root;
  let queue = absPath.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift();
    const next = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(next);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return path.join(next, ...queue);
      }
      cur = next;
      continue;
    }
    if (st.isSymbolicLink()) {
      if (++hops > 40) throw new Error('Too many levels of symbolic links');
      const target = fs.readlinkSync(next);
      const resolved = path.resolve(cur, target);
      parsed = path.parse(resolved);
      cur = parsed.root;
      const rSegs = resolved.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
      queue = [...rSegs, ...queue];
    } else if (process.platform === 'win32' && typeof fs.realpathSync.native === 'function') {
      try { cur = nativeRealpathSync(next); } catch { cur = next; }
    } else {
      cur = next;
    }
  }
  return cur;
}

function isOutsideRoot(root, target) {
  const rel = process.platform === 'win32'
    ? path.relative(root.toLowerCase(), target.toLowerCase())
    : path.relative(root, target);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

function assertSafeWin32Path(candidate, raw) {
  if (process.platform !== 'win32') return;
  const afterRoot = candidate.slice(path.parse(candidate).root.length);
  if (afterRoot.includes(':')) {
    throw new Error('Invalid path: alternate data streams are not allowed');
  }
  const rawSegs = raw.replace(/^[a-zA-Z]:/, '').split(/[\\/]+/).filter(Boolean);
  for (const seg of rawSegs) {
    if (seg !== '.' && seg !== '..' && /[. ]+$/.test(seg)) {
      throw new Error('Invalid path: trailing dots or spaces are not allowed on Windows');
    }
  }
}

// ---------------------------------------------------------------------------
// Per-project `.easy-mcpignore` custom Secret Guard rules
// ---------------------------------------------------------------------------

function ignorePatternToRegExp(pattern) {
  let raw = String(pattern || '').trim().replace(/\\/g, '/');
  if (!raw || raw.startsWith('#')) return null;
  const dirOnly = raw.endsWith('/');
  if (dirOnly) raw = raw.replace(/\/+$/, '');
  const anchored = raw.startsWith('/');
  if (anchored) raw = raw.replace(/^\/+/, '');
  if (!raw) return null;

  const hasSlash = raw.includes('/');
  let reStr = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '*') {
      if (raw[i + 1] === '*') {
        if (raw[i + 2] === '/') {
          reStr += '(?:.+/)?';
          i += 2;
        } else {
          reStr += '.*';
          i += 1;
        }
      } else {
        reStr += '[^/]*';
      }
    } else if (ch === '?') {
      reStr += '[^/]';
    } else {
      reStr += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  const suffix = dirOnly ? '(?:/.*)?$' : '(?:/.*)?$';
  const full = (anchored || hasSlash)
    ? `^${reStr}${suffix}`
    : `(?:^|/)${reStr}${suffix}`;
  try {
    return { raw: pattern.trim(), regex: new RegExp(full, 'i') };
  } catch {
    return null;
  }
}

function parseIgnorePatterns(text) {
  const rules = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const compiled = ignorePatternToRegExp(trimmed);
    if (compiled) rules.push(compiled);
    if (rules.length >= 200) break;
  }
  return rules;
}

function matchIgnoreRules(relPosix, rules) {
  if (!rules || !rules.length) return false;
  const norm = normalizeSecretSegments(relPosix).join('/');
  if (!norm) return false;
  for (const r of rules) {
    if (r.regex.test(norm)) return true;
  }
  return false;
}

function createPathGuard({ getProjectRoot, isSkipJail, isDisableShell, isProtectSecrets }) {
  let cachedIgnoreFile = '';
  let cachedIgnoreMtime = -1;
  let cachedIgnoreSize = -1;
  let cachedIgnoreRules = [];

  function loadProjectIgnoreRules() {
    try {
      const root = realpathOrAncestor(getProjectRoot());
      const ignorePath = path.join(root, '.easy-mcpignore');
      const st = fs.statSync(ignorePath);
      if (!st.isFile() || st.size > 65536) {
        cachedIgnoreFile = ignorePath;
        cachedIgnoreMtime = -1;
        cachedIgnoreSize = -1;
        cachedIgnoreRules = [];
        return cachedIgnoreRules;
      }
      if (cachedIgnoreFile === ignorePath && cachedIgnoreMtime === st.mtimeMs && cachedIgnoreSize === st.size) {
        return cachedIgnoreRules;
      }
      const text = fs.readFileSync(ignorePath, 'utf8');
      cachedIgnoreFile = ignorePath;
      cachedIgnoreMtime = st.mtimeMs;
      cachedIgnoreSize = st.size;
      cachedIgnoreRules = parseIgnorePatterns(text);
      return cachedIgnoreRules;
    } catch {
      cachedIgnoreMtime = -1;
      cachedIgnoreSize = -1;
      cachedIgnoreRules = [];
      return cachedIgnoreRules;
    }
  }

  function isIgnoredByProjectIgnore(relPosix) {
    const rules = loadProjectIgnoreRules();
    return matchIgnoreRules(relPosix, rules);
  }

  function getProjectIgnoreSummary() {
    const rules = loadProjectIgnoreRules();
    return {
      active: rules.length > 0,
      count: rules.length,
      patterns: rules.slice(0, 30).map(r => r.raw)
    };
  }
  function relOf(abs) {
    const projectRoot = getProjectRoot();
    const root = realpathOrAncestor(projectRoot);
    const r = path.relative(root, abs);
    if (r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r)) {
      const r2 = path.relative(projectRoot, abs);
      if (r2 === '..' || r2.startsWith('..' + path.sep) || path.isAbsolute(r2)) return abs.split(path.sep).join('/');
      return r2 === '' ? '.' : r2.split(path.sep).join('/');
    }
    return r === '' ? '.' : r.split(path.sep).join('/');
  }

  function resolveInProject(p) {
    const raw = String(p || '.');
    if (raw.includes('\0')) throw new Error('Invalid path');
    const projectRoot = getProjectRoot();
    if (isSkipJail()) return path.resolve(projectRoot, raw);
    const root = realpathOrAncestor(projectRoot);
    // Resolve relative paths against canonical root (fixes symlinked projectRoot
    // such as /tmp -> /private/tmp on macOS or junctions on Windows).
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    assertSafeWin32Path(candidate, raw);
    const canonical = resolveCanonicalPath(candidate);
    if (isOutsideRoot(root, canonical)) {
      throw new Error(`Path escapes project folder: ${p}`);
    }
    return canonical;
  }

  function resolveGitPath(p) {
    if (String(p).includes('\0')) throw new Error('Invalid path');
    const abs = resolveInProject(p);
    const root = realpathOrAncestor(getProjectRoot());
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (rel === '' || rel === '.') return '.';
    if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) || rel.startsWith(':')) {
      throw new Error(`Path escapes project folder: ${p}`);
    }
    return rel;
  }

  function isSensitivePath(abs) {
    const root = realpathOrAncestor(getProjectRoot());
    const relInput = path.relative(root, abs).split(path.sep).join('/');
    if (isSensitiveRelPath(relInput) || isIgnoredByProjectIgnore(relInput)) return true;
    const canonical = resolveCanonicalPath(abs);
    const relCanonical = path.relative(root, canonical).split(path.sep).join('/');
    return isSensitiveRelPath(relCanonical) || isIgnoredByProjectIgnore(relCanonical);
  }

  function secretGuardError(relLabel) {
    return new Error(`Access to sensitive file "${relLabel}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Easy MCP dashboard if needed.`);
  }

  function assertNotSensitive(abs) {
    if (!isProtectSecrets()) return;
    if (isSensitivePath(abs)) {
      throw secretGuardError(relOf(abs));
    }
  }

  /**
   * Recursively checks a directory for sensitive files/subpaths before moving it,
   * preventing directory-rename smuggling (e.g. moving `.aws/` -> `aws_bak/`).
   */
  async function assertDirHasNoSensitiveFiles(dirAbs, { maxDepth = 12, maxEntries = 5000 } = {}) {
    if (!isProtectSecrets()) return;
    assertNotSensitive(dirAbs);
    const root = realpathOrAncestor(getProjectRoot());
    let seen = 0;

    async function walk(cur, depth) {
      if (depth > maxDepth) {
        throw new Error(`Moving directory "${relOf(dirAbs)}" blocked by Secret Guard: directory exceeds depth limit (${maxDepth}) for secret inspection`);
      }
      let entries;
      try {
        entries = await fs.promises.readdir(cur, { withFileTypes: true });
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return;
        throw new Error(`Moving directory "${relOf(dirAbs)}" blocked by Secret Guard: could not inspect directory (${err?.code || 'error'})`);
      }
      for (const e of entries) {
        if (++seen > maxEntries) {
          throw new Error(`Moving directory "${relOf(dirAbs)}" blocked by Secret Guard: directory exceeds entry limit (${maxEntries}) for secret inspection`);
        }
        const full = path.join(cur, e.name);
        const relPosix = path.relative(root, full).split(path.sep).join('/');
        if (isSensitiveRelPath(relPosix) || isSensitivePath(full)) {
          throw secretGuardError(relOf(full));
        }
        if (e.isDirectory()) {
          await walk(full, depth + 1);
        }
      }
    }

    await walk(dirAbs, 0);
  }

  function assertNotGitInternal(abs, { forceBlock = false } = {}) {
    if (!isDisableShell() && !forceBlock) return;
    const root = realpathOrAncestor(getProjectRoot());
    const relInput = path.relative(root, abs).split(path.sep).join('/');
    const canonical = resolveCanonicalPath(abs);
    const relCanonical = path.relative(root, canonical).split(path.sep).join('/');
    if (hasGitInternalSegment(relInput) || hasGitInternalSegment(relCanonical)) {
      throw new Error('Writing git internals is blocked while the shell is disabled or token lacks mcp:shell scope');
    }
  }

  async function assertDirHasNoGitInternal(dirAbs, { forceBlock = false, maxDepth = 12, maxEntries = 5000 } = {}) {
    if (!isDisableShell() && !forceBlock) return;
    assertNotGitInternal(dirAbs, { forceBlock });
    let seen = 0;

    async function walk(cur, depth) {
      if (depth > maxDepth) {
        throw new Error(`Moving directory "${relOf(dirAbs)}" blocked: directory exceeds depth limit (${maxDepth}) for .git inspection`);
      }
      let entries;
      try {
        entries = await fs.promises.readdir(cur, { withFileTypes: true });
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return;
        throw new Error(`Moving directory "${relOf(dirAbs)}" blocked: could not inspect directory for .git internals (${err?.code || 'error'})`);
      }
      for (const e of entries) {
        if (++seen > maxEntries) {
          throw new Error(`Moving directory "${relOf(dirAbs)}" blocked: directory exceeds entry limit (${maxEntries}) for .git inspection`);
        }
        const full = path.join(cur, e.name);
        if (hasGitInternalSegment(e.name)) {
          throw new Error('Moving a directory containing .git internals is blocked while the shell is disabled or token lacks mcp:shell scope');
        }
        assertNotGitInternal(full, { forceBlock });
        if (e.isDirectory()) {
          await walk(full, depth + 1);
        }
      }
    }

    await walk(dirAbs, 0);
  }

  return {
    realpathOrAncestor,
    resolveCanonicalPath,
    resolveInProject,
    resolveGitPath,
    relOf,
    isSensitivePath,
    isIgnoredByProjectIgnore,
    getProjectIgnoreSummary,
    assertNotSensitive,
    assertDirHasNoSensitiveFiles,
    assertNotGitInternal,
    assertDirHasNoGitInternal
  };
}

// ---------------------------------------------------------------------------
// SSRF protection helpers
// ---------------------------------------------------------------------------

function isPrivateIpv4(ip) {
  const m = String(ip).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a === 169 && b === 254) return true;           // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;  // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;           // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;                         // multicast (224+) & reserved (240+)
  return false;
}

function expandIpv6(ip) {
  let s = String(ip).toLowerCase().split('%')[0];
  const v4 = s.match(/:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4) {
    const parts = v4[1].split('.').map(Number);
    if (parts.some(n => n > 255)) return null;
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    s = s.slice(0, s.length - v4[1].length) + `${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

function isPrivateIpv6(ip) {
  const g = expandIpv6(ip);
  if (!g) return true; // fail closed on unparseable IPv6
  const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  if (allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
    const ipv4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isPrivateIpv4(ipv4);
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const ipv4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isPrivateIpv4(ipv4);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const ipVer = net.isIP(h);
  if (ipVer === 4) return isPrivateIpv4(h);
  if (ipVer === 6) return isPrivateIpv6(h);
  return false;
}

// ---------------------------------------------------------------------------
// Sliding-window rate limiter
// ---------------------------------------------------------------------------

function getClientRateKey(req, opts = null) {
  const h = (req && req.headers) || {};
  const tunnelMode = opts && typeof opts.tunnelMode === 'string' ? opts.tunnelMode : null;
  // When tunnelMode is explicitly provided by the server, only trust proxy headers
  // emitted by the active tunnel so remote attackers cannot spoof them.
  if (tunnelMode === null || tunnelMode === 'cloudflare') {
    const cfIp = String(h['cf-connecting-ip'] || '').trim();
    if (cfIp) return 'cf:' + cfIp.slice(0, 128);
  }
  if (tunnelMode === null) {
    const tsUser = String(h['tailscale-user-login'] || '').trim();
    if (tsUser) return 'ts:' + tsUser.slice(0, 128);
  }
  if (tunnelMode === null || tunnelMode !== 'none') {
    const xff = String(h['x-forwarded-for'] || '').trim();
    if (xff) {
      const hops = xff.split(',').map(s => s.trim()).filter(Boolean);
      // Behind a single trusted tunnel/reverse proxy, the proxy appends the real peer IP
      // on the right; using the rightmost hop resists leftmost X-Forwarded-For spoofing.
      const hop = tunnelMode === null ? hops[0] : hops[hops.length - 1];
      if (hop) return 'xff:' + hop.slice(0, 128);
    }
  }
  const sock = String(req?.socket?.remoteAddress || 'unknown').trim();
  return 'ip:' + sock.slice(0, 128);
}

/**
 * Sliding-window rate limiter tracking both per-key and global buckets so
 * rotating spoofed X-Forwarded-For headers cannot bypass global protection.
 */
function createRateLimiter({ windowMs = 60000, maxPerKey = 20, maxGlobal = 60, maxKeys = 1000 } = {}) {
  const buckets = new Map(); // key -> number[]
  const globalHits = [];

  function pruneHits(arr, cutoff) {
    while (arr.length && arr[0] <= cutoff) arr.shift();
  }

  function retryAfterFor(arr, now, limit) {
    if (!arr || arr.length < limit || limit <= 0) return 0;
    const oldestRelevant = arr[arr.length - limit];
    const waitMs = (oldestRelevant + windowMs) - now;
    return Math.max(1, Math.ceil(waitMs / 1000));
  }

  function prune(now = Date.now()) {
    const cutoff = now - windowMs;
    pruneHits(globalHits, cutoff);
    for (const [k, arr] of buckets.entries()) {
      pruneHits(arr, cutoff);
      if (!arr.length) buckets.delete(k);
    }
  }

  function check(key, now = Date.now()) {
    const k = String(key || 'unknown');
    const cutoff = now - windowMs;
    pruneHits(globalHits, cutoff);
    const arr = buckets.get(k);
    if (arr) {
      pruneHits(arr, cutoff);
      if (!arr.length) buckets.delete(k);
    }
    const keyRetry = retryAfterFor(buckets.get(k), now, maxPerKey);
    const globalRetry = retryAfterFor(globalHits, now, maxGlobal);
    const retryAfterSec = Math.max(keyRetry, globalRetry);
    return { allowed: retryAfterSec === 0, retryAfterSec };
  }

  function appendHit(key, now) {
    const k = String(key || 'unknown');
    let arr = buckets.get(k);
    if (!arr) {
      if (buckets.size >= maxKeys) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      arr = [];
    } else {
      buckets.delete(k); // refresh insertion order
    }
    arr.push(now);
    buckets.set(k, arr);
    globalHits.push(now);
  }

  function record(key, now = Date.now()) {
    const cutoff = now - windowMs;
    pruneHits(globalHits, cutoff);
    const existing = buckets.get(String(key || 'unknown'));
    if (existing) pruneHits(existing, cutoff);
    appendHit(key, now);
    return check(key, now);
  }

  function consume(key, now = Date.now()) {
    const pre = check(key, now);
    if (!pre.allowed) return pre;
    appendHit(key, now);
    return { allowed: true, retryAfterSec: 0 };
  }

  function checkKeyOnly(key, now = Date.now()) {
    const k = String(key || 'unknown');
    const cutoff = now - windowMs;
    const arr = buckets.get(k);
    if (arr) {
      pruneHits(arr, cutoff);
      if (!arr.length) buckets.delete(k);
    }
    const keyRetry = retryAfterFor(buckets.get(k), now, maxPerKey);
    return { allowed: keyRetry === 0, retryAfterSec: keyRetry };
  }

  return { check, checkKeyOnly, record, consume, prune, _size: () => buckets.size };
}

// ---------------------------------------------------------------------------
// Host / loopback / tunnel header guards
// ---------------------------------------------------------------------------

function isLoopbackHost(host, port) {
  const h = String(host || '').toLowerCase();
  const p = Number(port);
  return h === `127.0.0.1:${p}` || h === `localhost:${p}` || h === `[::1]:${p}`
    || h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
}

function hasTunnelHeaders(req) {
  const h = (req && req.headers) || {};
  return !!(h['cf-connecting-ip'] || h['cf-ray'] || h['x-forwarded-for'] || h['x-forwarded-host'] || h['forwarded'] || h['tailscale-user-login']);
}

function isLocalAdminRequest(req, port) {
  return isLoopbackHost(req?.headers?.host, port) && !hasTunnelHeaders(req);
}

function hostAllowed(req, port, publicUrl) {
  if (isLoopbackHost(req?.headers?.host, port)) return true;
  if (publicUrl) {
    try {
      return String(req?.headers?.host || '').toLowerCase() === new URL(publicUrl).host.toLowerCase();
    } catch {}
  }
  return false;
}

// ---------------------------------------------------------------------------
// Child environment scrubbing & run_preset validation
// ---------------------------------------------------------------------------

const PRESET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/**
 * Returns a copy of process.env with all EASY_MCP_* internal variables removed
 * so child shells, jobs, git, and presets cannot read EASY_MCP_TOKEN or config.
 */
function buildSafeChildEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (/^EASY_MCP_/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Tokenizes a human-authored preset command line into an argv array without a shell.
 * Rejects unquoted shell operators and control characters because presets execute with shell: false.
 */
function parsePresetCommand(raw) {
  const src = String(raw ?? '').trim();
  if (!src) throw new Error('Command cannot be empty');
  if (/[\r\n\0]/.test(src)) throw new Error('Preset commands must be a single line');

  const tokens = [];
  let cur = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < src.length && (src[i + 1] === '"' || src[i + 1] === '\\')) {
        cur += src[++i];
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      hasToken = true;
      if (ch === "'") inSingle = true;
      else inDouble = true;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '`') {
      throw new Error('Shell operators (&&, ||, ;, |, >, <, `) are not allowed because presets run without a shell (shell: false).');
    }
    if (ch === '$' && src[i + 1] === '(') {
      throw new Error('Command substitution $() is not allowed because presets run without a shell (shell: false).');
    }
    cur += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    throw new Error('Unclosed quote in preset command');
  }
  if (hasToken) tokens.push(cur);
  if (!tokens.length) throw new Error('Command cannot be empty');
  if (tokens.some(t => !t.length)) {
    throw new Error('Preset arguments cannot be empty strings');
  }
  return tokens;
}

function validatePresetEntry(name, argv) {
  const cleanName = String(name || '').trim();
  if (!PRESET_NAME_RE.test(cleanName)) {
    throw new Error('Preset name must be 1–64 chars (letters, digits, ., _, :, -)');
  }
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 64) {
    throw new Error('Preset command must contain 1 to 64 arguments');
  }
  const cleanArgv = argv.map(a => {
    if (typeof a !== 'string' || !a.length || a.length > 1024 || /[\r\n\0]/.test(a)) {
      throw new Error('Each preset argument must be a non-empty single-line string (<= 1024 chars)');
    }
    return a;
  });
  return { name: cleanName, argv: cleanArgv };
}

module.exports = {
  HttpError,
  ScopeError,
  getWin32CurrentUserSid,
  tightenWin32Acl,
  sha256hex,
  sha256Buf,
  safeEqual,
  SAFE_SECRET_ALLOWLIST,
  SENSITIVE_EXTS,
  SENSITIVE_BASENAMES,
  isSensitiveRelPath,
  parseIgnorePatterns,
  matchIgnoreRules,
  hasGitInternalSegment,
  nativeRealpathSync,
  realpathOrAncestor,
  resolveCanonicalPath,
  isOutsideRoot,
  assertSafeWin32Path,
  createPathGuard,
  isPrivateIpv4,
  expandIpv6,
  isPrivateIpv6,
  isPrivateHost,
  getClientRateKey,
  createRateLimiter,
  isLoopbackHost,
  hasTunnelHeaders,
  isLocalAdminRequest,
  hostAllowed,
  PRESET_NAME_RE,
  buildSafeChildEnv,
  parsePresetCommand,
  validatePresetEntry
};
