'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const { createProfileManager, BUILT_IN_PROFILES } = require('../server/profiles');
const { createPathGuard, ScopeError } = require('../server/security');
const { createSnapshotStore } = require('../server/snapshots');
const { createToolRegistry } = require('../server/tools');

const LOOPBACK = ['127', '0', '0', '1'].join('.');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, LOOPBACK, () => {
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

test('Phase 3: profile manager persists profiles.json, recovers from corruption, protects built-ins, and handles project auto-switch', (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-prof-home-'));
  const projA = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-prof-a-'));
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-prof-b-'));
  t.after(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(projA, { recursive: true, force: true });
    fs.rmSync(projB, { recursive: true, force: true });
  });

  const mgr = createProfileManager({ easyMcpHome: tmpHome });
  assert.equal(mgr.getActiveProfile().id, 'default');
  assert.ok(mgr.getProfile('default'));
  assert.ok(mgr.getProfile('csharp'));
  assert.ok(mgr.getProfile('cli-sandbox'));
  assert.equal(mgr.getProfile('csharp').shellPolicy, 'disabled');

  // Save custom profile & activate
  const created = mgr.saveProfile({
    id: 'review-only',
    name: 'Code Review',
    description: 'Read-only inspection profile',
    kind: 'custom',
    shellPolicy: 'disabled',
    readOnlyOverride: 'force_read_only',
    toolPolicy: { mode: 'allowlist', tools: ['read_file', 'search_files', 'git'] }
  });
  assert.equal(created.created, true);
  assert.equal(created.profile.id, 'review-only');

  // Enforce 30-character profile name limit
  assert.throws(
    () => mgr.saveProfile({ id: 'too-long-name', name: '1234567890123456789012345678901', kind: 'custom' }),
    /1–30 single-line characters/
  );
  const maxLenSaved = mgr.saveProfile({ id: 'max-len-name', name: '123456789012345678901234567890', kind: 'custom' });
  assert.equal(maxLenSaved.profile.name.length, 30);
  mgr.deleteProfile('max-len-name');

  const act = mgr.activateProfile('review-only', { pinToProject: true, projectRoot: projA });
  assert.equal(act.changed, true);
  assert.equal(mgr.getActiveProfile().id, 'review-only');
  assert.equal(mgr.getPinnedProfileIdForProject(projA), 'review-only');

  // Reload from disk verifies persistence
  const mgr2 = createProfileManager({ easyMcpHome: tmpHome });
  assert.equal(mgr2.getActiveProfile().id, 'review-only');
  assert.deepEqual(mgr2.getProfile('review-only').toolPolicy.tools, ['read_file', 'search_files', 'git']);

  // Project auto-switch
  mgr2.setProjectBinding({ autoSwitchByProject: true, pinCurrentProject: true, projectRoot: projB, profileId: 'csharp' });
  const swB = mgr2.handleProjectChanged(projB);
  assert.equal(swB.switched, true);
  assert.equal(swB.profile.id, 'csharp');
  const swA = mgr2.handleProjectChanged(projA);
  assert.equal(swA.switched, true);
  assert.equal(swA.profile.id, 'review-only');

  // Built-in cannot be deleted, can be customized & reset, and tracks modified flag
  assert.throws(() => mgr2.deleteProfile('csharp'), /cannot be deleted/i);
  assert.equal(mgr2.getState().profiles.csharp.modified, false);
  const modSave = mgr2.saveProfile({
    ...mgr2.getProfile('csharp'),
    name: 'My C# Setup',
    csharpConfig: { dotnetPath: 'dotnet', defaultConfiguration: 'Release', defaultTarget: 'App.sln' }
  });
  assert.equal(modSave.profile.modified, true);
  assert.equal(mgr2.getProfile('csharp').name, 'My C# Setup');
  assert.equal('allowRun' in mgr2.getProfile('csharp').csharpConfig, false, 'Dead allowRun field must be removed');
  const resetRes = mgr2.resetBuiltInProfile('csharp');
  assert.equal(resetRes.profile.name, BUILT_IN_PROFILES.csharp.name);
  assert.equal(resetRes.profile.csharpConfig.defaultConfiguration, 'Debug');
  assert.equal(resetRes.profile.modified, false);

  // New built-in structured profiles (rust, node, python) exist with shellPolicy disabled
  for (const bid of ['rust', 'node', 'python']) {
    const bp = mgr2.getProfile(bid);
    assert.ok(bp, `Missing built-in profile: ${bid}`);
    assert.equal(bp.builtIn, true);
    assert.equal(bp.shellPolicy, 'disabled');
    assert.equal(mgr2.getState().profiles[bid].modified, false);
  }

  // Deleting active custom profile falls back to default
  mgr2.activateProfile('review-only');
  const del = mgr2.deleteProfile('review-only');
  assert.equal(del.fellBackToDefault, true);
  assert.equal(mgr2.getActiveProfile().id, 'default');

  // Corrupted profiles.json falls back cleanly without crashing
  const warnings = [];
  fs.writeFileSync(path.join(tmpHome, 'profiles.json'), '{not-valid-json', 'utf8');
  const mgr3 = createProfileManager({
    easyMcpHome: tmpHome,
    onLog: (lvl, msg) => warnings.push(`${lvl}:${msg}`)
  });
  assert.equal(mgr3.getActiveProfile().id, 'default');
  assert.ok(mgr3.getProfile('csharp'));
  assert.ok(warnings.some(w => /Corrupted profiles\.json/i.test(w)));
});

