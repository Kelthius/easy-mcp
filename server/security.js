'use strict';

const fs = require('fs');
const path = require('path');
const { wildcardMatch, matchName } = require('./wildcard');

// Full paths: Git Bash puts its own, incompatible whoami first on PATH.
const system32 = (exe) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe);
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
    const r = spawnSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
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
    const r = spawnSync(system32('icacls.exe'), [String(targetPath), '/inheritance:r', '/grant:r', grantSpec], {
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

const PROJECT_IGNORE_BASENAME = '.easy-mcpignore';

const MAX_IGNORE_FILE_BYTES = 256 * 1024;
const MAX_IGNORE_RULES = 1000;
const POSIX_CLASSES = {
  alpha: 'a-zA-Z', digit: '0-9', alnum: 'a-zA-Z0-9', upper: 'A-Z', lower: 'a-z',
  space: '\\s', xdigit: '0-9a-fA-F', word: '\\w'
};

/**
 * Parses a `[...]` class starting at raw[i] into a one-character test.
 * Returns null when the bracket never closes, which makes it an ordinary character.
 */
function parseIgnoreClass(raw, i) {
  let j = i + 1;
  const negated = raw[j] === '!' || raw[j] === '^';
  if (negated) j++;
  const start = j;
  let body = '';
  for (; j < raw.length; j++) {
    const ch = raw[j];
    if (ch === ']' && j > start) break;
    const posix = ch === '[' && /^\[:([a-z]+):\]/.exec(raw.slice(j));
    if (posix) {
      if (!POSIX_CLASSES[posix[1]]) throw new Error(`unknown class [:${posix[1]}:]`);
      body += POSIX_CLASSES[posix[1]];
      j += posix[0].length - 1;
    } else {
      body += ch.replace(/[[\]\\^]/, '\\$&');
    }
  }
  if (j >= raw.length) return null;
  return { test: new RegExp(`^[${negated ? '^' : ''}${body}]$`, 'i'), end: j };
}

/**
 * Compiles one path segment of a rule. A segment containing `[...]` also matches its
 * literal text, so folders really named `[slug]` (Next.js routes) are protected too.
 */
function compileIgnoreSegment(segment) {
  const tokens = [];
  let hasClass = false;
  for (let i = 0; i < segment.length; i++) {
    const cls = segment[i] === '[' ? parseIgnoreClass(segment, i) : null;
    if (cls) {
      tokens.push(cls.test);
      hasClass = true;
      i = cls.end;
    } else {
      tokens.push(segment[i].toLowerCase());
    }
  }
  const literal = segment.toLowerCase();
  if (!hasClass) return (name) => matchName(literal, name);
  return (name) => matchName(literal, name) ||
    wildcardMatch(tokens, name, t => t === '*', (t, ch) => t === '?' || (typeof t === 'string' ? t === ch : t.test(ch)));
}

const ANY_DEPTH = Symbol('**');

function compileIgnorePattern(pattern) {
  let raw = String(pattern || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!raw || raw.startsWith('#')) return null;
  const anchored = raw.startsWith('/');
  raw = raw.replace(/^\/+/, '');
  if (!raw) return null;

  const segments = [];
  if (!anchored && !raw.includes('/')) segments.push(ANY_DEPTH);
  for (const segment of raw.split('/')) {
    if (segment === '**') {
      segments.push(ANY_DEPTH);
    } else if (segment.includes('**')) {
      throw new Error('"**" must stand alone between slashes, as in a/**/b');
    } else {
      segments.push(compileIgnoreSegment(segment));
    }
  }
  // `dir/**` protects what is inside dir, not an unrelated file called dir.
  if (segments[segments.length - 1] === ANY_DEPTH) segments[segments.length - 1] = () => true;
  segments.push(ANY_DEPTH); // everything below a match is protected as well
  return {
    raw: pattern.trim(),
    matches: (parts) => wildcardMatch(segments, parts, s => s === ANY_DEPTH, (s, part) => s(part))
  };
}

/** Throws when a rule cannot be honoured: a guard must never drop one silently. */
function parseIgnorePatterns(text) {
  const rules = [];
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    let compiled;
    try { compiled = compileIgnorePattern(trimmed); }
    catch (err) { throw new Error(`line ${i + 1} ("${trimmed.slice(0, 80)}") is not a valid rule (${err.message.split(': ').pop()})`); }
    if (compiled) rules.push(compiled);
    if (rules.length > MAX_IGNORE_RULES) throw new Error(`it has more than ${MAX_IGNORE_RULES} rules`);
  }
  return rules;
}

/** PowerShell 5 writes UTF-16 by default, so accept it alongside UTF-8. */
function decodeIgnoreFile(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    return Buffer.from(buf.subarray(2, buf.length - (buf.length % 2))).swap16().toString('utf16le');
  }
  const text = buf.toString('utf8');
  if (buf.includes(0) || !Buffer.from(text, 'utf8').equals(buf)) throw new Error('it is not saved as UTF-8');
  return text.replace(/^\uFEFF/, '');
}

