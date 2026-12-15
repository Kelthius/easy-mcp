'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ui = require('../dashboard/app.js');
const { createPathGuard } = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { createToolRegistry } = require('../server/tools');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(baseUrl) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/`);
      if (r.ok) return r.text();
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for Easy MCP server');
}

test('dashboard UI helpers cover all 38 tools, hide empty/dot args, show filenames in call list, and handle large diffs cleanly', () => {
  const dummyGuard = createPathGuard({
    getProjectRoot: () => process.cwd(),
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => true
  });
  const dummySnaps = createSnapshotStore({ pathGuard: dummyGuard, getProjectRoot: () => process.cwd() });
  const registry = createToolRegistry({
    pathGuard: dummyGuard,
    snapshots: dummySnaps,
    getProjectRoot: () => process.cwd(),
    setProjectAsync: async () => process.cwd(),
    isReadOnly: () => false,
    isDisableShell: () => true,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    loadPresets: () => ({}),
    nextCallId: () => 1,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });

  // All 39 consolidated tools (including batch + read_batch + dotnet + rust + node + python + CLI sandbox tools) must have an explicit icon + category mapping
  assert.equal(registry.TOOLS.length, 39);
  for (const t of registry.TOOLS) {
    assert.ok(ui.TOOL_ICONS[t.name], `Missing TOOL_ICONS entry for ${t.name}`);
    assert.ok(ui.TOOL_ICON_CAT[t.name], `Missing TOOL_ICON_CAT entry for ${t.name}`);
    assert.match(ui.toolIconSvg(t.name), /<svg /);
  }

  // read_batch UI summary & structured args accordion
  const sReadBatch = ui.formatCallTableSummaryHtml({
    tool: 'read_batch',
    ok: true,
    meta: { totalCount: 2, tools: ['read_file', 'search_files'] }
  });
  assert.match(sReadBatch, /sum-verb ico-workflow">Read Batch<\/span>.*2 calls: read_file, search_files/);
  const rbArgsHtml = ui.renderStructuredArgs('read_batch', { calls: [{ tool: 'read_file', arguments: { path: 'a.js' } }] }, {
    mode: 'parallel_reads',
    totalCount: 1,
    okCount: 1,
    steps: [{ index: 1, tool: 'read_file', ok: true, ms: 4, summary: 'Read a.js', args: { path: 'a.js' }, meta: { path: 'a.js' } }]
  });
  assert.match(rbArgsHtml, /batch-step-card/);
  assert.match(rbArgsHtml, /read_file/);

  // Rust, Node.js, and Python UI summaries, structured args, and result rendering
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'cargo_check', ok: true, meta: { package: 'core', release: true } }), /sum-verb ico-rust">cargo check<\/span>.*core · release/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'node_script', ok: true, meta: { packageManager: 'pnpm', script: 'build' } }), /sum-verb ico-node">pnpm run<\/span>.*build/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'python_test', ok: true, meta: { kExpr: 'test_api' } }), /sum-verb ico-python">pytest<\/span>.*-k test_api/);
  assert.match(ui.renderStructuredArgs('cargo_lint', { action: 'clippy', deny_warnings: true }, { package: 'cli' }), /denied \(-D warnings\)/);
  assert.match(ui.renderStructuredArgs('node_typecheck', { project: 'tsconfig.json' }, { packageManager: 'npm' }), /tsconfig\.json/);
  assert.match(ui.renderStructuredArgs('python_typecheck', { tool: 'mypy' }, { paths: ['src'] }), /mypy/);
  assert.match(ui.renderToolResult({ tool: 'cargo_test', ok: true, meta: { exitCode: 0 }, result: 'Exit code: 0\n\ntest result: ok' }), /Exit 0/);

  // CLI Sandbox UI summaries, structured args, and result rendering
  const sAvailPaths = ui.formatCallTableSummaryHtml({
    tool: 'available_paths',
    ok: true,
    meta: { count: 2 }
  });
  assert.match(sAvailPaths, /sum-verb ico-cli">Listed CLI paths<\/span>.*\(2\)/);
  const sExecRepl = ui.formatCallTableSummaryHtml({
    tool: 'execute',
    ok: true,
    args: JSON.stringify({ identifier: 'myrepl', command: 'get x' }),
    meta: { identifier: 'myrepl', mode: 'repl' }
  });
  assert.match(sExecRepl, /sum-verb ico-cli">CLI myrepl<\/span>.*\[REPL\]: get x/);
  const execArgsHtml = ui.renderStructuredArgs('execute', { identifier: 'myrepl', command: 'get x' }, { identifier: 'myrepl', mode: 'repl', pid: 4321, promoted: true });
  assert.match(execArgsHtml, /myrepl/);
  assert.match(execArgsHtml, /repl \(auto-promoted\)/);
  assert.match(execArgsHtml, /4321/);
  const execResultHtml = ui.renderToolResult({ tool: 'execute', ok: true, meta: { mode: 'oneshot', exitCode: 0 }, result: 'Exit code: 0\n\nhello cli' });
  assert.match(execResultHtml, /Exit 0/);
  assert.match(execResultHtml, /hello cli/);
  const availResultHtml = ui.renderToolResult({ tool: 'available_paths', ok: true, meta: { count: 1 }, result: 'Active profile: CLI Sandbox' });
  assert.match(availResultHtml, /Available CLI Paths/);

  // C# / .NET UI summaries, structured args, and result rendering
  const sDotnetBuild = ui.formatCallTableSummaryHtml({
    tool: 'dotnet_build',
    ok: true,
    meta: { target: 'src/App.csproj', configuration: 'Release' }
  });
  assert.match(sDotnetBuild, /sum-verb ico-csharp">dotnet build<\/span>.*App\.csproj · Release/);
  const dotnetBuildArgs = ui.renderStructuredArgs('dotnet_build', { target: 'src/App.csproj', configuration: 'Release', no_restore: true }, { target: 'src/App.csproj', configuration: 'Release' });
  assert.match(dotnetBuildArgs, /src\/App\.csproj/);
  assert.match(dotnetBuildArgs, /Release/);
  const dotnetResultHtml = ui.renderToolResult({ tool: 'dotnet_test', ok: true, meta: { exitCode: 0 }, result: 'Exit code: 0\n\nPassed! - Failed: 0, Passed: 4' });
  assert.match(dotnetResultHtml, /Exit 0/);
  assert.match(dotnetResultHtml, /Passed: 4/);

  // Dashboard HTML housekeeping & Profiles left-drawer smoke check
  const html = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'index.html'), 'utf8');
  assert.equal((html.match(/id="cfProtoAuto"/g) || []).length, 1, 'cfProtoAuto ID must be unique in dashboard/index.html');
  assert.equal((html.match(/id="cfProtoHttp2"/g) || []).length, 1, 'cfProtoHttp2 ID must be unique in dashboard/index.html');
  assert.match(html, /class="fab-stack-left"/);
  assert.match(html, /id="profilesFab"/);
  assert.doesNotMatch(html, /id="profilesFab"[^>]*title=/, '#profilesFab must not set a native title tooltip that blocks #profileHoverCard');
  assert.match(html, /id="profilesFab"[^>]*aria-label=/);
  assert.match(html, /id="profilesBadge"/);
  assert.match(html, /id="profilesDrawerOverlay"/);
  assert.match(html, /id="profilesDrawer"/);
  assert.match(html, /id="profileDetailDrawer"/);
  assert.match(html, /class="profile-detail-sticky-head"/, 'Right panel title and Save/Close buttons must live in a sticky transparent header card');
  assert.match(html, /id="profSaveBtn"[^>]*>Save<\/button>\s*<button[^>]*onclick="closeProfileDetailDrawer\(\)"[^>]*>Close<\/button>/, 'Save button must sit adjacent left of Close in the top header');
  assert.match(html, /value="rust">Rust \/ Cargo<\/option>/);
  assert.match(html, /value="node">Node\.js \/ TS<\/option>/);
  assert.match(html, /value="python">Python<\/option>/);
  assert.match(html, /onclick="openNewProfilePanel\(\)"/);
  assert.match(html, /id="newProfileNameInput"[^>]*maxlength="30"/);
  assert.doesNotMatch(html, /id="stTools">20</, '#stTools must not hardcode stale 20');
  assert.match(html, /id="stTools">—</, '#stTools should use dynamic placeholder before first tick');

  // v2.6.0 UI regression guards: profile pills, right-side detail panel, tool drawer/hover card pills & locked switches
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'app.js'), 'utf8');
  const styleCss = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'style.css'), 'utf8');
  assert.doesNotMatch(appJs, /Hidden from AI/i, 'Hidden from AI label must be replaced with Hidden');
  assert.doesNotMatch(appJs, /Blocked by Profile/i, 'Blocked by Profile label must be replaced with Profile Blocked');
  assert.match(appJs, />Profile Blocked<\/span>/);
  assert.match(appJs, />Hidden<\/span>/);
  const renderToolListSrc = appJs.slice(appJs.indexOf('function renderToolList('), appJs.indexOf('function showToolHoverCard('));
  assert.doesNotMatch(renderToolListSrc, /<span class="pill info">' \+ esc\(t\.name\)/, 'Tool panel rows must not display canonical tool name pills');
  const hoverCardSrc = appJs.slice(appJs.indexOf('function showToolHoverCard('), appJs.indexOf('function hideToolHoverCard('));
  assert.match(hoverCardSrc, /<span class="pill info">' \+ esc\(t\.name\)/, 'Hover description card must retain canonical tool name pill');
  assert.match(hoverCardSrc, /<div class="thc-pills">/, 'Canonical tool pill must sit in stacked row below friendly title in hover card');
  assert.match(styleCss, /\.thc-head\s*\{[^}]*flex-direction:\s*column/, '.thc-head must stack canonical tool pill below friendly name');
  assert.match(styleCss, /\.call-head-title\s*\{[^}]*flex-direction:\s*column/, '.call-head-title must stack canonical tool pill below friendly name');
  assert.match(styleCss, /\.profile-detail-sticky-head\s*\{[^}]*position:\s*sticky/, 'Profile detail header card must stay sticky during scroll');
  assert.match(html, /class="profile-detail-sticky-shell"/, 'Profile detail sticky header must sit inside a full-width blur canopy shell');
  assert.match(styleCss, /\.profile-detail-sticky-shell\s*\{[^}]*backdrop-filter:\s*blur\(/, 'Profile detail sticky shell must blur elements scrolling behind/above the floating card');
  assert.match(styleCss, /tr\.row-finish-ok\s*\{[^}]*finishSweepOk/, 'Command completion shimmer must define one-shot green sweep');
  assert.match(styleCss, /tr\.row-finish-err\s*\{[^}]*finishSweepErr/, 'Command completion shimmer must define one-shot red sweep');
  assert.match(styleCss, /\.profile-card\.is-cli-sandbox\s*\{/, 'CLI Sandbox card in Profile panel must have a subtle highlight style');
  assert.match(appJs, /is-cli-sandbox/, 'renderProfilesDrawer must tag CLI Sandbox profile cards with is-cli-sandbox');

  // Command completion one-shot shimmer helper: green on exit 0, red on non-zero, empty for non-command/detached calls
  assert.equal(ui.getCommandFinishShimmer({ tool: 'execute_command', ok: true, meta: { exitCode: 0 } }), 'row-finish-ok');
  assert.equal(ui.getCommandFinishShimmer({ tool: 'execute_command', ok: false, meta: { exitCode: 1 } }), 'row-finish-err');
  assert.equal(ui.getCommandFinishShimmer({ tool: 'cargo_test', ok: true, meta: { exitCode: 0 } }), 'row-finish-ok');
  assert.equal(ui.getCommandFinishShimmer({ tool: 'python_test', ok: false, meta: { exitCode: 2 } }), 'row-finish-err');
  assert.equal(ui.getCommandFinishShimmer({ tool: 'execute', ok: true, meta: { exitCode: 0 } }), 'row-finish-ok');
  assert.equal(ui.getCommandFinishShimmer({ tool: 'execute', ok: true, meta: { action: 'session_status' } }), '');
  assert.equal(ui.getCommandFinishShimmer({ tool: 'execute_command', ok: true, meta: { detached: true } }), '');
  assert.equal(ui.getCommandFinishShimmer({ tool: 'read_file', ok: true, meta: { path: 'a.js' } }), '');

  // Profile-enforced Force General Shell OFF locks Disable Shell Execution ON, shows FORCE OFF pill, and attributes profile in hover tooltip
  const forcedShellState = ui.getDisableShellControlState({
    disableShell: false,
    profilesSummary: { activeProfileName: 'C# / .NET', activeProfileShellDisabled: true }
  });
  assert.equal(forcedShellState.forcedOff, true);
  assert.equal(forcedShellState.checked, true);
  assert.equal(forcedShellState.disabled, true);
  assert.equal(forcedShellState.badgeText, 'FORCE OFF');
  assert.match(forcedShellState.tip, /C# \/ \.NET/);

  const normalShellState = ui.getDisableShellControlState({
    disableShell: false,
    profilesSummary: { activeProfileName: 'Default', activeProfileShellDisabled: false }
  });
  assert.equal(normalShellState.forcedOff, false);
  assert.equal(normalShellState.checked, false);
  assert.equal(normalShellState.disabled, false);
  assert.equal(normalShellState.badgeText, '');

  // Structured profile command tools must be included in RESULT_PREVIEW_TOOLS in server/index.js
  const serverIndexSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  for (const tName of ['cargo_check', 'cargo_build', 'cargo_test', 'cargo_lint', 'node_script', 'node_test', 'node_typecheck', 'python_test', 'python_lint', 'python_typecheck']) {
    assert.match(serverIndexSrc, new RegExp(`'${tName}'`), `RESULT_PREVIEW_TOOLS must include ${tName}`);
  }
  assert.doesNotMatch(hoverCardSrc, />Write<\/span>/, 'Hover description card must not display redundant Write pill');
  assert.doesNotMatch(hoverCardSrc, />Shell<\/span>/, 'Hover description card must not display redundant Shell pill');
  assert.doesNotMatch(hoverCardSrc, /esc\(t\.category/, 'Hover description card must not display redundant category pill');
  const badgeFnSrc = appJs.slice(appJs.indexOf('function renderProfilesBadge('), appJs.indexOf('function buildProfileFabSummaryHtml('));
  assert.doesNotMatch(badgeFnSrc, /fab\.title\s*=/, 'renderProfilesBadge must not set native fab.title tooltip');
  assert.match(badgeFnSrc, /fab\.removeAttribute\('title'\)/);
  assert.equal(ui.isToolLockedOff({ name: 'dotnet_build', profileBlocked: true, policyHidden: false, hidden: true, disabled: false }), true);
  assert.equal(ui.isToolLockedOff({ name: 'set_project', profileBlocked: false, policyHidden: true, hidden: true, disabled: false }), true);
  assert.equal(ui.isToolLockedOff({ name: 'read_file', profileBlocked: false, policyHidden: false, hidden: true, disabled: true }), false);
  assert.equal(ui.isToolLockedOff({ name: 'read_file', profileBlocked: false, policyHidden: false, hidden: false, disabled: false }), false);
  const renderProfilesSrc = appJs.slice(appJs.indexOf('function renderProfilesDrawer('), appJs.indexOf('function loadProfileIntoEditor('));
  assert.doesNotMatch(renderProfilesSrc, /profileKindLabel\(/, 'Profile cards and active banner must not render kind pills');
  assert.doesNotMatch(renderProfilesSrc, /Inherits Dashboard|Writes Allowed|Shell OFF/, 'Profile cards and active banner must not render policy pills');
  assert.ok(renderProfilesSrc.indexOf('>Built-in<') < renderProfilesSrc.indexOf('>Modified<'), 'MODIFIED pill must appear next to BUILT-IN pill');
  assert.ok(renderProfilesSrc.indexOf('>Modified<') < renderProfilesSrc.indexOf('>Active<'), 'MODIFIED pill must appear before ACTIVE pill');
  assert.match(renderProfilesSrc, />Custom<\/span>/, 'Custom user-defined profiles must display a CUSTOM pill');
  const renderEditorSrc = appJs.slice(appJs.indexOf('function renderProfileEditor('), appJs.indexOf('function closeProfileEditor('));
  assert.match(renderEditorSrc, /'Configure Profile: ' \+ p\.name/, 'Right panel title must say Configure Profile: <Name>');
  assert.doesNotMatch(renderEditorSrc, /key-form profile-editor-grid/, 'Redundant outer key-form card must be removed in profile editor');
  assert.match(renderEditorSrc, />Profile Details<\/span>/);
  assert.match(renderEditorSrc, />General Settings<\/span>/);
  assert.match(renderEditorSrc, />Tool Access<\/span>/);
  assert.doesNotMatch(renderEditorSrc, /Tool Access Matrix|Close Editor|Save Profile/);

  // Batch subline spacing, no native tooltips on call labels or job rows, clickable job rows, and accurate Claude/Gemini logos
  assert.match(styleCss, /\.call-batch-sublines\s*\{[^}]*gap:\s*6px/);
  assert.match(styleCss, /\.job-row\[data-job-row-id\]\s*\{[^}]*cursor:\s*pointer/);
  const renderCallsStart = appJs.indexOf('function renderCallsTable(');
  const renderCallsEnd = appJs.indexOf('function fmtBytesShort(', renderCallsStart);
  const renderCallsSrc = appJs.slice(renderCallsStart, renderCallsEnd);
  assert.ok(renderCallsSrc.length > 100, 'renderCallsTable slice must be non-empty');
  assert.doesNotMatch(renderCallsSrc, /class="call-detail-trigger"[^>]*title=/, 'Tool call buttons must not render native hover tooltips');
  const jobsClickSrc = appJs.slice(appJs.indexOf("document.getElementById('jobsBody').addEventListener('click'"), appJs.indexOf("const replBodyEl = document.getElementById('replBody')"));
  assert.match(jobsClickSrc, /tr\.job-row\[data-job-row-id\]/, 'Clicking anywhere on a background job row must open its logs');
  const jobsRenderSrc = appJs.slice(appJs.indexOf('const jobItems = jobsList.map'), appJs.indexOf('reconcileTableRows(', appJs.indexOf('const jobItems = jobsList.map')));
  assert.doesNotMatch(jobsRenderSrc, /\btitle="/, 'Background job rows must not render native hover tooltips');
  assert.match(html, /id="geminiStarClip"/, 'Gemini connector card must use the 4-color clipped Gemini star logo');
  assert.match(html, /id="geminiYellow"/, 'Gemini connector card must include multi-color userSpaceOnUse gradients');
  assert.match(html, /m4\.7144 15\.9555/, 'Claude connector card must use the Claude sunburst logo');

  // Batch multi-line cell rendering: each sub-tool on its own line, shimmer restricted strictly to the "Batch" header line
  const liveBatchCell = ui.renderBatchCallCellHtml({
    tool: 'batch',
    totalSteps: 3,
    liveSteps: [
      { index: 1, tool: 'read_file', ok: true, meta: { path: 'src/a.js', startLine: 1, endLine: 10, ranged: true } }
    ]
  }, true);
  assert.doesNotMatch(liveBatchCell, /\btitle="/, 'Batch call cells must not set a native title tooltip');
  assert.match(liveBatchCell, /class="call-batch-head is-live-shimmer"/);
  assert.match(liveBatchCell, /1\/3 done/);
  assert.match(liveBatchCell, /class="call-batch-subline"/);
  assert.match(liveBatchCell, /sum-verb ico-read">Read<\/span>.*a\.js/);
  assert.doesNotMatch(liveBatchCell, /call-batch-subline[^"]*is-live-shimmer/);
  const doneBatchCell = ui.renderBatchCallCellHtml({
    tool: 'batch',
    ok: true,
    meta: {
      totalCount: 2,
      addedLines: 4,
      removedLines: 1,
      stepSummaries: [
        { index: 1, tool: 'read_file', ok: true, meta: { path: 'src/a.js' } },
        { index: 2, tool: 'edit_file', ok: true, meta: { path: 'src/b.js', addedLines: 4, removedLines: 1 } }
      ]
    }
  }, false, 'batch done');
  assert.doesNotMatch(doneBatchCell, /is-live-shimmer/);
  assert.equal((doneBatchCell.match(/class="call-batch-subline"/g) || []).length, 2);
  assert.match(doneBatchCell, /sum-verb ico-workflow">Batch<\/span>.*2 calls/);
  assert.match(doneBatchCell, /sum-verb ico-write">Edited<\/span>.*b\.js/);

  // Phase B frontend regression guards in dashboard/app.js
  const refreshFn = appJs.slice(appJs.indexOf('async function refreshProfilesMetaFromApi'), appJs.indexOf('function profileKindLabel'));
  assert.match(refreshFn, /if \(sub && !cliToolFormOpen\)/, 'refreshProfilesMetaFromApi must not wipe open CLI form');
  const syncFn = appJs.slice(appJs.indexOf('function syncDraftFromEditorInputs'), appJs.indexOf('async function browseProfileDotnetPath'));
  assert.match(syncFn, /if \(cliToolFormOpen\) syncCliToolDraftFromInputs\(\)/, 'syncDraftFromEditorInputs must preserve open CLI form inputs');
  const browseDotnetFn = appJs.slice(appJs.indexOf('async function browseProfileDotnetPath'), appJs.indexOf('async function activateProfileById'));
  assert.match(browseDotnetFn, /d\.status === 'cancelled'/, 'browseProfileDotnetPath must ignore cancelled picker silently');
  assert.match(browseDotnetFn, /d\.status === 'busy'/, 'browseProfileDotnetPath must handle busy picker status');
  assert.match(browseDotnetFn, /d\.status === 'timeout'/, 'browseProfileDotnetPath must handle timeout picker status');
  const delBlock = appJs.slice(appJs.indexOf('const cliDelBtn ='), appJs.indexOf('const cliCancelBtn ='));
  assert.match(delBlock, /cliToolEditIndex--/, 'cliDelBtn must decrement cliToolEditIndex when deleting earlier entry');
  assert.match(delBlock, /syncCliToolDraftFromInputs\(\)/, 'cliDelBtn must sync open CLI form before re-rendering');

  // batch summary, structured step accordion with inline diffs, and writes filter
  const sBatch = ui.formatCallTableSummaryHtml({
    tool: 'batch',
    ok: true,
    meta: { totalCount: 3, tools: ['read_file', 'edit_file', 'write_file'], addedLines: 5, removedLines: 2, hasWrites: true }
  });
  assert.match(sBatch, /sum-verb ico-workflow">Batch<\/span>.*3 calls: read_file, edit_file, write_file.*sum-add">\+5<\/span>.*sum-del">-2<\/span>/);
  const batchDetail = ui.renderStructuredArgs('batch', { mode: 'parallel_reads', calls: [] }, {
    mode: 'parallel_reads',
    stopOnError: true,
    totalCount: 2,
    okCount: 2,
    failedCount: 0,
    skippedCount: 0,
    steps: [
      {
        index: 1, id: 'e1', tool: 'edit_file', ok: true, skipped: false, ms: 4,
        summary: 'Edited a.js +1 -1',
        args: { path: 'src/a.js' },
        meta: { path: 'src/a.js', edits: [{ startLine: 1, endLine: 1, removedText: 'old', insertedText: 'new' }] }
      },
      {
        index: 2, id: 'w1', tool: 'write_file', ok: true, skipped: false, ms: 3,
        summary: 'Created b.js +2',
        args: { path: 'src/b.js', content: 'line1\nline2' },
        meta: { path: 'src/b.js', lines: 2 }
      }
    ]
  });
  assert.match(batchDetail, /batch-step-card/);
  assert.match(batchDetail, /src\/a\.js/);
  assert.match(batchDetail, /src\/b\.js/);
  assert.match(batchDetail, /diff-block/);

  // edit_files summary & diff rendering
  const sEditFiles = ui.formatCallTableSummaryHtml({
    tool: 'edit_files',
    ok: true,
    meta: { files: [{ path: 'src/a.js' }, { path: 'src/b.js' }], addedLines: 4, removedLines: 2 }
  });
  assert.match(sEditFiles, /sum-verb ico-write">Edited<\/span>.*2 files: a\.js, b\.js.*sum-add">\+4<\/span>.*sum-del">-2<\/span>/);
  const editFilesDetail = ui.renderStructuredArgs('edit_files', { edits: [] }, {
    files: [
      { path: 'src/a.js', edits: [{ startLine: 1, endLine: 2, removedText: 'oldA', insertedText: 'newA' }] },
      { path: 'src/b.js', edits: [{ startLine: 3, endLine: 4, removedText: 'oldB', insertedText: 'newB' }] }
    ]
  });
  assert.match(editFilesDetail, /src\/a\.js/);
  assert.match(editFilesDetail, /src\/b\.js/);
  assert.match(editFilesDetail, /diff-block/);

  // Empty & trivial "." argument variations hide Raw JSON arguments
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'status' }, '{"action":"status"}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('project_summary', {}, '{}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('background_job', { action: 'list' }, '{"action":"list"}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'branches' }, '{"action":"branches"}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('list_directory', { path: '.' }, '{"path":"."}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('list_directory', { path: './', depth: 1 }, '{"path":"./","depth":1}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('get_file_info', { path: '.' }, '{"path":"."}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'diff', path: '.' }, '{"action":"diff","path":"."}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'log', path: '.' }, '{"action":"log","path":"."}'), false);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'show' }, '{"action":"show"}'), false);

  // Meaningful parameters retain Raw JSON arguments
  assert.equal(ui.shouldShowRawJsonArgs('list_directory', { path: 'src', depth: 2 }, '{"path":"src","depth":2}'), true);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'diff', path: '.', staged: true }, '{"action":"diff","path":".","staged":true}'), true);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'log', limit: 10 }, '{"action":"log","limit":10}'), true);
  assert.equal(ui.shouldShowRawJsonArgs('git', { action: 'show', ref: 'HEAD', patch: true }, '{"action":"show","ref":"HEAD","patch":true}'), true);
  assert.equal(ui.shouldShowRawJsonArgs('read_file', { path: 'app.js' }, '{"path":"app.js"}'), true);

  // Pure insert / pure delete diff has no phantom blank lines
  const insDiff = ui.computeLineDiff('', 'line 1\nline 2');
  assert.equal(insDiff.adds, 2);
  assert.equal(insDiff.dels, 0);

  const delDiff = ui.computeLineDiff('line 1\nline 2', '');
  assert.equal(delDiff.adds, 0);
  assert.equal(delDiff.dels, 2);

  // Large 500-line diff renders expand button + truncation notice safely
  const bigOld = Array.from({ length: 500 }, (_, i) => `old line ${i}`).join('\n');
  const bigNew = Array.from({ length: 500 }, (_, i) => `new line ${i}`).join('\n');
  const bigHtml = ui.renderDiffBlock('Big Edit', bigOld, bigNew, { removedTruncated: true, insertedTruncated: true });
  assert.match(bigHtml, /diff-lines-rest/);
  assert.match(bigHtml, /diff-split/);
  assert.match(bigHtml, /data-diff-mode="1"/);
  assert.match(bigHtml, /Show all \d+ lines/);
  assert.match(bigHtml, /Preview truncated at 16,000 chars/);

  // Tool call list filter helper
  const sampleCalls = [
    { id: 1, tool: 'read_file', ok: true, summary: 'Read app.js' },
    { id: 2, tool: 'edit_file', ok: true, summary: 'Edited tools.js +3' },
    { id: 3, tool: 'execute_command', ok: false, error: 'Exit code: 1' },
    { id: 4, tool: 'batch', ok: true, summary: 'Batch (2 calls: read_file, edit_file)', meta: { hasWrites: true } },
    { id: 5, tool: 'batch', ok: true, summary: 'Batch (2 calls: read_file, list_directory)', meta: { hasWrites: false } }
  ];
  assert.equal(ui.filterRecentCalls(sampleCalls, 'all', '').length, 5);
  assert.equal(ui.filterRecentCalls(sampleCalls, 'writes', '').length, 2);
  assert.equal(ui.filterRecentCalls(sampleCalls, 'errors', '').length, 1);
  assert.equal(ui.filterRecentCalls(sampleCalls, 'all', 'tools.js').length, 1);

  // Sidepanel time formatting
  assert.match(ui.formatCallTime('2026-11-26T20:56:50.796Z'), /ago\)$/);

  // Tool result renderers
  assert.equal(ui.renderToolResult({ ok: false, tool: 'execute_command', result: 'should hide' }), '');
  const cmdRes = ui.renderToolResult({
    ok: true,
    tool: 'execute_command',
    meta: { exitCode: 0 },
    result: 'Exit code: 0\n\nhello output'
  });
  assert.match(cmdRes, /Exit 0/);
  assert.match(cmdRes, /<textarea[^>]*>hello output<\/textarea>/);

  const findRes = ui.renderToolResult({
    ok: true,
    tool: 'find_files',
    meta: { matches: ['a.js', 'src/b.js'], truncated: false },
    result: '2 match(es):\na.js\nsrc/b.js'
  });
  assert.match(findRes, /Matched Files \(2\)/);
  assert.match(findRes, /<textarea[^>]*>a\.js\nsrc\/b\.js<\/textarea>/);

  const infoRes = ui.renderToolResult({
    ok: true,
    tool: 'get_file_info',
    result: JSON.stringify({ path: 'a.js', type: 'file', size: 2048, modified: '2026-11-26T20:00:00.000Z', created: '2026-11-26T19:00:00.000Z' })
  });
  assert.match(infoRes, /2\.0 KB \(2,048 bytes\)/);

  // Per-tool colored summary strings across tools (showing filename only, not full path)
  const sRead = ui.formatCallTableSummaryHtml({ tool: 'read_file', ok: true, meta: { path: 'src/nested/a.js', startLine: 1, endLine: 4, ranged: true } });
  assert.match(sRead, /sum-verb ico-read">Read<\/span>.*<span class="sum-rest">a\.js<\/span> <span class="sum-range">#1 - #4<\/span>/);
  assert.doesNotMatch(sRead, /src\/nested/);
  const sReadFiles = ui.formatCallTableSummaryHtml({
    tool: 'read_files', ok: true,
    meta: { files: [{ path: 'dir/a.js', startLine: 1, endLine: 4, ranged: true }, { path: 'dir/b.js', startLine: 1, endLine: 10, ranged: false }] }
  });
  assert.match(sReadFiles, /sum-verb ico-read">Read 2 files<\/span>/);
  assert.match(sReadFiles, /a\.js.*sum-range">#1 - #4<\/span>/);
  assert.doesNotMatch(sReadFiles, /#1 - #10/);
  assert.doesNotMatch(sReadFiles, /dir\//);

  const sEdit = ui.formatCallTableSummaryHtml({ tool: 'edit_file', ok: true, meta: { path: 'server/tools.js', addedLines: 5, removedLines: 0 } });
  assert.match(sEdit, /sum-verb ico-write">Edited<\/span>.*tools\.js.*<span class="sum-add">\+5<\/span>/);
  assert.doesNotMatch(sEdit, /server\//);
  assert.doesNotMatch(sEdit, /sum-del/);
  const sEditBoth = ui.formatCallTableSummaryHtml({ tool: 'edit_file', ok: true, meta: { path: 'a.js', addedLines: 2, removedLines: 3 } });
  assert.match(sEditBoth, /<span class="sum-add">\+2<\/span><span class="sum-del">-3<\/span>|<span class="sum-add">\+2<\/span> <span class="sum-del">-3<\/span>/);

  // Tool detail still retains full relative path
  const editDetail = ui.renderStructuredArgs('edit_file', { path: 'server/tools.js', old_text: 'a', new_text: 'b' }, { path: 'server/tools.js' });
  assert.match(editDetail, /server\/tools\.js/);

  // textareaRowMarkup respects custom rows option
  const cmdDetail = ui.renderStructuredArgs('execute_command', { command: 'echo hi' }, {});
  assert.match(cmdDetail, /rows="2"/);

  assert.match(ui.formatCallTableSummaryHtml({ tool: 'write_file', ok: true, meta: { path: 'deep/path/n.js', lines: 12 } }), /sum-verb ico-write">Created<\/span>.*> n\.js<.*sum-add">\+12<\/span>/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'write_files', ok: true, meta: { files: [{ path: 'dir/one.js' }] } }), /Written<\/span>.*to one\.js/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'write_files', ok: true, meta: { files: [{ path: 'x/a.js' }, { path: 'y/b.js' }] } }), /Written<\/span>.*to 2 files: a\.js, b\.js/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'move_file', ok: true, meta: { from: 'a/x.js', to: 'a/y.js', renamed: true } }), /Renamed<\/span>.*x\.js to y\.js/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'move_file', ok: true, meta: { from: 'a/x.js', to: 'b/x.js', renamed: false } }), /Moved<\/span>.*x\.js from a to b/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'git', ok: true, meta: { action: 'log' } }), /Checked Git log<\/span>.*for last 20 entries/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'git', ok: true, meta: { action: 'show', commitCount: 3 } }), /Checked recent git commits<\/span>.* : 3 entries/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'background_job', ok: true, meta: { action: 'list', count: 0 } }), /Listed jobs<\/span>.* : found none/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'background_job', ok: true, meta: { action: 'list', count: 2 } }), /Listed jobs<\/span>.* : found 2 jobs/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'search_files', ok: true, meta: { query: 'foo', path: '.', matchCount: 4 } }), /Searched<\/span>.*&quot;foo&quot; \(4 matches\)/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'fetch_url', ok: true, meta: { url: 'https://example.com/docs' } }), /Browsed<\/span>.*example\.com\/docs/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'background_job', ok: true, meta: { action: 'status', id: 'job#1' } }), /Checked job status<\/span>.*for job#1/);
  assert.match(ui.formatCallTableSummaryHtml({ tool: 'background_job', ok: false, error: 'Unknown job: job#9' }), /sum-del">Unknown job: job#9<\/span>/);

  // Client-side preset parser matches server tokenization & rejects shell metacharacters
  assert.deepEqual(ui.parsePresetCommand('npm run "build:all"'), ['npm', 'run', 'build:all']);
  assert.deepEqual(ui.parsePresetCommand('node C:\\proj\\app.js'), ['node', 'C:\\proj\\app.js']);
  assert.throws(() => ui.parsePresetCommand('npm test && rm -rf /'), /Shell operators/);
  assert.throws(() => ui.parsePresetCommand('echo $(whoami)'), /Command substitution/);
});

test('live server records tool results in /api/call-details, omits bloat in /api/dashboard, and enriches jobs', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-ui-home-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-ui-work-'));

  const bigInitial = Array.from({ length: 450 }, (_, i) => `const line_${i} = "padding_value_${i}_abcdef";`).join('\n');
  const bigUpdated = Array.from({ length: 450 }, (_, i) => `const updated_${i} = "new_padding_value_${i}_ghijkl";`).join('\n');
  fs.writeFileSync(path.join(workDir, 'big.js'), bigInitial + '\n');
  fs.writeFileSync(path.join(workDir, 'sample.txt'), 'hello ui\n');

  const port = await getFreePort();
  const masterToken = 'test_ui_master_token_123456';
  const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');
  const child = spawn(process.execPath, [serverEntry, workDir, '--port', String(port), '--no-tunnel', '--enable-shell'], {
    env: {
      ...process.env,
      EASY_MCP_HOME: homeDir,
      EASY_MCP_PORT: String(port),
      EASY_MCP_TOKEN: masterToken,
      EASY_MCP_TOKEN_EXPLICIT: '1',
      EASY_MCP_TUNNEL: 'none'
    },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        try { child.kill(); } catch { clearTimeout(timer); resolve(); }
      });
    }
    try { fs.rmSync(homeDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const html = await waitForServer(baseUrl);
  const adminSecret = html.match(/<meta name="easy-mcp-admin" content="([^"]+)">/)?.[1];
  assert.ok(adminSecret);

  // Confirm new HTML table headers, card order (jobs below sessions), warning banners, presets drawer, & sidepanel header markup
  assert.match(html, /TOOL CALL DETAIL/);
  assert.match(html, /id="callDrawerHeaderMeta"/);
  assert.match(html, /id="shellWarn"/);
  assert.match(html, /id="secretsWarn"/);
  assert.match(html, /id="presetsSummary"/);
  assert.match(html, /id="presetsDrawer"/);
  assert.match(html, /class="telemetry-col telemetry-clickable"[^>]*id="callsCell"/);
  assert.match(html, /class="telemetry-col telemetry-clickable"[^>]*id="sessionsCell"/);
  assert.ok(html.indexOf('id="sessionsCard"') < html.indexOf('id="jobsCard"'), 'jobsCard must be below sessionsCard');
  assert.match(html, /<thead><tr><th>#<\/th><th>Tools Called<\/th><\/tr><\/thead>/);
  assert.doesNotMatch(html, /<thead><tr><th>#<\/th><th>Time<\/th><th>Source<\/th><th>Duration<\/th><th>Details<\/th><\/tr><\/thead>/);
  assert.match(html, /<thead><tr><th>Job<\/th><th>Command<\/th><th>Status<\/th><th>Started<\/th><th>Action<\/th><\/tr><\/thead>/);

  const cssRes = await fetch(`${baseUrl}/dashboard/style.css`);
  assert.equal(cssRes.status, 200);
  const css = await cssRes.text();
  assert.match(css, /resize:\s*none/);
  assert.match(css, /table\.is-empty\s+thead\s*\{\s*display:\s*none;/);
  assert.match(css, /--ico-read:\s*#7dd3fc/);
  assert.match(css, /--ico-git:\s*#c4b5fd/);
  assert.match(css, /--ico-web:\s*#f5f0eb/);
  assert.match(css, /tr\.row-live\s*\{[\s\S]*?animation:\s*liveSweep/);
  assert.match(css, /\.call-batch-head\.is-live-shimmer\s*\{[\s\S]*?animation:\s*liveSweep/);
  assert.match(css, /@keyframes callRowFadeIn/);
  assert.match(css, /tr\.call-row-enter\s*\{[\s\S]*?animation:\s*callRowFadeIn/);
  assert.match(css, /@keyframes liveSweep\s*\{\s*0%\s*\{\s*background-position:\s*-100% 0;?\s*\}\s*100%\s*\{\s*background-position:\s*200% 0;?\s*\}/);
  assert.doesNotMatch(css, /tr\.call-live::after/);
  assert.doesNotMatch(css, /clip-path:\s*inset\(0\)/);
  assert.doesNotMatch(css, /tr\.call-live td\s*\{/);

  const appJsRes = await fetch(`${baseUrl}/dashboard/app.js`);
  assert.equal(appJsRes.status, 200);
  const appJs = await appJsRes.text();
  assert.match(appJs, /data-live-call-id/);
  assert.match(appJs, /data-live-elapsed/);
  assert.match(appJs, /data-live-start-ms/);
  assert.match(appJs, /data-job-row-id/);
  assert.match(appJs, /row-live/);
  assert.match(appJs, /function tickLiveTimes\(/);
  assert.match(appJs, /data-time-ago/);
  assert.match(appJs, /oauthPopTimer/);
  assert.match(appJs, /function openLiveCall\(/);
  assert.match(appJs, /let activeDrawerPoll = null/);
  assert.doesNotMatch(appJs, /live:' \+ activeCalls\.map\(c => c\.id \+ ':' \+ c\.elapsedMs\)/);

  const callToolHttp = async (name, args = {}) => {
    const r = await fetch(`${baseUrl}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${masterToken}` },
      body: JSON.stringify({ name, arguments: args })
    });
    return r.json();
  };

  await callToolHttp('execute_command', { command: 'echo cmd_output_marker' });
  await callToolHttp('project_summary', {});
  await callToolHttp('list_directory', { path: '.' });
  await callToolHttp('find_files', { pattern: '*.txt' });
  await callToolHttp('get_file_info', { path: 'sample.txt' });
  await callToolHttp('background_job', { action: 'stop', id: 'missing-job' });
  await callToolHttp('edit_file', { path: 'big.js', old_text: bigInitial, new_text: bigUpdated });
  await callToolHttp('batch', {
    calls: [
      { id: 'read1', tool: 'read_file', arguments: { path: 'sample.txt' } },
      { id: 'edit1', tool: 'edit_file', arguments: { path: 'sample.txt', old_text: 'hello ui', new_text: 'hello batch ui' } }
    ]
  });
  await callToolHttp('background_job', { action: 'start', command: `"${process.execPath}" -e "setTimeout(()=>{}, 1500)"` });
  await callToolHttp('background_job', { action: 'stop', id: 'job#1' });

  const dashRes = await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  });
  assert.equal(dashRes.status, 200);
  const dash = await dashRes.json();

  // Dashboard poll must NOT include full result strings, and jobs must include pid/exitCode with job#N ids
  for (const rc of dash.recentCalls) {
    assert.equal(rc.resultFull, undefined);
  }
  assert.equal(dash.jobs.length, 1);
  assert.equal(dash.jobs[0].id, 'job#1');
  assert.ok('pid' in dash.jobs[0]);
  assert.ok('exitCode' in dash.jobs[0]);
  assert.ok('finishedAt' in dash.jobs[0]);

  const byTool = new Map(dash.recentCalls.map(c => [`${c.tool}:${c.ok}`, c]));
  for (const toolName of ['execute_command', 'project_summary', 'list_directory', 'find_files', 'get_file_info', 'batch']) {
    const rec = byTool.get(`${toolName}:true`);
    assert.ok(rec, `Missing recentCall for ${toolName}`);
    if (toolName === 'batch') {
      assert.equal(rec.meta.steps, undefined, '/api/dashboard must omit heavy batch meta.steps');
      assert.equal(Array.isArray(rec.meta.stepSummaries), true, '/api/dashboard must expose lightweight batch stepSummaries');
      assert.equal(rec.meta.stepSummaries.length, 2);
      assert.equal(rec.meta.stepSummaries[0].tool, 'read_file');
      assert.equal(rec.meta.stepSummaries[1].tool, 'edit_file');
      assert.equal(rec.canRevert, true, 'batch with write sub-call must expose canRevert');
    }
    const detRes = await fetch(`${baseUrl}/api/call-details?id=${rec.id}`, {
      headers: { 'X-Easy-Mcp-Admin': adminSecret }
    });
    assert.equal(detRes.status, 200);
    const det = await detRes.json();
    assert.ok(det.result && det.result.length > 0, `Expected result stored for ${toolName}`);
    if (toolName === 'batch') {
      assert.equal(Array.isArray(det.meta.steps), true, '/api/call-details must include batch meta.steps');
      assert.equal(det.meta.steps.length, 2);
      assert.equal(det.canRevert, true);
    }
  }

  const errRec = byTool.get('background_job:false');
  assert.ok(errRec);
  const errDet = await (await fetch(`${baseUrl}/api/call-details?id=${errRec.id}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(errDet.ok, false);
  assert.match(errDet.error, /Unknown job: missing-job/);

  const bigEditRec = byTool.get('edit_file:true');
  assert.ok(bigEditRec);
  const bigEditDet = await (await fetch(`${baseUrl}/api/call-details?id=${bigEditRec.id}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(bigEditDet.running, false);
  assert.equal(bigEditDet.meta.edits[0].removedTruncated, true);
  assert.equal(bigEditDet.meta.edits[0].insertedTruncated, true);

  // Live streaming output in /api/call-details while execute_command is running
  const slowCmdPromise = callToolHttp('execute_command', {
    command: `"${process.execPath}" -e "console.log('LIVE_CHUNK_1'); setTimeout(() => { console.log('LIVE_CHUNK_2'); }, 450);"`
  });
  let liveCallId = null;
  let seenChunk1 = false;
  const liveDeadline = Date.now() + 5000;
  while (Date.now() < liveDeadline) {
    const dLive = await (await fetch(`${baseUrl}/api/dashboard`, {
      headers: { 'X-Easy-Mcp-Admin': adminSecret }
    })).json();
    const match = (dLive.inFlightCalls || []).find(c => c.tool === 'execute_command');
    if (match) {
      liveCallId = match.id;
      const liveDetRes = await fetch(`${baseUrl}/api/call-details?id=${liveCallId}`, {
        headers: { 'X-Easy-Mcp-Admin': adminSecret }
      });
      if (liveDetRes.status === 200) {
        const liveDet = await liveDetRes.json();
        if (liveDet.running === true && String(liveDet.output || '').includes('LIVE_CHUNK_1')) {
          seenChunk1 = true;
          assert.equal(typeof liveDet.elapsedMs, 'number');
          break;
        }
      }
    }
    await new Promise(r => setTimeout(r, 60));
  }
  const slowCmdRes = await slowCmdPromise;
  assert.equal(slowCmdRes.success, true);
  assert.ok(liveCallId !== null, 'Expected live in-flight execute_command call in /api/dashboard');
  assert.equal(seenChunk1, true, 'Expected /api/call-details to stream LIVE_CHUNK_1 while running');

  const doneDet = await (await fetch(`${baseUrl}/api/call-details?id=${liveCallId}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(doneDet.running, false);
  assert.equal(doneDet.ok, true);
  assert.match(doneDet.result, /LIVE_CHUNK_2/);

  // Live in-flight batch reports completed sub-steps incrementally in /api/dashboard
  const slowBatchPromise = callToolHttp('batch', {
    mode: 'sequential',
    calls: [
      { id: 'r1', tool: 'read_file', arguments: { path: 'sample.txt' } },
      { id: 's1', tool: 'execute_command', arguments: { command: `"${process.execPath}" -e "setTimeout(() => console.log('BATCH_STEP_2'), 450)"` } }
    ]
  });
  let seenPartialLiveSteps = false;
  const batchLiveDeadline = Date.now() + 5000;
  while (Date.now() < batchLiveDeadline) {
    const dBatchLive = await (await fetch(`${baseUrl}/api/dashboard`, {
      headers: { 'X-Easy-Mcp-Admin': adminSecret }
    })).json();
    const bLive = (dBatchLive.inFlightCalls || []).find(c => c.tool === 'batch');
    if (bLive && bLive.totalSteps === 2 && Array.isArray(bLive.liveSteps) && bLive.liveSteps.length >= 1) {
      assert.equal(bLive.liveSteps[0].tool, 'read_file');
      seenPartialLiveSteps = true;
      break;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  const slowBatchRes = await slowBatchPromise;
  assert.equal(slowBatchRes.success, true);
  assert.equal(seenPartialLiveSteps, true, 'Expected live batch call to report incremental liveSteps while running');

  // Hidden / profile-blocked tools report policyHidden/profileBlocked, reject manual toggling, and auto-enable when lifted
  const dashTools1 = await (await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  const setProj1 = dashTools1.allTools.find(t => t.name === 'set_project');
  const dotnetBuild1 = dashTools1.allTools.find(t => t.name === 'dotnet_build');
  assert.equal(setProj1.policyHidden, true);
  assert.equal(setProj1.disabled, false);
  assert.equal(dotnetBuild1.profileBlocked, true);
  assert.equal(dotnetBuild1.disabled, false);

  const rejHiddenToggle = await fetch(`${baseUrl}/api/tools`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ name: 'set_project', enabled: true })
  });
  assert.equal(rejHiddenToggle.status, 400);

  const rejBlockedToggle = await fetch(`${baseUrl}/api/tools`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ name: 'dotnet_build', enabled: true })
  });
  assert.equal(rejBlockedToggle.status, 400);

  // Lifting profile block automatically exposes dotnet_build as ON (not disabled)
  const actCs = await fetch(`${baseUrl}/api/profiles/activate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ id: 'csharp' })
  });
  assert.equal(actCs.status, 200);
  const dashTools2 = await (await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  const dotnetBuild2 = dashTools2.allTools.find(t => t.name === 'dotnet_build');
  assert.equal(dotnetBuild2.profileBlocked, false);
  assert.equal(dotnetBuild2.policyHidden, false);
  assert.equal(dotnetBuild2.disabled, false);
  assert.equal(dotnetBuild2.hidden, false);
});

test('dashboard v2.6 UX & engine upgrades: toasts, tools filter, FAB popover, hover chip, live batch running step, and SSE client guards', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'app.js'), 'utf8');

  // 1. Toasts replace blocking alert() calls
  assert.doesNotMatch(appJs, /\balert\s*\(/, 'Blocking alert() calls must be replaced by showToast()');
  assert.match(html, /id="toastStack"/);

  // 2. Tools drawer search & hide-locked controls live outside #toolDrawerBody (never wiped on tick)
  const toolDrawerHtml = html.slice(html.indexOf('<aside id="toolDrawer"'), html.indexOf('<div id="toolDrawerBody">'));
  assert.match(toolDrawerHtml, /id="toolSearchInput"/);
  assert.match(toolDrawerHtml, /id="toolHideLockedCb"/);

  const sampleTools = [
    { name: 'read_file', category: 'File Read', summary: 'Read a text file', profileBlocked: false, policyHidden: false, hidden: false, disabled: false },
    { name: 'dotnet_build', category: 'C# / .NET', summary: 'Build .NET project', profileBlocked: true, policyHidden: false, hidden: true, disabled: false },
    { name: 'set_project', category: 'Workflow', summary: 'Change workspace folder', profileBlocked: false, policyHidden: true, hidden: true, disabled: false },
    { name: 'edit_file', category: 'File Write', summary: 'Edit file contents', profileBlocked: false, policyHidden: false, hidden: true, disabled: true }
  ];
  const labels = { read_file: 'Read Single File', dotnet_build: '.NET Build', set_project: 'Set Project', edit_file: 'Edit File' };
  assert.deepEqual(ui.filterToolsList(sampleTools, labels, '', true).map(t => t.name), ['read_file', 'edit_file']);
  assert.deepEqual(ui.filterToolsList(sampleTools, labels, 'build', false).map(t => t.name), ['dotnet_build']);
  assert.deepEqual(ui.filterToolsList(sampleTools, labels, 'build', true).map(t => t.name), []);

  // 3. Left FAB profile quick-summary popover computes fail-closed effective state
  assert.match(html, /id="profileHoverCard"/);
  const fabPopHtml = ui.buildProfileFabSummaryHtml({
    project: 'C:\\work\\demo-app',
    readOnly: false,
    disableShell: false,
    toolsCount: 15,
    allTools: new Array(28).fill({}),
    replSessions: [{ key: 'cli::py', identifier: 'py', pid: 1234 }],
    profilesSummary: {
      activeProfileId: 'cli',
      activeProfileName: 'CLI Sandbox',
      activeProfileKind: 'cli_restricted',
      activeProfileShellDisabled: true,
      activeProfileReadOnly: false,
      currentProjectPinnedProfileId: 'cli'
    },
    profilesState: {
      activeProfileId: 'cli',
      profiles: {
        cli: {
          id: 'cli',
          name: 'CLI Sandbox',
          kind: 'cli_restricted',
          cliTools: [
            { identifier: 'py', enabled: true },
            { identifier: 'disabled-cli', enabled: false }
          ]
        }
      }
    }
  });
  assert.match(fabPopHtml, /CLI Sandbox/);
  assert.match(fabPopHtml, /15 \/ 28/);
  assert.match(fabPopHtml, /OFF \(profile\)/);
  assert.match(fabPopHtml, /1 running/);
  assert.match(fabPopHtml, />py</);
  assert.doesNotMatch(fabPopHtml, /disabled-cli/);
  assert.match(fabPopHtml, /demo-app/);

  // 4. Hover duration/timestamp chip & running batch step sublines + click-through attributes
  assert.equal(ui.formatDurationShort(142), '142 ms');
  assert.equal(ui.formatDurationShort(2340), '2.3s');
  assert.equal(ui.formatDurationShort(65000), '1m 5s');
  const metaChip = ui.formatCallMetaChipHtml({ ms: 142, ts: '2026-11-26T20:00:00.000Z' }, false);
  assert.match(metaChip, /class="call-meta-chip mono"/);
  assert.match(metaChip, /142 ms/);
  assert.match(metaChip, /data-time-ago="2026-11-26T20:00:00\.000Z"/);

  const liveRunningBatch = ui.renderBatchCallCellHtml({
    id: 77,
    tool: 'batch',
    elapsedMs: 420,
    totalSteps: 3,
    liveSteps: [
      { index: 1, tool: 'read_file', status: 'ok', running: false, ok: true, meta: { path: 'src/a.js' } },
      { index: 2, tool: 'execute_command', status: 'running', running: true, ok: true, argsObj: { command: 'npm test' } }
    ]
  }, true, 'running batch');
  assert.match(liveRunningBatch, /1\/3 done/, 'Running steps must not be counted as done');
  assert.match(liveRunningBatch, /class="call-batch-subline is-running" data-step-index="2"/);
  assert.match(liveRunningBatch, /data-step-index="2"[^>]*><span class="call-spinner"/);
  assert.match(liveRunningBatch, /data-live-elapsed="77"/);

  const batchAccordionHtml = ui.renderStructuredArgs('batch', { calls: [] }, {
    totalCount: 1, okCount: 1, failedCount: 0, skippedCount: 0,
    steps: [{ index: 1, tool: 'read_file', ok: true, skipped: false, ms: 5, summary: 'Read a.js', args: { path: 'a.js' }, meta: { path: 'a.js' } }]
  });
  assert.match(batchAccordionHtml, /<details class="batch-step-card" data-step-index="1"/);

  // 5. Granular revert modal & Active REPL dashboard card exist in HTML; SSE replaces 2s poll safely
  assert.match(html, /id="revertModalOverlay"/);
  assert.match(html, /id="replCard"/);
  assert.doesNotMatch(appJs, /setInterval\(tick,\s*2000\)/, '2s polling interval must be replaced by SSE + slow fallback');
  assert.doesNotMatch(appJs, /new EventSource\(/, 'Must use header-authenticated fetch() SSE instead of EventSource');
  assert.match(appJs, /fetch\('\/api\/events'/);
  assert.match(appJs, /handleAuthSecretRotated/);
});

test('live server supports /api/events SSE push, running batch step status, granular batch revert, and /api/cli/repl-logs', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-v26-home-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-v26-work-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-v26-bin-'));

  fs.writeFileSync(path.join(workDir, 'g1.txt'), 'orig-1\n');
  fs.writeFileSync(path.join(workDir, 'g2.txt'), 'orig-2\n');
  fs.writeFileSync(path.join(workDir, 'move-src.txt'), 'move-orig\n');
  const replScript = path.join(binDir, 'mini-repl.js');
  fs.writeFileSync(replScript, [
    "'use strict';",
    "const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout, terminal: false });",
    "process.stdout.write('MINI_REPL_READY\\n> ');",
    "rl.on('line', (line) => {",
    "  const trimmed = line.trim();",
    "  if (trimmed === 'exit') { process.stdout.write('BYE\\n'); process.exit(0); }",
    "  if (trimmed === 'secret') { process.stdout.write('TOKEN=' + process.argv[2] + '\\n> '); return; }",
    "  process.stdout.write('ECHO:' + trimmed + '\\n> ');",
    "});"
  ].join('\n'), 'utf8');

  const port = await getFreePort();
  const masterToken = 'test_v26_master_token_987654';
  const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');
  const child = spawn(process.execPath, [serverEntry, workDir, '--port', String(port), '--no-tunnel', '--enable-shell'], {
    env: {
      ...process.env,
      EASY_MCP_HOME: homeDir,
      EASY_MCP_PORT: String(port),
      EASY_MCP_TOKEN: masterToken,
      EASY_MCP_TOKEN_EXPLICIT: '1',
      EASY_MCP_TUNNEL: 'none'
    },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise(r => setTimeout(r, 300));
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const p of [homeDir, workDir, binDir]) {
      try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const html = await waitForServer(baseUrl);
  const adminMatch = html.match(/<meta name="easy-mcp-admin" content="([^"]+)">/);
  assert.ok(adminMatch);
  const adminSecret = adminMatch[1];

  const callToolHttp = async (name, args) => {
    const res = await fetch(`${baseUrl}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${masterToken}` },
      body: JSON.stringify({ name, arguments: args })
    });
    return res.json();
  };

  // 1. /api/events rejects unauthenticated requests and pushes ready + dirty events with header auth
  const unauthEvents = await fetch(`${baseUrl}/api/events`);
  assert.equal(unauthEvents.status, 401);

  const sseAc = new AbortController();
  const sseRes = await fetch(`${baseUrl}/api/events`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret, 'Accept': 'text/event-stream' },
    signal: sseAc.signal
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  let sseBuf = '';
  const readUntilEvent = async (targetEvent, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = sseBuf.indexOf('\n\n');
      if (idx !== -1) {
        const block = sseBuf.slice(0, idx);
        sseBuf = sseBuf.slice(idx + 2);
        if (block.includes(`event: ${targetEvent}`)) return block;
        continue;
      }
      const next = await Promise.race([
        reader.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error(`Timed out waiting for SSE ${targetEvent}`)), Math.max(50, deadline - Date.now())))
      ]);
      if (next.done) throw new Error('SSE stream ended prematurely');
      sseBuf += dec.decode(next.value, { stream: true }).replace(/\r\n/g, '\n');
    }
    throw new Error(`Timed out waiting for SSE ${targetEvent}`);
  };

  const readyFrame = await readUntilEvent('ready');
  assert.match(readyFrame, /"seq":\d+/);

  // Trigger a call and verify coalesced dirty push arrives
  const readRes = await callToolHttp('read_file', { path: 'g1.txt' });
  assert.equal(readRes.success, true);
  const dirtyFrame = await readUntilEvent('dirty');
  assert.match(dirtyFrame, /"reasons":\[/);
  try { await reader.cancel(); } catch {}
  try { sseAc.abort(); } catch {}

  // 2. Live batch exposes running sub-step status while step 2 executes
  const slowBatchPromise = callToolHttp('batch', {
    mode: 'sequential',
    calls: [
      { id: 'r1', tool: 'read_file', arguments: { path: 'g1.txt' } },
      { id: 's2', tool: 'execute_command', arguments: { command: `"${process.execPath}" -e "setTimeout(() => console.log('SLOW_STEP_OK'), 500)"` } }
    ]
  });
  let seenRunningStep2 = false;
  const runDeadline = Date.now() + 5000;
  while (Date.now() < runDeadline) {
    const dLive = await (await fetch(`${baseUrl}/api/dashboard`, {
      headers: { 'X-Easy-Mcp-Admin': adminSecret }
    })).json();
    const bLive = (dLive.inFlightCalls || []).find(c => c.tool === 'batch');
    const step2 = bLive && Array.isArray(bLive.liveSteps) ? bLive.liveSteps.find(s => s.index === 2) : null;
    if (step2 && step2.running === true && step2.status === 'running' && step2.tool === 'execute_command') {
      seenRunningStep2 = true;
      break;
    }
    await new Promise(r => setTimeout(r, 40));
  }
  const slowBatchOut = await slowBatchPromise;
  assert.equal(slowBatchOut.success, true);
  assert.equal(seenRunningStep2, true, 'Expected live batch to report running status for step 2 while executing');

  // 3. Granular batch revert (partial 1-of-2, then remaining 2-of-2) + atomic move guard
  const multiWriteRes = await callToolHttp('batch', {
    mode: 'sequential',
    calls: [
      { tool: 'write_file', arguments: { path: 'g1.txt', content: 'changed-1\n' } },
      { tool: 'write_file', arguments: { path: 'g2.txt', content: 'changed-2\n' } }
    ]
  });
  assert.equal(multiWriteRes.success, true);
  const dashAfterWrite = await (await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  const batchCall = dashAfterWrite.recentCalls.find(c => c.tool === 'batch' && c.canRevert);
  assert.ok(batchCall, 'Expected revertible multi-file batch call');

  const detBefore = await (await fetch(`${baseUrl}/api/call-details?id=${batchCall.id}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(detBefore.canPartialRevert, true);
  assert.equal(detBefore.entries.length, 2);

  // Revert only entry 0 (g1.txt)
  const partRevRes = await (await fetch(`${baseUrl}/api/revert-call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ id: batchCall.id, entryIndices: [0] })
  })).json();
  assert.equal(partRevRes.success, true);
  assert.equal(partRevRes.partial, true);
  assert.equal(partRevRes.revertedCount, 1);
  assert.equal(fs.readFileSync(path.join(workDir, 'g1.txt'), 'utf8'), 'orig-1\n');
  assert.equal(fs.readFileSync(path.join(workDir, 'g2.txt'), 'utf8'), 'changed-2\n');

  const detPartial = await (await fetch(`${baseUrl}/api/call-details?id=${batchCall.id}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(detPartial.partialReverted, true);
  assert.equal(detPartial.reverted, false);
  assert.equal(detPartial.canRevert, true);
  assert.equal(detPartial.entries[0].reverted, true);
  assert.equal(detPartial.entries[1].reverted, false);

  // Revert remaining entry 1 (g2.txt)
  const remRevRes = await (await fetch(`${baseUrl}/api/revert-call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ id: batchCall.id, entryIndices: [1] })
  })).json();
  assert.equal(remRevRes.success, true);
  assert.equal(remRevRes.partial, false);
  assert.equal(fs.readFileSync(path.join(workDir, 'g2.txt'), 'utf8'), 'orig-2\n');

  // Move + write batch must reject partial revert (atomic only)
  const moveBatchRes = await callToolHttp('batch', {
    mode: 'sequential',
    calls: [
      { tool: 'move_file', arguments: { from: 'move-src.txt', to: 'move-dst.txt' } },
      { tool: 'write_file', arguments: { path: 'g1.txt', content: 'after-move\n' } }
    ]
  });
  assert.equal(moveBatchRes.success, true);
  const dashAfterMove = await (await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  const moveBatchCall = dashAfterMove.recentCalls[0];
  const moveDet = await (await fetch(`${baseUrl}/api/call-details?id=${moveBatchCall.id}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(moveDet.canPartialRevert, false);
  const badPartial = await fetch(`${baseUrl}/api/revert-call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ id: moveBatchCall.id, entryIndices: [1] })
  });
  assert.equal(badPartial.status, 400);

  // 4. Active REPL live transcript via GET /api/cli/repl-logs with secret redaction
  const saveCliProf = await fetch(`${baseUrl}/api/profiles/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({
      profile: {
        id: 'repl-test',
        name: 'REPL Test',
        kind: 'cli_restricted',
        shellPolicy: 'disabled',
        readOnlyOverride: 'inherit',
        toolPolicy: { mode: 'all_except_disabled', tools: [] },
        cliTools: [{
          identifier: 'minirepl',
          executablePath: process.execPath,
          mode: 'repl',
          defaultArgs: [replScript, masterToken],
          promptPattern: '>\\s*$',
          idleTimeoutMs: 250,
          noOutputSettleMs: 500,
          exitCommand: 'exit',
          enabled: true
        }]
      }
    })
  });
  assert.equal(saveCliProf.status, 200);
  const actCliProf = await fetch(`${baseUrl}/api/profiles/activate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ id: 'repl-test' })
  });
  assert.equal(actCliProf.status, 200);

  const execHello = await callToolHttp('execute', { identifier: 'minirepl', command: 'hello-world' });
  assert.equal(execHello.success, true);
  assert.match(execHello.result, /ECHO:hello-world/);

  const execSecret = await callToolHttp('execute', { identifier: 'minirepl', command: 'secret' });
  assert.equal(execSecret.success, true);

  const replKey = 'repl-test::minirepl';
  const replLogsRes = await (await fetch(`${baseUrl}/api/cli/repl-logs?key=${encodeURIComponent(replKey)}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(replLogsRes.success, true);
  assert.equal(replLogsRes.identifier, 'minirepl');
  assert.match(replLogsRes.log, /MINI_REPL_READY/);
  assert.match(replLogsRes.log, /> hello-world/);
  assert.match(replLogsRes.log, /ECHO:hello-world/);
  assert.doesNotMatch(replLogsRes.log, new RegExp(masterToken), 'REPL transcript must redact master token secrets');

  const stopReplRes = await fetch(`${baseUrl}/api/cli/repl-stop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ key: replKey })
  });
  assert.equal(stopReplRes.status, 200);
  const replLogsAfterStop = await fetch(`${baseUrl}/api/cli/repl-logs?key=${encodeURIComponent(replKey)}`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  });
  assert.equal(replLogsAfterStop.status, 404);
});