test('Phase 3: profile gating in tools/list, callToolDetailed, batch, OAuth scopes, and dotnet_* argv + execution', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-prof-tools-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-prof-tools-home-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
  fs.writeFileSync(path.join(dir, 'src', 'Program.cs'), 'Console.WriteLine("hi");\n');

  // Cross-platform mock dotnet binary (echoes JSON args using Node)
  const mockDotnet = process.platform === 'win32'
    ? path.join(tmpHome, 'mock-dotnet.cmd')
    : path.join(tmpHome, 'mock-dotnet.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(mockDotnet, `@echo off\r\n"${process.execPath}" -e "console.log('MOCK_DOTNET_ARGS:' + JSON.stringify(process.argv.slice(1)))" -- %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(mockDotnet, `#!/bin/sh\nexec "${process.execPath}" -e "console.log('MOCK_DOTNET_ARGS:' + JSON.stringify(process.argv.slice(1)))" -- "$@"\n`, 'utf8');
    fs.chmodSync(mockDotnet, 0o755);
  }

  const profileMgr = createProfileManager({ easyMcpHome: tmpHome });
  let readOnly = false;
  let disableShell = false; // Global shell ON to verify profile still forces shell OFF
  const disabledTools = new Set();

  const pathGuard = createPathGuard({
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => disableShell,
    isProtectSecrets: () => true
  });
  const snapshots = createSnapshotStore({ pathGuard, getProjectRoot: () => dir });
  let seq = 0;
  const registry = createToolRegistry({
    pathGuard,
    snapshots,
    getProjectRoot: () => dir,
    setProjectAsync: async () => dir,
    isReadOnly: () => readOnly,
    isDisableShell: () => disableShell,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => disabledTools,
    getActiveProfile: () => profileMgr.getActiveProfile(),
    loadPresets: () => ({}),
    nextCallId: () => ++seq,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });

  // 1. Default profile hides dotnet_* tools and rejects direct invocation
  const defNames = new Set(registry.toolList().map(x => x.name));
  assert.equal(defNames.has('execute_command'), true);
  assert.equal(defNames.has('dotnet_build'), false);
  await assert.rejects(
    () => registry.callToolDetailed('dotnet_build', {}),
    /not enabled in the active profile "Default"/i
  );

  // 2. Switch to C# / .NET profile with mock dotnet binary
  profileMgr.saveProfile({
    ...profileMgr.getProfile('csharp'),
    csharpConfig: { dotnetPath: mockDotnet, defaultConfiguration: 'Release', defaultTarget: 'src/App.csproj' }
  });
  profileMgr.activateProfile('csharp');

  const csNames = new Set(registry.toolList().map(x => x.name));
  assert.equal(csNames.has('dotnet_build'), true);
  assert.equal(csNames.has('dotnet_test'), true);
  assert.equal(csNames.has('dotnet_format'), true);
  assert.equal(csNames.has('dotnet_project'), true);
  assert.equal(csNames.has('execute_command'), false, 'C# profile must force general execute_command OFF even when global Shell is ON');

  // Hard runtime rejection on execute_command (direct and via batch) suggests dotnet_*
  await assert.rejects(
    () => registry.callToolDetailed('execute_command', { command: 'echo nope' }),
    /disabled by the active profile "C# \/ \.NET".*dotnet_build/i
  );
  await assert.rejects(
    () => registry.callToolDetailed('batch', { calls: [{ tool: 'execute_command', arguments: { command: 'echo nope' } }] }),
    /disabled by the active profile "C# \/ \.NET"/i
  );

  // 3. OAuth scope enforcement on dotnet_* (requires mcp:shell)
  await assert.rejects(
    () => registry.callToolDetailed('dotnet_build', {}, undefined, 'MCP', '', { scope: 'mcp:read', scopes: new Set(['mcp:read']) }),
    err => err instanceof ScopeError && err.requiredScope === 'mcp:shell'
  );
  assert.equal(
    registry.toolList({ scope: 'mcp:read', scopes: new Set(['mcp:read']) }).some(x => x.name === 'dotnet_build'),
    false
  );

  // 4. Argv construction & end-to-end execution via mock dotnet
  assert.deepEqual(
    registry.buildDotnetArgv('build', { dotnetBin: 'dotnet', relTarget: 'src/App.csproj', configuration: 'Release', noRestore: true, verbosity: 'detailed' }),
    ['dotnet', 'build', 'src/App.csproj', '--nologo', '-c', 'Release', '-v', 'detailed', '--no-restore']
  );
  assert.deepEqual(
    registry.buildDotnetArgv('test', { dotnetBin: 'dotnet', relTarget: 'src/App.csproj', configuration: 'Debug', verbosity: 'minimal', noBuild: true, filter: 'FullyQualifiedName~Unit', blameHangTimeout: '30s' }),
    ['dotnet', 'test', 'src/App.csproj', '--nologo', '-c', 'Debug', '-v', 'minimal', '--no-build', '--filter', 'FullyQualifiedName~Unit', '--blame-hang-timeout', '30s']
  );
  assert.deepEqual(
    registry.buildDotnetArgv('format', { dotnetBin: 'dotnet', relTarget: 'src/App.csproj', verifyNoChanges: true, severity: 'warn', include: ['src/Program.cs'] }),
    ['dotnet', 'format', 'src/App.csproj', '--verify-no-changes', '--severity', 'warn', '--include', 'src/Program.cs']
  );
  assert.deepEqual(
    registry.buildDotnetArgv('project', { dotnetBin: 'dotnet', action: 'list_packages', relTarget: 'src/App.csproj', outdated: true }),
    ['dotnet', 'list', 'src/App.csproj', 'package', '--outdated']
  );
  assert.deepEqual(
    registry.buildDotnetArgv('project', { dotnetBin: 'dotnet', action: 'info' }),
    ['dotnet', '--info']
  );

  const buildRes = await registry.callToolDetailed('dotnet_build', { no_restore: true });
  assert.equal(buildRes.isError, false);
  assert.match(buildRes.text, /MOCK_DOTNET_ARGS:\["build","src\/App\.csproj","--nologo","-c","Release","-v","minimal","--no-restore"\]/);

  const testRes = await registry.callToolDetailed('dotnet_test', { filter: 'Category=Fast', blame_hang_timeout: '15s', no_build: true });
  assert.equal(testRes.isError, false);
  assert.match(testRes.text, /"--filter","Category=Fast","--blame-hang-timeout","15s"/);

  const fmtRes = await registry.callToolDetailed('dotnet_format', { verify_no_changes: true, severity: 'error', include: ['src/Program.cs'] });
  assert.equal(fmtRes.isError, false);
  assert.match(fmtRes.text, /"--verify-no-changes","--severity","error","--include","src\/Program\.cs"/);

  const infoRes = await registry.callToolDetailed('dotnet_project', { action: 'info' });
  assert.equal(infoRes.isError, false);
  assert.match(infoRes.text, /MOCK_DOTNET_ARGS:\["--info"\]/);

  // 5. Security & input validation guards on dotnet_*
  await assert.rejects(
    () => registry.callToolDetailed('dotnet_build', { target: '../outside.csproj' }),
    /outside/i
  );
  await assert.rejects(
    () => registry.callToolDetailed('dotnet_build', { target: '-p:PreBuildEvent=evil' }),
    /must not start with "-"/i
  );
  await assert.rejects(
    () => registry.callToolDetailed('dotnet_project', { action: 'clean', outdated: true }),
    /outdated is only supported/i
  );

  // Missing absolute dotnetPath produces actionable error
  profileMgr.saveProfile({
    ...profileMgr.getProfile('csharp'),
    csharpConfig: { dotnetPath: path.join(tmpHome, 'does-not-exist-dotnet.exe'), defaultConfiguration: 'Debug', defaultTarget: '' }
  });
  await assert.rejects(
    () => registry.callToolDetailed('dotnet_build', {}),
    /dotnet executable not found.*verify dotnetPath/i
  );

  // 6. Global Read-Only & Profile Read-Only precedence (always fails closed)
  readOnly = true;
  assert.equal(registry.toolList().some(x => x.name === 'dotnet_build'), false);
  await assert.rejects(
    () => registry.callToolDetailed('dotnet_build', {}),
    /read-only/i
  );
  readOnly = false;

  // Profile force_read_only blocks writes even when global readOnly is false
  profileMgr.saveProfile({
    id: 'strict-ro',
    name: 'Strict RO',
    kind: 'custom',
    shellPolicy: 'inherit',
    readOnlyOverride: 'force_read_only',
    toolPolicy: { mode: 'allowlist', tools: ['read_file', 'write_file'] }
  });
  profileMgr.activateProfile('strict-ro');
  const roList = new Set(registry.toolList().map(x => x.name));
  assert.equal(roList.has('read_file'), true);
  assert.equal(roList.has('write_file'), false);
  assert.equal(roList.has('search_files'), false);
  await assert.rejects(
    () => registry.callToolDetailed('write_file', { path: 'x.txt', content: 'nope' }),
    /enforces Read-Only mode/i
  );
  await assert.rejects(
    () => registry.callToolDetailed('search_files', { query: 'hi' }),
    /not enabled in the active profile "Strict RO"/i
  );

  // Global DISABLE_SHELL=true cannot be bypassed by a profile with shellPolicy: 'inherit'
  disableShell = true;
  profileMgr.activateProfile('default');
  assert.equal(registry.toolList().some(x => x.name === 'execute_command'), false);

  // 7. Phase E: profile-aware run-and-fix MCP prompt
  profileMgr.activateProfile('csharp');
  const csharpPrompt = await registry.getPrompt('run-and-fix');
  assert.match(csharpPrompt.messages[0].content.text, /dotnet_test/);
  assert.match(csharpPrompt.messages[0].content.text, /dotnet_build/);

  profileMgr.activateProfile('cli-sandbox');
  const cliPrompt = await registry.getPrompt('run-and-fix');
  assert.match(cliPrompt.messages[0].content.text, /available_paths/);
  assert.match(cliPrompt.messages[0].content.text, /\bexecute\b/);

  profileMgr.activateProfile('default');
  const defPrompt = await registry.getPrompt('run-and-fix');
  assert.match(defPrompt.messages[0].content.text, /execute_command/);
});

