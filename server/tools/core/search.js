'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { isSensitiveRelPath, buildSafeChildEnv } = require('../../security');
const {
  SKIP_DIRS,
  MAX_WALK_FILES,
  MAX_WALK_DEPTH,
  MAX_READ_BYTES,
  NOISY_SEARCH_BASENAMES,
  LOCKFILE_EXCLUDES,
  isNoisySearchFile,
  globToRegExp,
  readTextFileAsync,
  pathExists
} = require('../shared/fs-helpers');
const { formatBytesShort, safePrefix } = require('../shared/output');
const { withRegexMatcher } = require('../shared/regex-matcher');

const REGEX_TIMEOUT_MS = 5000;
const REGEX_TIMEOUT_TEXT = 'Search stopped: this regex took too long to match. Use a simpler regex or a plain-text query.';

  function execSearchProcess(bin, args, cwd, env, timeoutMs = 10000, killJob = null) {
    const terminateChild = (child) => {
      if (typeof killJob === 'function') killJob({ pid: child.pid });
      else { try { child.kill(); } catch {} }
    };
    return new Promise((resolve) => {
      const child = spawn(bin, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32'
      });
      const chunks = [];
      let totalBytes = 0;
      const MAX_BUF = 4 * 1024 * 1024;
      let cappedBuf = false;
      let didTimeout = false;
      let settled = false;
      let forceTimer = null;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        resolve(res);
      };
      child.stdout.on('data', (d) => {
        if (cappedBuf) return;
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        if (totalBytes + buf.length > MAX_BUF) {
          chunks.push(buf.subarray(0, Math.max(0, MAX_BUF - totalBytes)));
          totalBytes = MAX_BUF;
          cappedBuf = true;
          terminateChild(child);
          return;
        }
        chunks.push(buf);
        totalBytes += buf.length;
      });
      child.stderr.resume();
      const timer = setTimeout(() => {
        didTimeout = true;
        terminateChild(child);
        forceTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          done({ exitCode: -1, stdout: Buffer.concat(chunks, totalBytes).toString('utf8'), timedOut: true, cappedBuf });
        }, 1500);
        // Deliberately ref'd: resolves the awaited search-process Promise.
      }, timeoutMs);
      child.on('close', (code) => done({ exitCode: code, stdout: Buffer.concat(chunks, totalBytes).toString('utf8'), timedOut: didTimeout, cappedBuf }));
      child.on('error', () => done({ exitCode: -1, stdout: '', timedOut: false, cappedBuf: false, spawnErr: true }));
    });
  }

  async function findGitRepoRootAsync(pathGuard, startAbs, projectRoot) {
    const rootCanon = pathGuard.realpathOrAncestor(projectRoot);
    let cur = pathGuard.realpathOrAncestor(startAbs);
    for (;;) {
      if (await pathExists(path.join(cur, '.git'))) return cur;
      const isRoot = process.platform === 'win32'
        ? cur.toLowerCase() === rootCanon.toLowerCase()
        : cur === rootCanon;
      if (isRoot) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return '';
  }

  async function discoverSubmoduleRootsAsync(pathGuard, projectRoot, targetAbs, gitBin, env, killJob = null) {
    const subs = [];
    if (!(await pathExists(path.join(projectRoot, '.gitmodules')))) return subs;
    const res = await execSearchProcess(
      gitBin,
      ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', 'submodule', 'status', '--recursive'],
      projectRoot,
      env,
      5000,
      killJob
    );
    if (res.spawnErr || res.exitCode !== 0 || !res.stdout) return subs;
    const targetNorm = process.platform === 'win32' ? path.resolve(targetAbs).toLowerCase() : path.resolve(targetAbs);
    const seen = new Set();
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const m = rawLine.match(/^\s*[-+U ]?[0-9a-f]{40,}\s+(.+?)(?:\s+\([^)]*\))?$/i);
      if (!m) continue;
      const subRel = m[1].trim();
      if (!subRel) continue;
      let subAbs;
      try {
        subAbs = pathGuard.resolveInProject(subRel);
      } catch {
        continue;
      }
      if (!(await pathExists(path.join(subAbs, '.git')))) continue;
      const subNorm = process.platform === 'win32' ? subAbs.toLowerCase() : subAbs;
      const prefix = targetNorm.endsWith(path.sep) ? targetNorm : targetNorm + path.sep;
      if (subNorm === targetNorm || subNorm.startsWith(prefix)) {
        if (!seen.has(subNorm)) {
          seen.add(subNorm);
          subs.push(subAbs);
        }
      }
    }
    return subs;
  }

  async function tryFastSearchAsync(deps, { projectRoot, targetAbs, targetRel, query, case_insensitive, regex, ctx, files_only, filePattern, fileRe, fileNeedle, searchRe, needle, protectSecrets, maxMatches, maxMatchesPerFile, offset, maxOutputChars }) {
    const { pathGuard } = deps;
    const env = buildSafeChildEnv();
    if (!deps.isSkipJail()) env.GIT_CEILING_DIRECTORIES = path.dirname(deps.pathGuard.realpathOrAncestor(projectRoot));

    const formatFileGroups = (fileMap, skippedSecretCount, timedOut, cappedBuf, backendName) => {
      const blocks = [];
      let totalChars = 0;
      let matchCount = 0;
      let charCapped = false;
      const entriesWithMatches = [...fileMap.entries()].filter(([, e]) => e && e.matchCount > 0);
      const totalMatchingFiles = entriesWithMatches.length;
      let displayedFiles = 0;
      const sep = files_only ? '\n' : '\n\n';
      const buildNote = (isCharCapped, dispFiles) => {
        const starved = Math.max(0, totalMatchingFiles - offset - dispFiles);
        const notes = [];
        if (offset > 0) notes.push(`skipped first ${offset} matching file(s) via offset`);
        if (matchCount >= maxMatches) notes.push(`results capped at ${maxMatches} matches`);
        if (isCharCapped) notes.push(`output capped at ${maxOutputChars.toLocaleString('en-US')} chars — pass path, file_pattern, or files_only:true to narrow`);
        if (starved > 0) notes.push(`${starved} more matching file${starved === 1 ? '' : 's'} omitted — pass offset=${offset + dispFiles} to continue`);
        if (skippedSecretCount > 0) notes.push(`skipped ${skippedSecretCount} protected secret file${skippedSecretCount === 1 ? '' : 's'}`);
        if (cappedBuf) notes.push('search output buffer capped — pass path or file_pattern to narrow');
        if (timedOut) notes.push('search timed out; results may be incomplete');
        return notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
      };
      const reservedNoteLen = buildNote(true, 0).length;
      const bodyBudget = Math.max(0, maxOutputChars - reservedNoteLen);
      for (let idx = offset; idx < entriesWithMatches.length; idx++) {
        const [rel, entry] = entriesWithMatches[idx];
        if (matchCount >= maxMatches || charCapped) break;
        const remainingMatches = maxMatches - matchCount;
        const fileCap = Math.min(maxMatchesPerFile, remainingMatches);
        const takeMatches = Math.min(entry.matchCount, fileCap);
        const perFileTruncated = entry.matchCount > takeMatches && takeMatches === maxMatchesPerFile && maxMatchesPerFile < remainingMatches;
        if (files_only) {
          const shownCnt = perFileTruncated ? entry.matchCount : takeMatches;
          const line = `${rel} (${shownCnt} match${shownCnt === 1 ? '' : 'es'})`;
          const addLen = (blocks.length ? 1 : 0) + line.length;
          if (totalChars + addLen > bodyBudget) {
            if (blocks.length === 0 && bodyBudget > 0) {
              blocks.push(safePrefix(line, bodyBudget));
              totalChars = blocks[0].length;
              matchCount += takeMatches;
              displayedFiles++;
            }
            charCapped = true;
            break;
          }
          matchCount += takeMatches;
          blocks.push(line);
          totalChars += addLen;
          displayedFiles++;
          continue;
        }
        const outLines = [`=== ${rel} ===`];
        let usedMatches = 0;
        let prevLineNum = -1;
        for (const row of entry.rows) {
          if (row.isMatch) {
            if (usedMatches >= takeMatches) break;
            usedMatches++;
          }
          if (ctx > 0 && prevLineNum >= 0 && row.lineNum > prevLineNum + 1) {
            outLines.push('--');
          }
          const sepChar = ctx > 0 ? (row.isMatch ? ':' : '-') : ':';
          const text = ctx > 0 ? row.text.trimEnd().slice(0, 200) : row.text.trim().slice(0, 200);
          outLines.push(`${row.lineNum}${sepChar} ${text}`);
          prevLineNum = row.lineNum;
        }
        if (perFileTruncated) {
          const extra = entry.matchCount - takeMatches;
          outLines.push(`  ... (+${extra} more match${extra === 1 ? '' : 'es'} in ${rel}; narrow path or increase max_matches_per_file)`);
        }
        const block = outLines.join('\n');
        const addLen = (blocks.length ? 2 : 0) + block.length;
        if (totalChars + addLen > bodyBudget) {
          if (blocks.length === 0 && bodyBudget > 0) {
            const fitted = [];
            let fitLen = 0;
            for (const l of outLines) {
              const lAdd = (fitted.length ? 1 : 0) + l.length;
              if (fitLen + lAdd > bodyBudget) {
                if (fitted.length === 0) fitted.push(safePrefix(l, bodyBudget));
                break;
              }
              fitted.push(l);
              fitLen += lAdd;
            }
            const trimmedBlock = fitted.join('\n');
            if (trimmedBlock) {
              blocks.push(trimmedBlock);
              totalChars = trimmedBlock.length;
              matchCount += takeMatches;
              displayedFiles++;
            }
          }
          charCapped = true;
          break;
        }
        matchCount += takeMatches;
        blocks.push(block);
        totalChars += addLen;
        displayedFiles++;
      }
      const note = buildNote(charCapped, displayedFiles);
      const emptyMsg = offset > 0 && totalMatchingFiles > 0
        ? `No matches at offset ${offset} (${totalMatchingFiles} matching file${totalMatchingFiles === 1 ? '' : 's'} total).`
        : 'No matches.';
      const bodyText = blocks.length ? blocks.join(sep) : emptyMsg;
      const finalText = (bodyText.length + note.length > maxOutputChars)
        ? safePrefix(bodyText, Math.max(0, maxOutputChars - note.length)) + note
        : bodyText + note;
      return {
        text: finalText,
        meta: { query, path: targetRel, matchCount, totalMatchingFiles, offset, backend: backendName, filesOnly: !!files_only }
      };
    };

    const matchesFileFilter = (rel) => {
      if (!fileRe && !fileNeedle) return true;
      const name = path.posix.basename(rel);
      return fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
    };

    // ripgrep (--no-require-git) and the JS walker both honor .gitignore,
    // but git-grep honors it only inside a real repo. Load the project-root
    // matcher once so every backend filters identically even without .git.
    const gitignoreMatcher = deps.fs && typeof deps.fs.loadGitignoreMatcherAsync === 'function'
      ? await deps.fs.loadGitignoreMatcherAsync(pathGuard.realpathOrAncestor(projectRoot))
      : null;
    const isGitignored = (rel) => {
      if (!gitignoreMatcher) return false;
      const clean = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (!clean || clean === '.') return false;
      const parts = clean.split('/');
      // Directory match prunes the whole subtree, like git itself.
      for (let i = 1; i < parts.length; i++) {
        if (gitignoreMatcher(parts.slice(0, i).join('/'), true)) return true;
      }
      return gitignoreMatcher(clean, false);
    };

    const cleanTarget = String(targetRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const targetSegments = new Set(cleanTarget && cleanTarget !== '.' ? cleanTarget.split('/').filter(Boolean) : []);

    const hasSkippedDirSegment = (rel) => {
      const fullNorm = String(rel || '').replace(/\\/g, '/');
      const fullParts = fullNorm.split('/');
      for (let i = 0; i < fullParts.length - 1; i++) {
        if (fullParts[i] === '.git') return true;
      }
      let checkRel = fullNorm;
      if (cleanTarget && cleanTarget !== '.' && checkRel.startsWith(cleanTarget + '/')) {
        checkRel = checkRel.slice(cleanTarget.length + 1);
      }
      const parts = checkRel.split('/');
      for (let i = 0; i < parts.length - 1; i++) {
        if (SKIP_DIRS.has(parts[i])) return true;
      }
      return false;
    };

    // Tier 1: ripgrep (`rg`) on system PATH
    const rgBin = await deps.runner.findSystemBinaryAsync('rg', projectRoot);
    if (rgBin) {
      const rgArgs = [
        '--json', '--hidden', '--no-messages',
        '--max-filesize', '2M',
        '--max-depth', String(MAX_WALK_DEPTH),
        '--glob', '!**/.git/**'
      ];
      for (const d of SKIP_DIRS) {
        if (d !== '.git' && !targetSegments.has(d)) rgArgs.push('--glob', `!**/${d}/**`);
      }
      for (const noisy of NOISY_SEARCH_BASENAMES) rgArgs.push('--glob', `!${noisy}`);
      rgArgs.push('--glob', '!*.min.js', '--glob', '!*.min.css', '--glob', '!*.map', '--glob', '!*.bundle.js');
      if (filePattern) {
        if (/[*?]/.test(filePattern)) {
          rgArgs.push('--iglob', filePattern);
        } else if (!/[[\]{}!]/.test(filePattern)) {
          rgArgs.push('--iglob', filePattern.includes('/') ? `**/*${filePattern}*` : `*${filePattern}*`);
        }
      }
      if (case_insensitive) rgArgs.push('-i');
      if (!regex) rgArgs.push('-F');
      if (ctx > 0 && !files_only) rgArgs.push('-C', String(ctx));
      rgArgs.push('--', query, targetRel || '.');

      const res = await execSearchProcess(rgBin, rgArgs, projectRoot, env, 10000, deps.runner.killJob);
      if (!res.spawnErr && (res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut)) {
        const fileMap = new Map();
        const skippedSecretFiles = new Set();
        for (const rawLine of res.stdout.split('\n')) {
          if (!rawLine || rawLine[0] !== '{') continue;
          let ev;
          try { ev = JSON.parse(rawLine); } catch { continue; }
          if (ev.type !== 'match' && ev.type !== 'context') continue;
          const rawPath = ev.data?.path?.text;
          const lineNum = ev.data?.line_number;
          const lineText = String(ev.data?.lines?.text ?? '').replace(/\r?\n$/, '');
          if (!rawPath || !Number.isInteger(lineNum)) continue;
          const absHit = path.resolve(projectRoot, rawPath);
          const rel = pathGuard.relOf(absHit);
          if (hasSkippedDirSegment(rel)) continue;
          if (isGitignored(rel)) continue;
          if (protectSecrets && (isSensitiveRelPath(rel) || pathGuard.isSensitivePath(absHit))) {
            skippedSecretFiles.add(rel);
            continue;
          }
          if (isNoisySearchFile(rel) || !matchesFileFilter(rel)) continue;
          let entry = fileMap.get(rel);
          if (!entry) {
            entry = { matchCount: 0, rows: [] };
            fileMap.set(rel, entry);
          }
          const isMatch = ev.type === 'match';
          if (isMatch) entry.matchCount++;
          entry.rows.push({ lineNum, text: lineText, isMatch });
        }
        if (!(res.cappedBuf && fileMap.size === 0)) {
          return formatFileGroups(fileMap, skippedSecretFiles.size, res.timedOut, res.cappedBuf, 'rg');
        }
      }
    }

    // Tier 2: `git grep --untracked` across nearest git repo and any submodules inside targetAbs
    const hasNonPosixRegex = regex && /\\(?:[dDwWsSbBxu0-9])|\(\?[=:!<]|[*+?}]\?/.test(query);
    const nearestGitRoot = !hasNonPosixRegex ? await findGitRepoRootAsync(pathGuard, targetAbs || projectRoot, projectRoot) : '';
    if (!hasNonPosixRegex && nearestGitRoot) {
      const gitBin = await deps.runner.findSystemBinaryAsync('git', projectRoot);
      if (gitBin) {
        const repoRoots = [nearestGitRoot];
        const rootCanon = pathGuard.realpathOrAncestor(projectRoot);
        const isSuperRoot = (process.platform === 'win32' ? nearestGitRoot.toLowerCase() === rootCanon.toLowerCase() : nearestGitRoot === rootCanon);
        if (isSuperRoot) {
          const subs = await discoverSubmoduleRootsAsync(pathGuard, projectRoot, targetAbs || projectRoot, gitBin, env, deps.runner.killJob);
          for (const s of subs) {
            const sNorm = process.platform === 'win32' ? s.toLowerCase() : s;
            const nNorm = process.platform === 'win32' ? nearestGitRoot.toLowerCase() : nearestGitRoot;
            if (sNorm !== nNorm) repoRoots.push(s);
          }
        }

        const fileMap = new Map();
        const skippedSecretFiles = new Set();
        let anyTimedOut = false;
        let anyCappedBuf = false;
        let anySucceeded = false;
        const undecided = []; // rows whose match/context status needs the regex

        for (const repoRoot of repoRoots) {
          const relFromRepo = path.relative(repoRoot, targetAbs || projectRoot).split(path.sep).join('/');
          const subTarget = (!relFromRepo || relFromRepo === '.' || relFromRepo.startsWith('..')) ? '.' : relFromRepo;
          const gArgs = [
            '--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false',
            'grep', '-n', '-z', '-I', '--no-color', '--untracked'
          ];
          if (case_insensitive) gArgs.push('-i');
          gArgs.push(regex ? '-E' : '-F');
          if (ctx > 0 && !files_only) gArgs.push('-C', String(ctx));
          gArgs.push('-e', query, '--', subTarget);
          for (const d of SKIP_DIRS) {
            if (d !== '.git' && !targetSegments.has(d)) gArgs.push(`:(glob,exclude)**/${d}/**`);
          }
          gArgs.push(...LOCKFILE_EXCLUDES);

          const res = await execSearchProcess(gitBin, gArgs, repoRoot, env, 10000, deps.runner.killJob);
          if (res.spawnErr || !(res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut)) {
            continue;
          }
          anySucceeded = true;
          if (res.timedOut) anyTimedOut = true;
          if (res.cappedBuf) anyCappedBuf = true;
          for (const rawLine of res.stdout.split('\n')) {
            if (!rawLine || rawLine === '--') continue;
            const z1 = rawLine.indexOf('\0');
            if (z1 < 0) continue;
            const z2 = rawLine.indexOf('\0', z1 + 1);
            if (z2 < 0) continue;
            const rawPath = rawLine.slice(0, z1);
            const lineNum = Number(rawLine.slice(z1 + 1, z2));
            const lineText = rawLine.slice(z2 + 1).replace(/\r$/, '');
            if (!rawPath || !Number.isInteger(lineNum)) continue;
            const absHit = path.resolve(repoRoot, rawPath);
            const rel = pathGuard.relOf(absHit);
            if (hasSkippedDirSegment(rel)) continue;
            if (isGitignored(rel)) continue;
            if (protectSecrets && (isSensitiveRelPath(rel) || isSensitiveRelPath(rawPath) || pathGuard.isSensitivePath(absHit))) {
              skippedSecretFiles.add(rel);
              continue;
            }
            if (isNoisySearchFile(rel) || !matchesFileFilter(rel)) continue;
            const needsRegex = ctx > 0 && !!searchRe;
            const isMatch = ctx === 0
              ? true
              : (needsRegex
                ? false
                : (case_insensitive ? lineText.toLowerCase().includes(needle) : lineText.includes(needle)));
            let entry = fileMap.get(rel);
            if (!entry) {
              entry = { matchCount: 0, rows: [] };
              fileMap.set(rel, entry);
            }
            if (isMatch) entry.matchCount++;
            const row = { lineNum, text: lineText, isMatch };
            entry.rows.push(row);
            if (needsRegex) undecided.push({ entry, row });
          }
        }
        if (undecided.length) {
          const hits = await withRegexMatcher(searchRe, REGEX_TIMEOUT_MS, match => match(undecided.map(u => u.row.text)));
          if (!hits) throw new Error(REGEX_TIMEOUT_TEXT);
          for (const i of hits) {
            undecided[i].row.isMatch = true;
            undecided[i].entry.matchCount++;
          }
        }
        if (anySucceeded && !(anyCappedBuf && fileMap.size === 0)) {
          return formatFileGroups(fileMap, skippedSecretFiles.size, anyTimedOut, anyCappedBuf, 'git-grep');
        }
      }
    }

    return null;
  }


const tools = [
    {
      name: 'list_directory',

      friendlyName: "List Directory",

      summary: "List files and subdirectories in a folder with compact sizes.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const p = m.path || a.path || '.';
      return isDot(p) ? 'Listed Folders' : `Listed Folders: ${p}`;

      },
      category: 'File Read',
      description: 'List files and folders in a project directory in compact format (dirs/, files with short sizes). Optionally pass depth (1-4, default 1) for a recursive tree view (skips node_modules/.git/dist/etc.).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional relative folder path (defaults to project root ".").' },
          depth: { type: 'number', description: 'Optional recursion depth from 1 to 4 (default 1).' }
        }
      },
      async run({ path: p, depth }, _ctx, deps) {
        if (depth !== undefined && (!Number.isInteger(depth) || depth < 1 || depth > 4)) {
          throw new Error('depth must be an integer between 1 and 4');
        }
        const abs = deps.pathGuard.resolveInProject(p || '.');
        const d = depth !== undefined ? depth : 1;
        const rel = deps.pathGuard.relOf(abs);
        let st;
        try {
          st = await fs.promises.stat(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p || '.'}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
          throw deps.fs.wrapFsErr(err, rel);
        }
        if (!st.isDirectory()) throw new Error(`Not a directory: ${rel}`);
        if (d === 1) {
          let entries;
          try {
            entries = (await fs.promises.readdir(abs, { withFileTypes: true })).sort((a, b) => {
              const ad = a.isDirectory() ? 0 : 1;
              const bd = b.isDirectory() ? 0 : 1;
              return ad - bd || a.name.localeCompare(b.name);
            });
          } catch (err) {
            throw deps.fs.wrapFsErr(err, rel);
          }
          const lines = await Promise.all(entries.map(async e => {
            if (e.isDirectory()) return `${e.name}/`;
            let size = 0;
            try { size = (await fs.promises.stat(path.join(abs, e.name))).size; } catch {}
            return `${e.name} (${formatBytesShort(size)})`;
          }));
          return {
            text: `Directory: ${rel}\n\n${lines.join('\n') || '(empty)'}`,
            meta: { path: rel, depth: 1, count: entries.length }
          };
        }
        const lines = await deps.fs.listDirectoryTreeAsync(abs, d);
        return {
          text: `Directory: ${rel} (depth ${d})\n\n${lines.join('\n') || '(empty)'}`,
          meta: { path: rel, depth: d, count: lines.length }
        };
      }
    },
    {
      name: 'search_files',

      friendlyName: "Search Files",

      summary: "Search file contents across the project with optional regex and filters.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const q = String(m.query ?? a.query ?? '').slice(0, 60);
      const p = m.path || a.path || '.';
      const scopePart = isDot(p) ? '' : ` in ${p}`;
      const cnt = m.matchCount != null ? ` (${m.matchCount} match${m.matchCount === 1 ? '' : 'es'})` : '';
      return `Searched "${q}"${scopePart}${cnt}`;

      },
      category: 'File Read',
      description: 'Search file contents across the project (uses ripgrep or git grep when available, including git submodules, with JS fallback; respects .gitignore and skips build/lock/minified/binary files and protected secrets). Results are grouped by file with per-file caps and pagination (offset).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, description: 'Text or regex pattern to search for.' },
          path: { type: 'string', description: 'Optional relative subdirectory or single file path to scope the search.' },
          case_insensitive: { type: 'boolean', description: 'Match without regard to letter case.' },
          regex: { type: 'boolean', description: 'Treat query as a regular expression (max 200 chars; unsafe backtracking patterns rejected).' },
          file_pattern: { type: 'string', description: 'Optional filename glob (e.g. "*.cs") or path substring filter.' },
          context_lines: { type: 'number', description: 'Optional surrounding context lines (integer 0–5, default 0).' },
          files_only: { type: 'boolean', description: 'Return only matching file paths and match counts.' },
          max_matches_per_file: { type: 'number', description: 'Optional max matches shown per file (integer 1–200; defaults to 20 when searching a directory).' },
          offset: { type: 'number', description: 'Optional number of matching files to skip for pagination (integer >= 0, default 0).' }
        },
        required: ['query']
      },
      async run({ query, path: p, case_insensitive, regex, file_pattern, context_lines, files_only, max_matches_per_file, offset }, _ctx, deps) {
        if (typeof query !== 'string' || !query.length) throw new Error('query must be a non-empty string');
        if (context_lines !== undefined && (!Number.isInteger(context_lines) || context_lines < 0 || context_lines > 5)) {
          throw new Error('context_lines must be an integer between 0 and 5');
        }
        if (max_matches_per_file !== undefined && (!Number.isInteger(max_matches_per_file) || max_matches_per_file < 1 || max_matches_per_file > 200)) {
          throw new Error('max_matches_per_file must be an integer between 1 and 200');
        }
        if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
          throw new Error('offset must be a non-negative integer');
        }
        let searchRe = null;
        if (regex) {
          if (query.length > 200) throw new Error('Regex query too long (limit 200 chars)');
          // Guard against catastrophic backtracking (nested quantifiers / overlapping alternations under quantifiers)
          if (/\((?:[^()\\]|\\.)*[*+?]\s*\)[*+{]|\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)[*+{]/.test(query)) {
            throw new Error('Unsafe regex pattern rejected (nested quantifiers can cause catastrophic backtracking)');
          }
          try { searchRe = new RegExp(query, case_insensitive ? 'i' : ''); }
          catch (e) { throw new Error(`Invalid regex: ${e.message}`); }
        }
        const needle = case_insensitive ? query.toLowerCase() : query;
        const ctx = context_lines !== undefined ? context_lines : 0;
        let fileRe = null;
        let fileNeedle = '';
        if (file_pattern) {
          const fp = String(file_pattern);
          if (/[*?]/.test(fp)) fileRe = globToRegExp(fp);
          else fileNeedle = fp.toLowerCase();
        }
        deps.pathGuard.assertIgnoreRulesUsable();
        const base = deps.pathGuard.resolveInProject(p || '.');
        let baseStat;
        try {
          baseStat = await fs.promises.stat(base);
        } catch (err) {
          throw deps.fs.wrapFsErr(err, p || '.');
        }
        const isDir = baseStat.isDirectory();
        const protectSecrets = deps.isProtectSecrets();
        const MAX_MATCHES = 200;
        const MAX_SEARCH_OUTPUT_CHARS = 25000;
        const effPerFileCap = max_matches_per_file !== undefined ? max_matches_per_file : (isDir ? 20 : MAX_MATCHES);
        const effOffset = offset !== undefined ? offset : 0;
        if (isDir) {
          const fastResult = await tryFastSearchAsync(deps, {
            projectRoot: deps.getProjectRoot(),
            targetAbs: base,
            targetRel: deps.pathGuard.relOf(base),
            query,
            case_insensitive: !!case_insensitive,
            regex: !!regex,
            ctx,
            files_only: !!files_only,
            filePattern: file_pattern ? String(file_pattern) : '',
            fileRe,
            fileNeedle,
            searchRe,
            needle,
            protectSecrets,
            maxMatches: MAX_MATCHES,
            maxMatchesPerFile: effPerFileCap,
            offset: effOffset,
            maxOutputChars: MAX_SEARCH_OUTPUT_CHARS
          });
          if (fastResult) return fastResult;
        }
        const { files, truncated } = isDir ? await deps.fs.walkFiles(base) : { files: [base], truncated: false };
        const matchedEntries = [];
        let skippedSecrets = 0;
        const SEARCH_DEADLINE_MS = Date.now() + 10000;
        let timedOut = false;
        const scanFiles = async (matchRegex) => {
          for (const f of files) {
            if (Date.now() > SEARCH_DEADLINE_MS) { timedOut = true; break; }
            const rel = deps.pathGuard.relOf(f);
            if (protectSecrets && (isSensitiveRelPath(rel) || deps.pathGuard.isSensitivePath(f))) {
              skippedSecrets++;
              continue;
            }
            if (isDir && isNoisySearchFile(rel)) continue;
            if (fileRe || fileNeedle) {
              const name = path.basename(f);
              const ok = fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
              if (!ok) continue;
            }
            let text;
            try { text = await readTextFileAsync(f, 2 * 1024 * 1024); } catch { continue; }
            if (!matchRegex && !(case_insensitive ? text.toLowerCase().includes(needle) : text.includes(needle))) continue;
            const lines = text.replace(/\r\n/g, '\n').split('\n');
            let matchedIdx = [];
            if (matchRegex) {
              matchedIdx = await matchRegex(lines);
              if (!matchedIdx) { timedOut = true; break; }
            } else {
              for (let i = 0; i < lines.length; i++) {
                if (case_insensitive ? lines[i].toLowerCase().includes(needle) : lines[i].includes(needle)) matchedIdx.push(i);
              }
            }
            if (!matchedIdx.length) continue;
            matchedEntries.push({ rel, lines, matchedIdx });
          }
        };
        if (searchRe) {
          await withRegexMatcher(searchRe, isDir ? 10000 : REGEX_TIMEOUT_MS, scanFiles);
          if (timedOut && !matchedEntries.length) throw new Error(REGEX_TIMEOUT_TEXT);
        } else {
          await scanFiles(null);
        }

        const totalMatchingFiles = matchedEntries.length;
        const blocks = [];
        let totalChars = 0;
        let matchCount = 0;
        let charCapped = false;
        let displayedFiles = 0;
        const sep = files_only ? '\n' : '\n\n';
        const buildNote = (isCharCapped, dispFiles) => {
          const starved = Math.max(0, totalMatchingFiles - effOffset - dispFiles);
          const notes = [];
          if (effOffset > 0) notes.push(`skipped first ${effOffset} matching file(s) via offset`);
          if (matchCount >= MAX_MATCHES) notes.push(`results capped at ${MAX_MATCHES} matches`);
          if (isCharCapped) notes.push(`output capped at ${MAX_SEARCH_OUTPUT_CHARS.toLocaleString('en-US')} chars — pass path, file_pattern, or files_only:true to narrow`);
          if (starved > 0) notes.push(`${starved} more matching file${starved === 1 ? '' : 's'} omitted — pass offset=${effOffset + dispFiles} to continue`);
          if (skippedSecrets > 0) notes.push(`skipped ${skippedSecrets} protected secret file${skippedSecrets === 1 ? '' : 's'}`);
          if (truncated) notes.push(`scan reached ${MAX_WALK_FILES}-file / depth-${MAX_WALK_DEPTH} limit; results may be incomplete`);
          if (timedOut) notes.push('search timed out; results may be incomplete');
          return notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
        };
        const reservedNoteLen = buildNote(true, 0).length;
        const bodyBudget = Math.max(0, MAX_SEARCH_OUTPUT_CHARS - reservedNoteLen);
        for (let idx = effOffset; idx < matchedEntries.length; idx++) {
          if (matchCount >= MAX_MATCHES || charCapped) break;
          const { rel, lines, matchedIdx } = matchedEntries[idx];
          const remainingMatches = MAX_MATCHES - matchCount;
          const fileCap = Math.min(effPerFileCap, remainingMatches);
          const takeMatches = Math.min(matchedIdx.length, fileCap);
          const perFileTruncated = matchedIdx.length > takeMatches && takeMatches === effPerFileCap && effPerFileCap < remainingMatches;
          const shownIdx = matchedIdx.slice(0, takeMatches);
          if (files_only) {
            const shownCnt = perFileTruncated ? matchedIdx.length : takeMatches;
            const entry = `${rel} (${shownCnt} match${shownCnt === 1 ? '' : 'es'})`;
            const addLen = (blocks.length ? 1 : 0) + entry.length;
            if (totalChars + addLen > bodyBudget) {
              if (blocks.length === 0 && bodyBudget > 0) {
                blocks.push(safePrefix(entry, bodyBudget));
                totalChars = blocks[0].length;
                matchCount += takeMatches;
                displayedFiles++;
              }
              charCapped = true;
              break;
            }
            matchCount += takeMatches;
            blocks.push(entry);
            totalChars += addLen;
            displayedFiles++;
            continue;
          }
          const fileLinesOut = [`=== ${rel} ===`];
          if (ctx === 0) {
            for (const i of shownIdx) {
              fileLinesOut.push(`${i + 1}: ${lines[i].trim().slice(0, 200)}`);
            }
          } else {
            const matchSet = new Set(shownIdx);
            const ranges = [];
            for (const i of shownIdx) {
              const s = Math.max(0, i - ctx);
              const e = Math.min(lines.length - 1, i + ctx);
              if (ranges.length && s <= ranges[ranges.length - 1][1] + 1) {
                ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
              } else {
                ranges.push([s, e]);
              }
            }
            for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
              const [s, e] = ranges[rIdx];
              if (rIdx > 0) fileLinesOut.push('--');
              for (let i = s; i <= e; i++) {
                const sepChar = matchSet.has(i) ? ':' : '-';
                fileLinesOut.push(`${i + 1}${sepChar} ${lines[i].trimEnd().slice(0, 200)}`);
              }
            }
          }
          if (perFileTruncated) {
            const extra = matchedIdx.length - takeMatches;
            fileLinesOut.push(`  ... (+${extra} more match${extra === 1 ? '' : 'es'} in ${rel}; narrow path or increase max_matches_per_file)`);
          }
          const block = fileLinesOut.join('\n');
          const addLen = (blocks.length ? 2 : 0) + block.length;
          if (totalChars + addLen > bodyBudget) {
            if (blocks.length === 0 && bodyBudget > 0) {
              const fitted = [];
              let fitLen = 0;
              for (const l of fileLinesOut) {
                const lAdd = (fitted.length ? 1 : 0) + l.length;
                if (fitLen + lAdd > bodyBudget) {
                  if (fitted.length === 0) fitted.push(safePrefix(l, bodyBudget));
                  break;
                }
                fitted.push(l);
                fitLen += lAdd;
              }
              const trimmedBlock = fitted.join('\n');
              if (trimmedBlock) {
                blocks.push(trimmedBlock);
                totalChars = trimmedBlock.length;
                matchCount += takeMatches;
                displayedFiles++;
              }
            }
            charCapped = true;
            break;
          }
          matchCount += takeMatches;
          blocks.push(block);
          totalChars += addLen;
          displayedFiles++;
        }
        const note = buildNote(charCapped, displayedFiles);
        const emptyMsg = effOffset > 0 && totalMatchingFiles > 0
          ? `No matches at offset ${effOffset} (${totalMatchingFiles} matching file${totalMatchingFiles === 1 ? '' : 's'} total).`
          : 'No matches.';
        const bodyText = blocks.length ? blocks.join(sep) : emptyMsg;
        const finalText = (bodyText.length + note.length > MAX_SEARCH_OUTPUT_CHARS)
          ? safePrefix(bodyText, Math.max(0, MAX_SEARCH_OUTPUT_CHARS - note.length)) + note
          : bodyText + note;
        return {
          text: finalText,
          meta: { query, path: deps.pathGuard.relOf(base), matchCount, totalMatchingFiles, offset: effOffset, filesOnly: !!files_only, backend: 'js' }
        };
      }
    },
    {
      name: 'find_files',

      friendlyName: "Find Files by Name",

      summary: "Find files by filename or wildcard path pattern.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const pat = String(m.pattern ?? a.pattern ?? '').slice(0, 60);
      const cnt = m.matchCount != null ? ` (${m.matchCount} match${m.matchCount === 1 ? '' : 'es'})` : '';
      return pat ? `Found Files: ${pat}${cnt}` : `Found Files${cnt}`;

      },
      category: 'File Read',
      description: 'Find files by name or path (unlike search_files, which searches contents). Supports * and ? wildcards, case-insensitive.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', minLength: 1, description: 'Filename glob (e.g. "*.test.js") or case-insensitive path substring.' },
          path: { type: 'string', description: 'Optional relative subdirectory to search within (defaults to ".").' },
          limit: { type: 'number', description: 'Optional max results to return (integer 1–500, default 200).' }
        },
        required: ['pattern']
      },
      async run({ pattern, path: p, limit }, _ctx, deps) {
        if (!String(pattern).trim()) throw new Error('pattern must be a non-empty string');
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
          throw new Error('limit must be an integer between 1 and 500');
        }
        const base = deps.pathGuard.resolveInProject(p || '.');
        let st;
        try {
          st = await fs.promises.stat(base);
        } catch (err) {
          throw deps.fs.wrapFsErr(err, p || '.');
        }
        const isDir = st.isDirectory();
        const { files, truncated } = isDir ? await deps.fs.walkFiles(base) : { files: [base], truncated: false };
        const cap = limit !== undefined ? limit : 200;
        const wildcard = /[*?]/.test(String(pattern));
        const re = wildcard ? globToRegExp(pattern) : null;
        const needle = String(pattern).toLowerCase();
        const hits = [];
        for (const f of files) {
          const rel = deps.pathGuard.relOf(f);
          const name = path.basename(f);
          const matched = re ? re.test(rel) || re.test(name) : rel.toLowerCase().includes(needle);
          if (matched) hits.push(rel);
          if (hits.length >= cap) break;
        }
        const note = truncated ? `\n\n[note: scan reached ${MAX_WALK_FILES}-file / depth-${MAX_WALK_DEPTH} limit; results may be incomplete]` : '';
        return {
          text: (hits.length ? `${hits.length} match(es):\n` + hits.join('\n') : 'No matches.') + note,
          meta: { pattern, path: deps.pathGuard.relOf(base), matchCount: hits.length, matches: hits.slice(0, 200), truncated: !!truncated }
        };
      }
    },
    {
      name: 'project_summary',

      friendlyName: "Project Summary",

      summary: "Get a one-shot overview: project path, file counts, manifests, tree, and git status.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      return 'Checked project summary';

      },
      category: 'File Read',
      description: 'Get a one-shot overview of the project: workspace path, file count, detected manifests/scripts, 2-level directory tree, common file types, and git status. Useful for orienting in a new project with a single call.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run(_args, _ctx, deps) {
        const projectRoot = deps.getProjectRoot();
        const { files, truncated } = await deps.fs.walkFiles(projectRoot);
        const extCounts = {};
        for (const f of files) {
          const ext = path.extname(f).toLowerCase() || '(none)';
          extCounts[ext] = (extCounts[ext] || 0) + 1;
        }
        const exts = Object.entries(extCounts).sort((a, b) => b[1] - a[1]).slice(0, 12)
          .map(([e, n]) => `${e}: ${n}`).join(', ') || '(none)';
        const treeLines = await deps.fs.listDirectoryTreeAsync(projectRoot, 2, 80);
        const manifests = await deps.fs.detectProjectManifestsAsync(projectRoot);
        const git = await deps.runner.runGit(['status', '--short', '--branch']);
        const sections = [
          `Project: ${projectRoot}`,
          `Files (recursive; respects .gitignore & skips build/vendor dirs): ${files.length}${truncated ? ' (capped)' : ''}`,
          `Common file types: ${exts}`
        ];
        if (manifests.length) sections.push(`Detected stack / manifests:\n${manifests.map(m => '- ' + m).join('\n')}`);
        sections.push(`Git:\n${git.output.split('\n').slice(0, 20).join('\n') || '(not a git repo / clean)'}`);
        sections.push(`Tree (depth 2, max 80 entries):\n${treeLines.join('\n') || '(empty)'}`);
        return {
          text: sections.join('\n\n'),
          meta: { fileCount: files.length, truncated }
        };
      }
    },
];

module.exports = {
  tools,
  execSearchProcess,
  findGitRepoRootAsync,
  discoverSubmoduleRootsAsync,
  tryFastSearchAsync
};
