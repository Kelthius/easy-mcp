'use strict';

const fs = require('fs');
const path = require('path');
const { sha256Buf } = require('../../security');
const {
  countLineDiff,
  applySingleEdit,
  formatLineContext,
  applyLineRangeEdit,
  applyFileEditBatch,
  formatEditShiftBullets
} = require('../shared/edit-engine');
const { bufferToUtf8Text, readEditableTextAsync, assertEncodableEdits } = require('../shared/fs-helpers');
const { formatBytesShort } = require('../shared/output');

const tools = [
    {
      name: 'edit_file',

      friendlyName: "Edit File",

      summary: "Apply search/replace or line-range edits (with optional batch edits).",

      annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      return `Edited ${p}${stats ? ' ' + stats : ''}`;

      },
      category: 'File Write',
      description: 'Edit an existing file. Prefer search/replace mode (old_text + new_text with 2–3 lines of surrounding context). Use line-range mode (start_line[/end_line] or insert_after_line + expected_start/expected_end) only for large contiguous blocks, and NEVER combine old_text with line numbers or mix top-level edit params with edits: [...]. If old_text fails, call read_file to inspect the current lines before retrying.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, description: 'Relative path to the existing file to edit.' },
          old_text: { type: 'string', description: 'Search/replace mode: exact text to find (cannot combine with line-range params).' },
          new_text: { type: 'string', description: 'Replacement or inserted text (pass "" in line-range mode to delete lines).' },
          replace_all: { type: 'boolean', description: 'Search/replace mode: replace every occurrence of old_text instead of requiring a unique match.' },
          start_line: { type: 'number', description: 'Line-range mode: 1-based first line to replace/delete (cannot combine with old_text or insert_after_line).' },
          end_line: { type: 'number', description: 'Line-range mode: 1-based last line to replace/delete (inclusive; defaults to start_line).' },
          insert_after_line: { type: 'number', description: 'Insert mode: 0-based line number after which to insert new_text (0 inserts at top of file).' },
          expected_start: { type: 'string', description: 'Optional anchor text expected on start_line (or insert_after_line) to prevent stale-line edits.' },
          expected_end: { type: 'string', description: 'Optional anchor text expected on end_line to prevent stale-line edits.' },
          line_coords: {
            type: 'string',
            enum: ['original', 'sequential'],
            description: 'Coordinate basis for line-range / insert_after_line edits in a batch: "original" (default) evaluates all line numbers against the pre-call file and auto-shifts when earlier edits insert or delete lines; "sequential" applies edits in array order against the live mutated buffer without auto-shifting.'
          },
          edits: {
            type: 'array',
            description: 'Atomic batch of up to 50 edit objects applied to the same file.',
            items: {
              type: 'object',
              properties: {
                old_text: { type: 'string', description: 'Exact text to find in search/replace mode.' },
                new_text: { type: 'string', description: 'Replacement or inserted text.' },
                replace_all: { type: 'boolean', description: 'Replace all occurrences of old_text.' },
                start_line: { type: 'number', description: '1-based start line for line-range replacement/deletion.' },
                end_line: { type: 'number', description: '1-based end line (inclusive) for line-range replacement/deletion.' },
                insert_after_line: { type: 'number', description: '0-based line after which to insert new_text.' },
                expected_start: { type: 'string', description: 'Optional anchor text expected on start_line.' },
                expected_end: { type: 'string', description: 'Optional anchor text expected on end_line.' }
              },
              required: ['new_text']
            }
          }
        },
        required: ['path']
      },
      write: true,
      async run({ path: p, old_text, new_text, replace_all, start_line, end_line, insert_after_line, expected_start, expected_end, line_coords, edits }, ctx, deps) {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const lineCoordsMode = line_coords === 'sequential' ? 'sequential' : 'original';
        let list;
        if (edits !== undefined) {
          const hasTopLevelEdit = old_text !== undefined || new_text !== undefined ||
            start_line !== undefined || end_line !== undefined ||
            insert_after_line !== undefined || expected_start !== undefined || expected_end !== undefined;
          if (hasTopLevelEdit) {
            throw new Error('Cannot combine edits: [...] with top-level edit parameters (old_text, new_text, start_line, end_line, insert_after_line).');
          }
          if (!Array.isArray(edits) || edits.length === 0) throw new Error('edits must be a non-empty array of edit objects');
          if (edits.length > 50) throw new Error('Too many edits in one call (limit 50)');
          list = edits;
        } else {
          list = [{ old_text, new_text, replace_all, start_line, end_line, insert_after_line, expected_start, expected_end }];
        }
        const abs = deps.pathGuard.resolveInProject(p);
        deps.pathGuard.assertNotSensitive(abs);
        deps.pathGuard.assertNotGuardConfig(abs);
        deps.pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
        const rel = deps.pathGuard.relOf(abs);
        const projectRoot = deps.getProjectRoot();

        for (let i = 0; i < list.length; i++) {
          const it = list[i] || {};
          const prefix = list.length > 1 ? `Edit #${i + 1}: ` : '';
          const hasOld = it.old_text !== undefined;
          const hasLineRange = it.start_line !== undefined || it.end_line !== undefined;
          const hasInsert = it.insert_after_line !== undefined;
          if (hasOld && (hasLineRange || hasInsert)) {
            throw new Error(`${prefix}Cannot combine old_text with start_line, end_line, or insert_after_line.`);
          }
          if (hasInsert && hasLineRange) {
            throw new Error(`${prefix}Cannot combine insert_after_line with start_line or end_line.`);
          }
        }

        const cacheKey = deps.fs.makeEditCacheKey(ctx?.sessionId, 'edit_file', { path: rel, list, replace_all: !!replace_all, line_coords: lineCoordsMode });

        return await deps.fs.withFileLock(abs, async () => {
          let origText;
          let prevBuf;
          let encoding;
          try {
            ({ text: origText, raw: prevBuf, encoding } = await readEditableTextAsync(abs));
          } catch (err) {
            if (err && err.code === 'ENOENT') {
              throw new Error(`File "${rel}" does not exist yet. Use write_file to create it.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
            }
            throw deps.fs.wrapFsErr(err, rel);
          }

          assertEncodableEdits(encoding, list, rel);

          let text = origText;
          let applied = [];
          let netDelta = 0;

          try {
            const batchRes = applyFileEditBatch(origText, list, rel, {
              defaultReplaceAll: !!replace_all,
              prefixOf: (idx) => (list.length > 1 ? `Edit #${idx + 1}: ` : ''),
              labelOf: (idx) => `Edit #${idx + 1}`,
              lineCoordsMode
            });
            text = batchRes.text;
            applied = batchRes.applied;
            netDelta = batchRes.netDelta;
          } catch (editErr) {
            const msg = String(editErr?.message || '');
            if (msg.includes('old_text not found') || msg.includes('expected_start mismatch') || msg.includes('expected_end mismatch')) {
              const idemp = await deps.fs.tryGetIdempotentEditResult(cacheKey);
              if (idemp) return idemp;
            }
            throw editErr;
          }

          if (!/\n/.test(origText) && /\n/.test(text)) {
            const attrEol = await deps.fs.getRepoGitattributesEolAsync(projectRoot);
            if (attrEol) text = deps.fs.normalizeEol(text, attrEol);
          }

          const newBuf = Buffer.from(text, encoding);
          const postHash = sha256Buf(newBuf);
          await fs.promises.writeFile(abs, newBuf);
          if (ctx?.recordSnapshot) {
            if (prevBuf.length <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) {
              ctx.recordSnapshot([{ kind: 'file', abs, rel, existed: true, prevBuf, postHash }]);
            } else {
              ctx.recordSnapshot([], `File exceeded ${formatBytesShort(deps.fs.MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`);
            }
          }
          const addedLines = applied.reduce((s, e) => s + (e.addedLines || 0), 0);
          const removedLines = applied.reduce((s, e) => s + (e.removedLines || 0), 0);
          let msg;
          if (applied.length > 1) {
            const netNote = netDelta !== 0 ? `, net ${netDelta > 0 ? `+${netDelta}` : netDelta} line${Math.abs(netDelta) === 1 ? '' : 's'}` : '';
            const bullets = formatEditShiftBullets(applied);
            msg = `Edited ${rel} (${applied.length} edits applied${netNote})\n${bullets.join('\n')}`;
          } else {
            const e = applied[0];
            if (e.mode === 'insert-after') {
              msg = `Edited ${rel} (inserted ${e.newLines} line${e.newLines === 1 ? '' : 's'} after line ${e.afterLine})`;
            } else if (e.occurrences > 1) {
              msg = `Edited ${rel} (${e.occurrences} occurrences replaced)`;
            } else if (e.newLines === 0) {
              msg = `Edited ${rel} (deleted lines ${e.startLine}–${e.endLine})`;
            } else {
              msg = `Edited ${rel} (lines ${e.startLine}–${e.endLine} replaced with ${e.newLines} line${e.newLines === 1 ? '' : 's'})`;
            }
            if (e.occurrences <= 1) {
              const updatedLines = text.replace(/\r\n/g, '\n').split('\n');
              if (updatedLines.length > 0) {
                const ctxStart = e.mode === 'insert-after'
                  ? Math.max(1, e.afterLine + 1)
                  : Math.max(1, e.startLine || 1);
                const spanCount = Math.max(1, Math.min(e.newLines || 1, 10));
                const ctxEnd = Math.min(updatedLines.length, ctxStart + spanCount - 1);
                const snippet = formatLineContext(updatedLines, Math.min(ctxStart, updatedLines.length), ctxEnd);
                if (snippet) {
                  const clipped = snippet.length > 1500 ? snippet.slice(0, 1500) + '\n[...]' : snippet;
                  msg += `\n\n${clipped}`;
                }
              }
            }
          }
          const resObj = { text: msg, meta: { path: rel, edits: applied, addedLines, removedLines } };
          deps.fs.recordIdempotentEditResult(cacheKey, resObj, new Map([[abs, postHash]]));
          return resObj;
        });
      }
    },
    {
      name: 'edit_files',

      friendlyName: "Edit Multiple Files",

      summary: "Apply search/replace or line-range edits atomically across multiple files.",

      annotations: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const list = (Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.edits) ? [...new Set(a.edits.map(x => x?.path).filter(Boolean))] : [])).map(fileNameOf);
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const stats = [adds > 0 ? `+${adds}` : '', dels > 0 ? `-${dels}` : ''].filter(Boolean).join(' ');
      if (list.length === 1) return `Edited ${list[0]}${stats ? ' ' + stats : ''}`;
      const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ` +${list.length - 3} more` : '');
      return `Edited ${list.length} files${preview ? ': ' + preview : ''}${stats ? ' (' + stats + ')' : ''}`;

      },
      category: 'File Write',
      description: 'Apply edits atomically across multiple files (up to 25 files, 100 edits) with one combined Undo snapshot. Prefer old_text + new_text with 2–3 lines of surrounding context and NEVER combine old_text with line numbers. Keep batches focused (3–8 edits) since any single mismatch aborts the whole call; on failure, call read_file on the failing path before retrying.',
      inputSchema: {
        type: 'object',
        properties: {
          line_coords: {
            type: 'string',
            enum: ['original', 'sequential'],
            description: 'Coordinate basis for line-range / insert_after_line edits per file: "original" (default) evaluates all line numbers against each pre-call file and auto-shifts when earlier edits insert or delete lines; "sequential" applies edits in array order against the live mutated buffer without auto-shifting.'
          },
          edits: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            description: 'Atomic batch of edits across one or more files (up to 25 unique files, 100 total edits).',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', minLength: 1, description: 'Relative file path inside the project.' },
                old_text: { type: 'string', description: 'Search/replace mode: exact text to find (cannot combine with line-range params).' },
                new_text: { type: 'string', description: 'Replacement or inserted text (pass "" in line-range mode to delete lines).' },
                replace_all: { type: 'boolean', description: 'Replace all occurrences of old_text instead of requiring a unique match.' },
                start_line: { type: 'number', description: '1-based start line for line-range replacement/deletion.' },
                end_line: { type: 'number', description: '1-based end line (inclusive) for line-range replacement/deletion.' },
                insert_after_line: { type: 'number', description: '0-based line after which to insert new_text (0 inserts at top of file).' },
                expected_start: { type: 'string', description: 'Optional anchor text expected on start_line (or insert_after_line).' },
                expected_end: { type: 'string', description: 'Optional anchor text expected on end_line.' }
              },
              required: ['path', 'new_text']
            }
          }
        },
        required: ['edits']
      },
      write: true,
      async run({ edits, line_coords }, ctx, deps) {
        if (!Array.isArray(edits) || edits.length === 0) {
          throw new Error('edits must be a non-empty array of edit objects');
        }
        if (edits.length > 100) {
          throw new Error('Too many edits in edit_files (limit 100)');
        }
        const lineCoordsMode = line_coords === 'sequential' ? 'sequential' : 'original';
        const projectRoot = deps.getProjectRoot();
        const fileGroups = new Map();
        const normalizedForCache = [];
        for (let i = 0; i < edits.length; i++) {
          const it = edits[i] || {};
          const prefix = `Edit #${i + 1}: `;
          if (typeof it.path !== 'string' || !it.path.trim()) {
            throw new Error(`${prefix}path must be a non-empty string`);
          }
          const hasOld = it.old_text !== undefined;
          const hasLineRange = it.start_line !== undefined || it.end_line !== undefined;
          const hasInsert = it.insert_after_line !== undefined;
          if (hasOld && (hasLineRange || hasInsert)) {
            throw new Error(`${prefix}Cannot combine old_text with start_line, end_line, or insert_after_line.`);
          }
          if (hasInsert && hasLineRange) {
            throw new Error(`${prefix}Cannot combine insert_after_line with start_line or end_line.`);
          }
          const abs = deps.pathGuard.resolveInProject(it.path);
          deps.pathGuard.assertNotSensitive(abs);
          deps.pathGuard.assertNotGuardConfig(abs);
          deps.pathGuard.assertNotGitInternal(abs, { forceBlock: !ctx.allowShellScope });
          const rel = deps.pathGuard.relOf(abs);
          const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
          let grp = fileGroups.get(key);
          if (!grp) {
            if (fileGroups.size >= 25) {
              throw new Error('Too many unique files in edit_files (limit 25)');
            }
            grp = { abs, rel, items: [] };
            fileGroups.set(key, grp);
          }
          grp.items.push({ globalIdx: i, item: it });
          normalizedForCache.push({ ...it, path: rel });
        }

        const cacheKey = deps.fs.makeEditCacheKey(ctx?.sessionId, 'edit_files', { edits: normalizedForCache, line_coords: lineCoordsMode });
        const lockPaths = [...fileGroups.values()].map(g => g.abs);

        return await deps.fs.withFileLock(lockPaths, async () => {
          const prepared = [];
          try {
            for (const grp of fileGroups.values()) {
              const { abs, rel, items } = grp;
              let origText;
              let prevBuf;
              let encoding;
              try {
                ({ text: origText, raw: prevBuf, encoding } = await readEditableTextAsync(abs));
              } catch (err) {
                if (err && err.code === 'ENOENT') {
                  throw new Error(`File "${rel}" does not exist yet. Use write_file to create it.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
                }
                throw deps.fs.wrapFsErr(err, rel);
              }

              assertEncodableEdits(encoding, items.map(e => e.item), rel);
              const batchRes = applyFileEditBatch(origText, items.map(e => e.item), rel, {
                defaultReplaceAll: false,
                prefixOf: (idx) => `Edit #${items[idx].globalIdx + 1} (${rel}): `,
                labelOf: (idx) => `Edit #${items[idx].globalIdx + 1}`,
                lineCoordsMode
              });
              let text = batchRes.text;
              const applied = batchRes.applied;

              if (!/\n/.test(origText) && /\n/.test(text)) {
                const attrEol = await deps.fs.getRepoGitattributesEolAsync(projectRoot);
                if (attrEol) text = deps.fs.normalizeEol(text, attrEol);
              }
              const newBuf = Buffer.from(text, encoding);
              prepared.push({
                abs,
                rel,
                prevBuf,
                newBuf,
                postHash: sha256Buf(newBuf),
                edits: applied,
                addedLines: applied.reduce((s, e) => s + (e.addedLines || 0), 0),
                removedLines: applied.reduce((s, e) => s + (e.removedLines || 0), 0)
              });
            }
          } catch (editErr) {
            const msg = String(editErr?.message || '');
            if (msg.includes('old_text not found') || msg.includes('expected_start mismatch') || msg.includes('expected_end mismatch')) {
              const idemp = await deps.fs.tryGetIdempotentEditResult(cacheKey);
              if (idemp) return idemp;
            }
            throw editErr;
          }

          const written = [];
          const snapEntries = [];
          let snapReason = '';
          const postHashes = new Map();
          try {
            for (const f of prepared) {
              await fs.promises.writeFile(f.abs, f.newBuf);
              written.push(f);
              postHashes.set(f.abs, f.postHash);
              if (!snapReason) {
                if (f.prevBuf.length <= deps.fs.MAX_SINGLE_SNAPSHOT_BYTES) {
                  snapEntries.push({ kind: 'file', abs: f.abs, rel: f.rel, existed: true, prevBuf: f.prevBuf, postHash: f.postHash });
                } else {
                  snapReason = `File ${f.rel} exceeded ${formatBytesShort(deps.fs.MAX_SINGLE_SNAPSHOT_BYTES)} snapshot limit`;
                }
              }
            }
          } catch (err) {
            for (let i = written.length - 1; i >= 0; i--) {
              const w = written[i];
              try { await fs.promises.writeFile(w.abs, w.prevBuf); } catch {}
            }
            const failedItem = prepared[written.length];
            throw deps.fs.wrapFsErr(err, failedItem ? failedItem.rel : '');
          }

          if (ctx?.recordSnapshot) {
            ctx.recordSnapshot(snapReason ? [] : snapEntries, snapReason);
          }

          const addedLines = prepared.reduce((s, f) => s + f.addedLines, 0);
          const removedLines = prepared.reduce((s, f) => s + f.removedLines, 0);
          const linesOut = prepared.map(f => {
            const delta = [f.addedLines ? `+${f.addedLines}` : '', f.removedLines ? `-${f.removedLines}` : ''].filter(Boolean).join(' ');
            const headerLine = `Edited ${f.rel} (${f.edits.length} edit${f.edits.length === 1 ? '' : 's'}${delta ? ', ' + delta : ''})`;
            const hasShift = f.edits.length > 1 && f.edits.some(e =>
              e.lineShift !== 0 ||
              (e.mode === 'insert-after'
                ? e.finalStartLine !== ((e.origAfterLine ?? e.afterLine) + 1)
                : e.finalStartLine !== e.origStartLine)
            );
            if (!hasShift) return headerLine;
            return `${headerLine}\n${formatEditShiftBullets(f.edits, '  ').join('\n')}`;
          });
          const resObj = {
            text: linesOut.join('\n'),
            meta: {
              files: prepared.map(f => ({
                path: f.rel,
                edits: f.edits,
                addedLines: f.addedLines,
                removedLines: f.removedLines
              })),
              addedLines,
              removedLines
            }
          };
          deps.fs.recordIdempotentEditResult(cacheKey, resObj, postHashes);
          return resObj;
        });
      }
    },
];

module.exports = { tools };