test('Phase 3: live server /api/profiles/* routes, MCP initialize instructions, tools/list gating, and project auto-switch', async (t) => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-prof-http-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-prof-http-b-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-prof-http-home-'));
  const port = await getFreePort();
  const baseUrl = ['http:', '', `${LOOPBACK}:${port}`].join('/');
  const masterToken = 'profiles_test_master_token_1234567890';

  const child = spawn(process.execPath, [
    path.join(__dirname, '..', 'server', 'index.js'),
    dirA,
    '--port', String(port),
    '--token', masterToken,
    '--enable-shell',
    '--no-tunnel'
  ], {
    env: { ...process.env, EASY_MCP_HOME: home },
    stdio: 'ignore'
  });

  t.after(async () => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await Promise.race([exited, new Promise((r) => setTimeout(r, 500))]);
      }
    } catch {}
    for (const p of [dirA, dirB, home]) {
      try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
    }
  });

  const html = await waitForServer(baseUrl);
  const adminMatch = html.match(/<meta name="easy-mcp-admin" content="([^"]+)">/);
  assert.ok(adminMatch, 'Expected admin meta token');
  const adminSecret = adminMatch[1];

  const api = async (method, p, body) => {
    const r = await fetch(`${baseUrl}${p}`, {
      method,
      headers: {
        'X-Easy-Mcp-Admin': adminSecret,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: r.status, json: await r.json() };
  };

  const rpc = async (msg) => {
    const r = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${masterToken}`
      },
      body: JSON.stringify(msg)
    });
    return r.json();
  };

  // GET /api/profiles lists 6 built-ins (default, csharp, rust, node, python, cli-sandbox)
  const listRes = await api('GET', '/api/profiles');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.activeProfileId, 'default');
  assert.equal(listRes.json.profilesList.length, 6);
  assert.deepEqual(listRes.json.profilesList.map(p => p.id), ['default', 'csharp', 'rust', 'node', 'python', 'cli-sandbox']);
  assert.ok(listRes.json.profilesList.every(p => p.builtIn === true && p.modified === false));

  // Activate C# / .NET profile and pin to dirA
  const actRes = await api('POST', '/api/profiles/activate', { id: 'csharp', pinToProject: true });
  assert.equal(actRes.status, 200);
  assert.equal(actRes.json.summary.activeProfileId, 'csharp');
  assert.equal(actRes.json.summary.activeProfileShellDisabled, true);

  // MCP initialize instructions announce C# / .NET profile and dotnet_* tools, and report v2.7.0
  const initRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } } });
  assert.equal(initRes.result.serverInfo.version, '2.7.1');
  assert.match(initRes.result.instructions, /Active profile: C# \/ \.NET/);
  assert.match(initRes.result.instructions, /dotnet_build/);

  // MCP tools/list exposes dotnet_build and hides execute_command
  const tlRes = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = new Set(tlRes.result.tools.map(x => x.name));
  assert.equal(names.has('dotnet_build'), true);
  assert.equal(names.has('execute_command'), false);

  // Direct /call rejects execute_command under C# profile
  const blockedCall = await fetch(`${baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${masterToken}` },
    body: JSON.stringify({ name: 'execute_command', arguments: { command: 'echo blocked' } })
  });
  assert.equal(blockedCall.status, 400);
  const blockedBody = await blockedCall.json();
  assert.match(blockedBody.error, /disabled by the active profile/i);

  // Built-in delete rejected with 400
  const delBuiltIn = await api('POST', '/api/profiles/delete', { id: 'csharp' });
  assert.equal(delBuiltIn.status, 400);

  // Create custom profile, pin to dirB, enable auto-switch, switch project -> profile auto-switches!
  const saveRes = await api('POST', '/api/profiles/save', {
    profile: { id: 'minimal', name: 'Minimal', kind: 'custom', shellPolicy: 'disabled', readOnlyOverride: 'inherit', toolPolicy: { mode: 'allowlist', tools: ['read_file'] } }
  });
  assert.equal(saveRes.status, 200);

  await api('POST', '/api/profiles/project-binding', { autoSwitchByProject: true });
  await api('POST', '/api/set-project', { path: dirB });
  await api('POST', '/api/profiles/activate', { id: 'minimal', pinToProject: true });

  // Switch back to dirA -> should auto-switch back to csharp!
  const swBack = await api('POST', '/api/set-project', { path: dirA });
  assert.equal(swBack.status, 200);
  const dashAfter = await api('GET', '/api/dashboard');
  assert.equal(dashAfter.json.version, '2.7.1');
  assert.equal(dashAfter.json.profilesSummary.activeProfileId, 'csharp');

  // Reset built-in & delete custom profile
  const rstRes = await api('POST', '/api/profiles/reset', { id: 'csharp' });
  assert.equal(rstRes.status, 200);
  const delCustom = await api('POST', '/api/profiles/delete', { id: 'minimal' });
  assert.equal(delCustom.status, 200);
});

test('Structured ecosystem profiles (Rust, Node.js, Python): argv builders, tool gating, package.json allowlist, and run-and-fix hints', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-eco-home-'));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-eco-proj-'));
  t.after(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({
    name: 'eco-demo',
    scripts: { hello: 'node -e "console.log(123)"', test: 'node --test' }
  }, null, 2));

  const mgr = createProfileManager({ easyMcpHome: tmpHome });
  const guard = createPathGuard({
    getProjectRoot: () => projDir,
    isSkipJail: () => false,
    isDisableShell: () => false,
    isProtectSecrets: () => true
  });
  const snaps = createSnapshotStore({ pathGuard: guard, getProjectRoot: () => projDir });
  let seq = 0;
  const reg = createToolRegistry({
    pathGuard: guard,
    snapshots: snaps,
    getProjectRoot: () => projDir,
    setProjectAsync: async () => projDir,
    isReadOnly: () => false,
    isDisableShell: () => false,
    isSkipJail: () => false,
    isProtectSecrets: () => true,
    getDisabledTools: () => new Set(),
    getActiveProfile: () => mgr.getActiveProfile(),
    loadPresets: () => ({}),
    nextCallId: () => ++seq,
    onCallStarted: () => {},
    onCallCompleted: () => {}
  });

  // 1) Rust / Cargo profile gating, argv builders, and prompt hint
  mgr.activateProfile('rust');
  const rustNames = new Set(reg.toolList().map(x => x.name));
  assert.equal(rustNames.has('cargo_check'), true);
  assert.equal(rustNames.has('cargo_build'), true);
  assert.equal(rustNames.has('cargo_test'), true);
  assert.equal(rustNames.has('cargo_lint'), true);
  assert.equal(rustNames.has('dotnet_build'), false);
  assert.equal(rustNames.has('execute_command'), false);
  assert.deepEqual(
    reg.buildCargoArgv('check', { cargoBin: 'cargo', relManifest: 'Cargo.toml', package: 'app', release: true, allTargets: true, features: ['serde'] }),
    ['cargo', 'check', '--manifest-path', 'Cargo.toml', '-p', 'app', '--release', '--all-targets', '--features', 'serde']
  );
  assert.deepEqual(
    reg.buildCargoArgv('lint', { cargoBin: 'cargo', action: 'clippy', denyWarnings: true }),
    ['cargo', 'clippy', '--', '-D', 'warnings']
  );
  const rustPrompt = await reg.getPrompt('run-and-fix');
  assert.match(rustPrompt.messages[0].content.text, /cargo_test/);

  // 2) Node.js / TS profile gating, package.json script allowlist, argv builders, and prompt hint
  mgr.activateProfile('node');
  const nodeNames = new Set(reg.toolList().map(x => x.name));
  assert.equal(nodeNames.has('node_script'), true);
  assert.equal(nodeNames.has('node_test'), true);
  assert.equal(nodeNames.has('node_typecheck'), true);
  assert.equal(nodeNames.has('cargo_check'), false);
  assert.equal(nodeNames.has('execute_command'), false);

  const listScripts = await reg.callToolDetailed('node_script', { list_only: true }, 's1', 'test', '');
  assert.equal(listScripts.isError, false);
  assert.match(listScripts.text, /hello:/);

  await assert.rejects(
    () => reg.callToolDetailed('node_script', { script: 'rm_rf_nope' }, 's1', 'test', ''),
    /not defined in package\.json/i
  );

  assert.deepEqual(
    reg.buildNodeArgv('script', { pm: 'pnpm', pmBin: 'pnpm', script: 'build', extraArgs: ['--watch'] }),
    ['pnpm', 'run', 'build', '--', '--watch']
  );
  assert.deepEqual(
    reg.buildNodeArgv('typecheck', { pm: 'npm', pmBin: 'npm', relProject: 'tsconfig.json' }),
    ['npm', 'exec', '--', 'tsc', '--noEmit', '-p', 'tsconfig.json']
  );
  const nodePrompt = await reg.getPrompt('run-and-fix');
  assert.match(nodePrompt.messages[0].content.text, /node_test/);

  // 3) Python profile gating, argv builders, and prompt hint
  mgr.activateProfile('python');
  const pyNames = new Set(reg.toolList().map(x => x.name));
  assert.equal(pyNames.has('python_test'), true);
  assert.equal(pyNames.has('python_lint'), true);
  assert.equal(pyNames.has('python_typecheck'), true);
  assert.equal(pyNames.has('node_script'), false);
  assert.equal(pyNames.has('execute_command'), false);
  assert.deepEqual(
    reg.buildPythonArgv('test', { pythonBin: 'python', paths: ['tests'], kExpr: 'auth', verbose: true, maxfail: 2 }),
    ['python', '-m', 'pytest', '-v', '-k', 'auth', '--maxfail=2', 'tests']
  );
  assert.deepEqual(
    reg.buildPythonArgv('lint', { pythonBin: 'python', action: 'format_check', paths: ['src'] }),
    ['python', '-m', 'ruff', 'format', '--check', 'src']
  );
  assert.deepEqual(
    reg.buildPythonArgv('typecheck', { pythonBin: 'python', tool: 'mypy', paths: ['src'] }),
    ['python', '-m', 'mypy', 'src']
  );
  const pyPrompt = await reg.getPrompt('run-and-fix');
  assert.match(pyPrompt.messages[0].content.text, /python_test/);
});