function matchIgnoreRules(relPosix, rules) {
  if (!rules || !rules.length) return false;
  const parts = normalizeSecretSegments(relPosix).join('/').toLowerCase().split('/').filter(Boolean);
  return parts.length > 0 && rules.some(r => r.matches(parts));
}

function createPathGuard({ getProjectRoot, isSkipJail, isDisableShell, isProtectSecrets, onIgnoreProblem = null }) {
  let cachedIgnoreKey = '';
  let cachedIgnoreRules = [];
  let ignoreProblem = '';
  const NO_RULES = [];

  function setIgnoreProblem(problem) {
    if (problem && problem !== ignoreProblem && typeof onIgnoreProblem === 'function') onIgnoreProblem(problem);
    ignoreProblem = problem;
  }

  /**
   * Returns the active rules. No file means no rules; a file that exists but cannot
   * be fully understood sets `ignoreProblem`, and every path is then treated as
   * protected until the user fixes it.
   */
  function loadProjectIgnoreRules() {
    let key = '';
    try {
      const ignorePath = path.join(realpathOrAncestor(getProjectRoot()), PROJECT_IGNORE_BASENAME);
      const st = fs.statSync(ignorePath);
      key = `${ignorePath}|${st.mtimeMs}|${st.size}`;
      if (key === cachedIgnoreKey) return cachedIgnoreRules;
      if (!st.isFile()) throw new Error('it is not a regular file');
      if (st.size > MAX_IGNORE_FILE_BYTES) throw new Error(`it is too large (limit ${MAX_IGNORE_FILE_BYTES / 1024} KB)`);
      cachedIgnoreRules = parseIgnorePatterns(decodeIgnoreFile(fs.readFileSync(ignorePath)));
      setIgnoreProblem('');
    } catch (err) {
      cachedIgnoreRules = NO_RULES;
      const missing = err.code === 'ENOENT' || err.code === 'ENOTDIR';
      setIgnoreProblem(missing ? '' : (err.code ? `it could not be read (${err.code})` : err.message));
      if (err.code) key = ''; // I/O errors can clear without the file changing
    }
    cachedIgnoreKey = key;
    return cachedIgnoreRules;
  }

  function isIgnoredByProjectIgnore(relPosix) {
    const rules = loadProjectIgnoreRules();
    return !!ignoreProblem || matchIgnoreRules(relPosix, rules);
  }

  function getProjectIgnoreSummary() {
    const rules = loadProjectIgnoreRules();
    return {
      active: rules.length > 0,
      count: rules.length,
      patterns: rules.slice(0, 30).map(r => r.raw),
      problem: ignoreProblem
    };
  }

  /** Call before bulk reads, so a broken rules file is reported instead of looking like "no results". */
  function assertIgnoreRulesUsable() {
    if (!isProtectSecrets()) return;
    loadProjectIgnoreRules();
    if (ignoreProblem) {
      throw new Error(`File access is blocked because ${PROJECT_IGNORE_BASENAME} cannot be applied: ${ignoreProblem}. Ask the user to fix that file (outside MCP).`);
    }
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
    assertIgnoreRulesUsable();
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

  /**
   * Blocks AI-driven mutation of `.easy-mcpignore`. Without this, a prompt-injected
   * client could empty the rules and then read the files they protect. Applies
   * regardless of shell scope or the Protect Secrets toggle: only the user, editing
   * the file outside MCP, may change it. Also covers the target of a symlinked rules file.
   */
  function assertNotGuardConfig(abs) {
    const canonical = resolveCanonicalPath(abs);
    const named = [abs, canonical].some(p => normalizeSecretSegments(p).pop() === PROJECT_IGNORE_BASENAME);
    const rulesFile = resolveCanonicalPath(path.join(realpathOrAncestor(getProjectRoot()), PROJECT_IGNORE_BASENAME));
    if (named || path.relative(rulesFile, canonical) === '') {
      throw new Error(`"${PROJECT_IGNORE_BASENAME}" can only be changed by the user: it defines which files are protected. Ask the user to edit it outside MCP.`);
    }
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
    assertIgnoreRulesUsable,
    assertNotSensitive,
    assertDirHasNoSensitiveFiles,
    assertNotGuardConfig,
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
