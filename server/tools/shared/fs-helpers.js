'use strict';

const fs = require('fs');
const path = require('path');
const { sha256hex, sha256Buf, isSensitiveRelPath } = require('../../security');
const { formatBytesShort, sanitizeFsError } = require('./output');

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', '.nuxt', 'dist', 'build', 'out',
  '__pycache__', '.venv', 'venv', 'target', 'vendor', 'coverage',
  '.cache', '.turbo', '.svelte-kit', '.parcel-cache',
  'obj', '.vs', 'TestResults', '.gradle', '.idea',
  '.pytest_cache', '.mypy_cache'
]);
const MAX_WALK_FILES = 5000;
const MAX_WALK_DEPTH = 12;
const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_READ_FILES_BATCH = 20;
const MAX_READ_FILES_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_TREE_ENTRIES = 500;

const NOISY_SEARCH_BASENAMES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'cargo.lock',
  'poetry.lock', 'gemfile.lock', 'composer.lock', 'go.sum'
]);

const LOCKFILE_EXCLUDES = [
  ':!package-lock.json', ':!yarn.lock', ':!pnpm-lock.yaml', ':!Cargo.lock',
  ':!poetry.lock', ':!Gemfile.lock', ':!composer.lock', ':!go.sum',
  ':!*.min.js', ':!*.min.css', ':!*.map'
];

function isNoisySearchFile(rel) {
  const low = String(rel || '').toLowerCase();
  const base = path.posix.basename(low.replace(/\\/g, '/'));
  if (NOISY_SEARCH_BASENAMES.has(base)) return true;
  if (base.endsWith('.min.js') || base.endsWith('.min.css') || base.endsWith('.map') || base.endsWith('.bundle.js')) return true;
  return false;
}

/**
 * Wildcard matching without regular expressions: the cost is at most
 * pattern length x input length, so a pattern like `*a*a*a*a*b` cannot hang the server.
 * Works on strings and on arrays of path segments.
 */
function wildcardMatch(pat, str, isStar, eq) {
  let p = 0;
  let s = 0;
  let star = -1;
  let mark = 0;
  while (s < str.length) {
    if (p < pat.length && isStar(pat[p])) { star = p++; mark = s; }
    else if (p < pat.length && eq(pat[p], str[s])) { p++; s++; }
    else if (star >= 0) { p = star + 1; s = ++mark; }
    else return false;
  }
  while (p < pat.length && isStar(pat[p])) p++;
  return p === pat.length;
}

const matchName = (pat, str) => wildcardMatch(pat, str, c => c === '*', (a, b) => a === '?' || a === b);

/** Case-insensitive `*` / `?` filter over a whole path. Only `.test()` is provided. */
function globToRegExp(pattern) {
  const pat = String(pattern).toLowerCase();
  return { test: (str) => matchName(pat, String(str).toLowerCase()) };
}

/** One `.gitignore` pattern (no leading `/`, no trailing `/`); also matches anything below it. */
function gitignorePatternMatcher(line, anchored) {
  if (!anchored) return (rel) => rel.split('/').some(seg => matchName(line, seg));
  const pat = line.split('/');
  if (pat[pat.length - 1] === '**') pat[pat.length - 1] = '*';
  pat.push('**');
  return (rel) => wildcardMatch(pat, rel.split('/'), seg => seg === '**', matchName);
}

function bufferToUtf8Text(buf) {
  if (buf.subarray(0, 8192).includes(0)) throw new Error('Binary file, cannot read as text');
  return buf.toString('utf8');
}

async function readTextBufferAsync(abs, maxBytes = MAX_READ_BYTES) {
  const st = await fs.promises.stat(abs);
  if (st.isDirectory()) {
    const err = new Error('Path is a directory, not a file');
    err.code = 'EISDIR';
    throw err;
  }
  if (st.size > maxBytes) {
    throw new Error(`File too large to read as text (${(st.size / 1048576).toFixed(1)} MB)`);
  }
  const buf = await fs.promises.readFile(abs);
  if (buf.subarray(0, 8192).includes(0)) throw new Error('Binary file, cannot read as text');
  return buf;
}

async function readTextFileAsync(abs, maxBytes = MAX_READ_BYTES) {
  return (await readTextBufferAsync(abs, maxBytes)).toString('utf8');
}

function isUtf8(buf) {
  return Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);
}

/**
 * Reads a file for editing without losing bytes. Files that are not valid UTF-8
 * (older Windows-1252 / Latin-1 text, for example) are mapped one byte to one
 * character, so whatever the edit does not touch is written back unchanged.
 */
async function readEditableTextAsync(abs) {
  const raw = await readTextBufferAsync(abs);
  const encoding = isUtf8(raw) ? 'utf8' : 'latin1';
  return { text: raw.toString(encoding), raw, encoding };
}

/** In a non-UTF-8 file only ASCII is unambiguous: refuse to guess at anything else. */
function assertEncodableEdits(encoding, edits, rel) {
  if (encoding === 'utf8') return;
  for (const e of edits) {
    for (const key of ['old_text', 'new_text', 'expected_start', 'expected_end']) {
      if (/[^\x00-\x7f]/.test(String(e?.[key] ?? ''))) {
        throw new Error(`"${rel}" is not UTF-8, so ${key} may only contain plain ASCII characters. Nothing was changed. Use a smaller ASCII-only edit, or ask the user to convert the file to UTF-8 first.`);
      }
    }
  }
}

/**
 * Reading a non-UTF-8 file shows its accented letters as U+FFFD. Writing that text
 * back would replace them for good, so refuse it.
 */
function assertNotLossyRewrite(prevBuf, content, rel) {
  if (prevBuf && content.includes('\uFFFD') && !isUtf8(prevBuf) && !prevBuf.subarray(0, 8192).includes(0)) {
    throw new Error(`"${rel}" is not UTF-8 and the new content contains "\uFFFD" where its original characters could not be read. Nothing was changed. Use edit_file for an ASCII-only edit, or ask the user to convert the file to UTF-8 first.`);
  }
}

async function pathExists(p) {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

function extractFileOutline(text, absPath, maxChars = 15000) {
  const ext = path.extname(absPath).toLowerCase();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const symbols = [];
  const MAX_SYMBOLS = 200;
  const MAX_OUTLINE_CHARS = Math.max(0, Math.floor(Number(maxChars) || 15000));
  let chars = 0;
  let truncated = false;
  const push = (lineNum, label) => {
    const clean = label.trim().replace(/\s+/g, ' ').slice(0, 140);
    const entry = `${lineNum}: ${clean}`;
    const nextChars = chars + (symbols.length ? 1 : 0) + entry.length;
    if (symbols.length >= MAX_SYMBOLS || nextChars > MAX_OUTLINE_CHARS) {
      truncated = true;
      return false;
    }
    symbols.push(entry);
    chars = nextChars;
    return true;
  };

  if (ext === '.json') {
    let depth = 0;
    let inStr = false;
    let escNext = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (depth === 1) {
        const m = line.match(/^\s*"([^"]+)"\s*:/);
        if (m && !push(i + 1, `"${m[1]}"`)) break;
      }
      for (let j = 0; j < line.length; j++) {
        const ch = line[j];
        if (escNext) { escNext = false; continue; }
        if (ch === '\\' && inStr) { escNext = true; continue; }
        if (ch === '"') { inStr = !inStr; continue; }
        if (!inStr) {
          if (ch === '{') depth++;
          else if (ch === '}') depth = Math.max(0, depth - 1);
        }
      }
    }
  } else if (ext === '.md' || ext === '.mdx') {
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*```/.test(l)) { inFence = !inFence; continue; }
      if (!inFence && /^#{1,4}\s+\S/.test(l)) {
        if (!push(i + 1, l)) break;
      }
    }
  } else if (ext === '.py') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*(?:async\s+def|def|class)\s+[A-Za-z_]\w*/.test(l)) {
        if (!push(i + 1, l.replace(/:\s*$/, ''))) break;
      }
    }
  } else if (ext === '.go') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*(?:func\s+|type\s+[A-Za-z_]\w*\s+(?:struct|interface)\b)/.test(l)) {
        if (!push(i + 1, l.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else if (ext === '.rs') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|impl|mod)\b/.test(l)) {
        if (!push(i + 1, l.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else if (ext === '.cs') {
    const csSkip = new Set(['if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock', 'fixed', 'return', 'new', 'throw', 'await']);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      if (/^namespace\s+[A-Za-z_][\w.]*\s*[;{]?/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      } else if (/^(?:(?:public|internal|private|protected|file|static|abstract|sealed|partial|readonly|ref|unsafe|new)\s+)*(?:record\s+(?:class|struct)|class|struct|interface|enum|delegate)\s+[A-Za-z_][\w<>,\s]*/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      } else if (/^\[(?:Http(?:Get|Post|Put|Delete|Patch)|Route|Fact|Theory|Test|TestMethod)\b/.test(trimmed)) {
        if (!push(i + 1, trimmed)) break;
      } else if (/^(?:(?:public|internal|private|protected|static|virtual|override|abstract|sealed|async|extern|unsafe|new|partial)\s+)+(?:[\w<>?[\],.]+\s+)+([A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?:where\b[^{;]*)?(?:\{|=>|$)/.test(trimmed)) {
        const m = trimmed.match(/([A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\(/);
        if (m && !csSkip.has(m[1]) && !push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      } else if (/^(?:(?:public|internal|private|protected|static|virtual|override|abstract|required|new)\s+)+[\w<>?[\],.]+\s+[A-Za-z_]\w*\s*\{\s*(?:get|set|init)\b/.test(trimmed)) {
        if (!push(i + 1, trimmed)) break;
      }
    }
  } else if (ext === '.csproj' || ext === '.fsproj' || ext === '.vbproj') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^<(?:TargetFrameworks?|PackageReference|ProjectReference)\b/.test(trimmed)) {
        if (!push(i + 1, trimmed)) break;
      }
    }
  } else if (ext === '.sln') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^Project\s*\(/.test(trimmed)) {
        if (!push(i + 1, trimmed)) break;
      }
    }
  } else if (ext === '.java') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      if (/^(?:package\s+[A-Za-z_][\w.]*;|(?:(?:public|private|protected|abstract|final|sealed|non-sealed|static)\s+)*(?:class|interface|enum|record)\s+[A-Za-z_]\w*|(?:(?:public|private|protected|static|final|synchronized|abstract|default|native)\s+)+(?:<[^>]+>\s+)?[\w<>?[\],.]+\s+[A-Za-z_]\w*\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{?)/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else if (['.c', '.h', '.cpp', '.hpp', '.cc', '.cxx', '.hh'].includes(ext)) {
    const cSkip = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'sizeof']);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      if (/^(?:namespace\s+[A-Za-z_]\w*|(?:template\s*<[^>]+>\s*)?(?:class|struct|enum(?:\s+class)?|union)\s+[A-Za-z_]\w*|#define\s+[A-Za-z_]\w*)/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      } else if (/^(?:(?:static|inline|virtual|extern|constexpr|const|unsigned|signed|struct)\s+)*[\w:*&<>]+\s+[A-Za-z_~][\w:~]*\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?\{/.test(trimmed)) {
        const m = trimmed.match(/([A-Za-z_~]\w*)\s*\(/);
        if (m && !cSkip.has(m[1]) && !push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else if (ext === '.sql') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|INDEX|UNIQUE\s+INDEX|FUNCTION|PROCEDURE|TRIGGER|SCHEMA|TYPE)\b/i.test(trimmed)) {
        if (!push(i + 1, trimmed)) break;
      }
    }
  } else if (ext === '.yml' || ext === '.yaml') {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^[A-Za-z0-9_.-]+\s*:/.test(l)) {
        if (!push(i + 1, l.trim())) break;
      }
    }
  } else if (['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'].includes(ext)) {
    const jsSkip = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'return', 'new', 'throw', 'await']);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const trimmed = l.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      let matched = false;
      if (/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?\s+[A-Za-z_$][\w$]*|class\s+[A-Za-z_$][\w$]*|interface\s+[A-Za-z_$][\w$]*|type\s+[A-Za-z_$][\w$]*\s*=|enum\s+[A-Za-z_$][\w$]*)/.test(trimmed)) {
        matched = true;
      } else if (/^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(l)) {
        matched = true;
      } else if (/^export\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*/.test(trimmed)) {
        matched = true;
      } else if (/^(?:  |\t)(?:public|private|protected|static|readonly|async|get|set|\s)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::[^{;]+)?\{/.test(l)) {
        const m = l.match(/([A-Za-z_$][\w$]*)\s*\(/);
        if (m && !jsSkip.has(m[1])) matched = true;
      }
      if (matched) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  } else {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^(?:export\s+)?(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:async\s+)?(?:class|function|def|func|fn|struct|interface|enum|trait|module)\s+[A-Za-z_$][\w$]*/.test(trimmed)) {
        if (!push(i + 1, trimmed.replace(/\s*\{\s*$/, ''))) break;
      }
    }
  }
  return { symbols, truncated, totalLines: lines.length };
}

function createFsHelpers({ pathGuard, getProjectRoot, isProtectSecrets, snapshots }) {
  const MAX_SINGLE_SNAPSHOT_BYTES = snapshots.MAX_SINGLE_SNAPSHOT_BYTES;
  // Per-file async mutex to serialize concurrent mutations to the same file
  const fileLockChains = new Map();
  async function withFileLock(absPaths, fn) {
    const list = Array.isArray(absPaths) ? absPaths : [absPaths];
    const keys = [...new Set(list.filter(Boolean).map(p => (process.platform === 'win32' ? p.toLowerCase() : p)))].sort();
    if (!keys.length) return await fn();
    const prevPromises = keys.map(k => fileLockChains.get(k) || Promise.resolve());
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const waitAll = Promise.all(prevPromises).catch(() => {});
    const chainTail = waitAll.then(() => gate);
    for (const k of keys) fileLockChains.set(k, chainTail);
    await waitAll;
    try {
      return await fn();
    } finally {
      release();
      for (const k of keys) {
        if (fileLockChains.get(k) === chainTail) fileLockChains.delete(k);
      }
    }
  }

  // Idempotent retry cache for edit_file / edit_files (handles retries with new JSON-RPC IDs)
  const EDIT_IDEMPOTENT_TTL_MS = 30000;
  const EDIT_IDEMPOTENT_MAX = 100;
  const recentEditOutcomes = new Map();

  function pruneEditOutcomes() {
    const now = Date.now();
    for (const [k, v] of recentEditOutcomes.entries()) {
      if (now - v.ts > EDIT_IDEMPOTENT_TTL_MS) recentEditOutcomes.delete(k);
    }
    while (recentEditOutcomes.size > EDIT_IDEMPOTENT_MAX) {
      const oldest = recentEditOutcomes.keys().next().value;
      if (oldest === undefined) break;
      recentEditOutcomes.delete(oldest);
    }
  }

  function makeEditCacheKey(sessionId, toolName, argsObj) {
    try {
      return sha256hex(JSON.stringify([sessionId || '', toolName, argsObj || {}]));
    } catch {
      return '';
    }
  }

  function recordIdempotentEditResult(cacheKey, result, postHashes) {
    if (!cacheKey || !postHashes || postHashes.size === 0) return;
    recentEditOutcomes.set(cacheKey, { ts: Date.now(), result, postHashes });
    pruneEditOutcomes();
  }

  async function tryGetIdempotentEditResult(cacheKey) {
    if (!cacheKey) return null;
    pruneEditOutcomes();
    const cached = recentEditOutcomes.get(cacheKey);
    if (!cached) return null;
    const ageMs = Date.now() - cached.ts;
    if (ageMs > EDIT_IDEMPOTENT_TTL_MS) {
      recentEditOutcomes.delete(cacheKey);
      return null;
    }
    for (const [absPath, expectedHash] of cached.postHashes.entries()) {
      try {
        const curBuf = await fs.promises.readFile(absPath);
        if (sha256Buf(curBuf) !== expectedHash) return null;
      } catch {
        return null;
      }
    }
    return {
      ...cached.result,
      text: `${cached.result.text}\n\n[note: idempotent retry — this exact edit was already applied ${ageMs}ms ago and the file on disk still matches]`
    };
  }

  // Async .gitattributes EOL cache (per projectRoot, 10s TTL)
  let gitAttrEolCache = { root: '', ts: 0, eol: null };
  async function getRepoGitattributesEolAsync(projectRoot) {
    const now = Date.now();
    if (gitAttrEolCache.root === projectRoot && now - gitAttrEolCache.ts < 10000) {
      return gitAttrEolCache.eol;
    }
    let eol = null;
    try {
      const raw = await fs.promises.readFile(path.join(projectRoot, '.gitattributes'), 'utf8');
      if (/(?:^|\s)eol=crlf\b/im.test(raw)) eol = '\r\n';
      else if (/(?:^|\s)eol=lf\b/im.test(raw)) eol = '\n';
    } catch {}
    gitAttrEolCache = { root: projectRoot, ts: now, eol };
    return eol;
  }

  async function detectPreferredEolAsync(prevBuf, projectRoot) {
    if (Buffer.isBuffer(prevBuf) && prevBuf.length > 0) {
      const s = prevBuf.toString('utf8');
      const totalLf = (s.match(/\n/g) || []).length;
      if (totalLf > 0) {
        const crlfCount = (s.match(/\r\n/g) || []).length;
        const lfOnlyCount = totalLf - crlfCount;
        if (crlfCount > 0 && crlfCount >= lfOnlyCount) return '\r\n';
        if (lfOnlyCount > 0) return '\n';
      }
    }
    return await getRepoGitattributesEolAsync(projectRoot);
  }

  function normalizeEol(content, targetEol) {
    if (!targetEol) return content;
    if (targetEol === '\r\n') return content.replace(/\r?\n/g, '\r\n');
    if (targetEol === '\n') return content.replace(/\r\n/g, '\n');
    return content;
  }

  const SHELL_DEDUP_COOLDOWN_MS = 8000;
  const SHELL_DEDUP_MAX = 100;
  const activeShellRuns = new Map();
  const recentCompletedShellRuns = new Map();
  let shellRunSeq = 0;

  async function loadGitignoreMatcherAsync(root) {
    let raw = '';
    try { raw = await fs.promises.readFile(path.join(root, '.gitignore'), 'utf8'); } catch { return null; }
    const rules = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      const dirOnly = line.endsWith('/');
      if (dirOnly) line = line.slice(0, -1);
      const anchored = line.startsWith('/');
      if (anchored) line = line.slice(1);
      if (!line) continue;
      const hasSlash = line.includes('/');
      rules.push({ dirOnly, matches: gitignorePatternMatcher(line, anchored || hasSlash) });
    }
    if (!rules.length) return null;
    return (relPosix, isDir) => {
      const clean = relPosix.replace(/^\/+/, '');
      for (const r of rules) {
        if (r.dirOnly && !isDir) continue;
        if (r.matches(clean)) return true;
      }
      return false;
    };
  }

  async function walkFiles(dir, state = null, depth = 0, useGitignore = true) {
    if (!state) {
      const root = pathGuard.realpathOrAncestor(getProjectRoot());
      state = {
        files: [],
        truncated: false,
        root,
        ignore: useGitignore ? await loadGitignoreMatcherAsync(root) : null
      };
    }
    if (depth > MAX_WALK_DEPTH || state.files.length >= MAX_WALK_FILES) {
      state.truncated = true;
      return state;
    }
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return state; }
    for (const e of entries) {
      if (state.files.length >= MAX_WALK_FILES) { state.truncated = true; break; }
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const isDir = e.isDirectory();
      if (state.ignore) {
        const relPosix = path.relative(state.root, full).split(path.sep).join('/');
        if (relPosix && !relPosix.startsWith('..') && state.ignore(relPosix, isDir)) continue;
      }
      if (isDir) await walkFiles(full, state, depth + 1, useGitignore);
      else if (e.isFile()) state.files.push(full);
    }
    return state;
  }

  async function listDirectoryTreeAsync(rootDir, maxDepth, maxEntries = MAX_TREE_ENTRIES) {
    const lines = [];
    let count = 0;
    let truncated = false;
    const walk = async (dir, depth) => {
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1;
        const bd = b.isDirectory() ? 0 : 1;
        return ad - bd || a.name.localeCompare(b.name);
      });
      const indent = '  '.repeat(depth);
      for (const e of entries) {
        if (count >= maxEntries) { truncated = true; return; }
        count++;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) {
            lines.push(`${indent}${e.name}/ (skipped)`);
            continue;
          }
          lines.push(`${indent}${e.name}/`);
          if (depth + 1 < maxDepth) await walk(full, depth + 1);
        } else {
          let size = 0;
          try { size = (await fs.promises.stat(full)).size; } catch {}
          lines.push(`${indent}${e.name} (${formatBytesShort(size)})`);
        }
      }
    };
    await walk(rootDir, 0);
    if (truncated) lines.push(`\n[note: output capped at ${maxEntries} entries]`);
    return lines;
  }

  async function detectProjectManifestsAsync(rootDir) {
    const notes = [];
    try {
      const pkg = JSON.parse(await fs.promises.readFile(path.join(rootDir, 'package.json'), 'utf8'));
      const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
      notes.push(`Node.js (package.json): ${pkg.name || '(unnamed)'}${pkg.version ? '@' + pkg.version : ''}${scripts.length ? ' · Scripts: ' + scripts.join(', ') : ''}`);
    } catch {}
    try {
      const txt = (await fs.promises.readFile(path.join(rootDir, 'pyproject.toml'), 'utf8')).slice(0, 8192);
      const m = txt.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      notes.push(`Python (pyproject.toml)${m ? ': ' + m[1] : ''}`);
    } catch {}
    try {
      const txt = (await fs.promises.readFile(path.join(rootDir, 'Cargo.toml'), 'utf8')).slice(0, 8192);
      const m = txt.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      notes.push(`Rust (Cargo.toml)${m ? ': ' + m[1] : ''}`);
    } catch {}
    try {
      const txt = (await fs.promises.readFile(path.join(rootDir, 'go.mod'), 'utf8')).slice(0, 2048);
      const m = txt.match(/^\s*module\s+(\S+)/m);
      notes.push(`Go (go.mod)${m ? ': ' + m[1] : ''}`);
    } catch {}
    try {
      const txt = (await fs.promises.readFile(path.join(rootDir, 'Makefile'), 'utf8')).slice(0, 16384);
      const targets = [...txt.matchAll(/^([A-Za-z0-9_.-]+)\s*:/gm)].map(m => m[1]).filter(t => !t.startsWith('.')).slice(0, 12);
      notes.push(`Makefile${targets.length ? ' · Targets: ' + targets.join(', ') : ''}`);
    } catch {}
    try {
      const entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
      const names = entries.filter(e => e.isFile()).map(e => e.name);
      const slns = names.filter(n => n.toLowerCase().endsWith('.sln'));
      const csprojs = names.filter(n => /\.(csproj|fsproj)$/i.test(n));
      if (slns.length || csprojs.length) {
        notes.push(`.NET (${[...slns, ...csprojs].slice(0, 4).join(', ')})`);
      }
      if (names.includes('pom.xml')) notes.push('Java / Maven (pom.xml)');
      if (names.includes('build.gradle') || names.includes('build.gradle.kts')) {
        notes.push(`Gradle (${names.includes('build.gradle.kts') ? 'build.gradle.kts' : 'build.gradle'})`);
      }
      if (names.includes('CMakeLists.txt')) notes.push('C/C++ (CMakeLists.txt)');
    } catch {}
    return notes;
  }

  async function suggestNearbyFilesAsync(absTarget) {
    try {
      const dir = path.dirname(absTarget);
      const base = path.basename(absTarget).toLowerCase();
      const baseStem = path.parse(base).name;
      const baseExt = path.extname(base);
      const entries = await fs.promises.readdir(dir);
      const protectSecrets = isProtectSecrets();
      const root = pathGuard.realpathOrAncestor(getProjectRoot());
      const safeEntries = entries.filter(name => {
        if (name.toLowerCase() === '.git') return false;
        if (!protectSecrets) return true;
        const full = path.join(dir, name);
        const relPosix = path.relative(root, full).split(path.sep).join('/');
        if (isSensitiveRelPath(relPosix) || pathGuard.isSensitivePath(full)) return false;
        return true;
      });
      if (!safeEntries.length) return '';
      const scored = safeEntries.map(name => {
        const low = name.toLowerCase();
        const stem = path.parse(low).name;
        let score = 0;
        if (low === base) score += 100;
        if (base.length >= 3 && (low.startsWith(base.slice(0, 3)) || base.startsWith(low.slice(0, 3)))) score += 30;
        if (baseStem && stem && (low.includes(baseStem) || baseStem.includes(stem))) score += 25;
        if (baseExt && path.extname(low) === baseExt) score += 10;
        return { name, score };
      }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
      const top = scored.slice(0, 5).map(x => x.name);
      const relDir = pathGuard.relOf(dir);
      return ` Nearby files in ${relDir === '.' ? '.' : relDir + '/'}: ${top.join(', ')}`;
    } catch {
      return '';
    }
  }

  function wrapFsErr(err, relLabel) {
    const projectRoot = getProjectRoot();
    const canonicalRoot = pathGuard.realpathOrAncestor(projectRoot);
    return new Error(sanitizeFsError(err, relLabel, projectRoot, canonicalRoot));
  }

  return {
    MAX_SINGLE_SNAPSHOT_BYTES,
    withFileLock,
    makeEditCacheKey,
    recordIdempotentEditResult,
    tryGetIdempotentEditResult,
    getRepoGitattributesEolAsync,
    detectPreferredEolAsync,
    normalizeEol,
    loadGitignoreMatcherAsync,
    walkFiles,
    listDirectoryTreeAsync,
    detectProjectManifestsAsync,
    suggestNearbyFilesAsync,
    wrapFsErr
  };
}

function resolveSafeRelPathArg(pathGuard, rawPath, fieldName, { forMutation = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || /[\r\n\0]/.test(rawPath)) {
    throw new Error(`Invalid ${fieldName}: must be a single-line non-empty relative path`);
  }
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('-')) {
    throw new Error(`Invalid ${fieldName} "${trimmed}": paths must not start with "-"`);
  }
  const abs = pathGuard.resolveInProject(trimmed);
  pathGuard.assertNotSensitive(abs);
  if (forMutation) {
    pathGuard.assertNotGuardConfig(abs);
    pathGuard.assertNotGitInternal(abs);
  }
  const rel = pathGuard.relOf(abs);
  if (rel === '.' || !rel) return '.';
  return rel.startsWith('-') ? `./${rel}` : rel;
}

module.exports = {
  SKIP_DIRS,
  MAX_WALK_FILES,
  MAX_WALK_DEPTH,
  MAX_READ_BYTES,
  MAX_READ_FILES_BATCH,
  MAX_READ_FILES_TOTAL_BYTES,
  MAX_TREE_ENTRIES,
  NOISY_SEARCH_BASENAMES,
  LOCKFILE_EXCLUDES,
  isNoisySearchFile,
  globToRegExp,
  bufferToUtf8Text,
  readTextFileAsync,
  readEditableTextAsync,
  assertEncodableEdits,
  assertNotLossyRewrite,
  pathExists,
  extractFileOutline,
  resolveSafeRelPathArg,
  createFsHelpers
};
