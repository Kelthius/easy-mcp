'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const {
  createPathGuard,
  parseIgnorePatterns,
  matchIgnoreRules,
  getClientRateKey,
  createRateLimiter,
  nativeRealpathSync,
  realpathOrAncestor,
  resolveCanonicalPath,
  isOutsideRoot
} = require('../server/security');
const { createProfileManager } = require('../server/profiles');
const {
  createEphemeralTokenStore,
  createAuditLogger,
  requiresApprovalForCall,
  createApprovalGate,
  createTunnelIdleWatchdog
} = require('../server/hardening');

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function startServer(t, { workDir, extraArgs = [], extraEnv = {} } = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-hard-home-'));
  const projDir = workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-hard-work-'));
  const port = await getFreePort();
  const masterToken = 'hardened_master_token_secret_123456';
  const serverEntry = path.resolve(__dirname, '..', 'server', 'index.js');

  const child = spawn(process.execPath, [serverEntry, projDir, '--port', String(port), '--no-tunnel', ...extraArgs], {
    env: {
      ...process.env,
      EASY_MCP_HOME: homeDir,
      EASY_MCP_PORT: String(port),
      EASY_MCP_TOKEN: masterToken,
      EASY_MCP_TOKEN_EXPLICIT: '1',
      EASY_MCP_TUNNEL: 'none',
      ...extraEnv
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
    if (!workDir) {
      try { fs.rmSync(projDir, { recursive: true, force: true }); } catch {}
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let html = '';
  let headers = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/`);
      if (r.ok) {
        headers = r.headers;
        html = await r.text();
        break;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  const adminSecret = html.match(/<meta name="easy-mcp-admin" content="([^"]+)">/)?.[1];
  assert.ok(adminSecret, 'Dashboard should expose admin secret on loopback');
  return { baseUrl, homeDir, projDir, masterToken, adminSecret, html, headers };
}

test('canonical path helpers agree on project roots (Windows 8.3 short-path regression)', (t) => {
  // Regression: on Windows CI, os.tmpdir() can be an 8.3 short path
  // (C:\Users\RUNNER~1\...). realpathOrAncestor() used fs.realpathSync
  // (keeps RUNNER~1) while resolveCanonicalPath() used realpathSync.native
  // (expands to runneradmin), so isOutsideRoot() falsely rejected every
  // in-jail tmp file. Both helpers must now produce identical roots.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-canon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');

  const rootA = realpathOrAncestor(dir);
  const rootB = resolveCanonicalPath(dir);
  assert.equal(rootB, rootA);
  assert.equal(nativeRealpathSync(dir), rootA);
  assert.equal(isOutsideRoot(rootA, rootB), false);

  const fileAbs = path.join(dir, 'a.txt');
  assert.equal(resolveCanonicalPath(fileAbs), nativeRealpathSync(fileAbs));
  assert.equal(isOutsideRoot(rootA, resolveCanonicalPath(fileAbs)), false);

  // Non-existent nested path: ancestor resolution must still stay in-jail.
  const nested = path.join(dir, 'not-yet', 'deep.txt');
  assert.equal(isOutsideRoot(rootA, resolveCanonicalPath(nested)), false);

  // Guard-level check: resolving an in-root file must not throw.
  const guard = createPathGuard({
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => true
  });
  assert.doesNotThrow(() => guard.resolveInProject('a.txt'));
});

test('hardening unit: .easy-mcpignore rules, tunnel-aware rate keys, bare interpreter guard, and idle watchdog', (t) => {
  // 1. .easy-mcpignore parsing & matching
  const rules = parseIgnorePatterns('# comment\n\nservice-account.json\n*.tfstate\nprivate_vault/\n/root-only.txt\n');
  assert.equal(matchIgnoreRules('service-account.json', rules), true);
  assert.equal(matchIgnoreRules('config/service-account.json', rules), true);
  assert.equal(matchIgnoreRules('infra/prod.tfstate', rules), true);
  assert.equal(matchIgnoreRules('private_vault/keys.txt', rules), true);
  assert.equal(matchIgnoreRules('root-only.txt', rules), true);
  assert.equal(matchIgnoreRules('sub/root-only.txt', rules), false);
  assert.equal(matchIgnoreRules('src/index.js', rules), false);

  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-ignore-'));
  t.after(() => fs.rmSync(tmpProj, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmpProj, '.easy-mcpignore'), 'secrets.yaml\n*.sqlite\nvault/\n');
  fs.mkdirSync(path.join(tmpProj, 'vault'), { recursive: true });
  fs.writeFileSync(path.join(tmpProj, 'secrets.yaml'), 'api_key: 123\n');
  fs.writeFileSync(path.join(tmpProj, 'vault', 'creds.txt'), 'secret\n');
  fs.writeFileSync(path.join(tmpProj, 'readme.txt'), 'ok\n');

  const guard = createPathGuard({
    getProjectRoot: () => tmpProj,
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => true
  });
  assert.equal(guard.isSensitivePath(path.join(tmpProj, 'secrets.yaml')), true);
  assert.equal(guard.isSensitivePath(path.join(tmpProj, 'vault', 'creds.txt')), true);
  assert.equal(guard.isSensitivePath(path.join(tmpProj, 'readme.txt')), false);
  assert.equal(guard.getProjectIgnoreSummary().count, 3);

  // 2. Tunnel-mode-aware getClientRateKey resists spoofed headers
  const fakeReq = {
    headers: {
      'cf-connecting-ip': '198.51.100.1',
      'tailscale-user-login': 'spoofed@example.com',
      'x-forwarded-for': '203.0.113.9, 198.51.100.42'
    },
    socket: { remoteAddress: '127.0.0.1' }
  };
  assert.equal(getClientRateKey(fakeReq, { tunnelMode: 'none' }), 'ip:127.0.0.1');
  assert.equal(getClientRateKey(fakeReq, { tunnelMode: 'funnel' }), 'xff:198.51.100.42');
  assert.equal(getClientRateKey(fakeReq, { tunnelMode: 'cloudflare' }), 'cf:198.51.100.1');

  // 3. Rate limiter checkKeyOnly separates per-key and global buckets
  const lim = createRateLimiter({ windowMs: 60000, maxPerKey: 10, maxGlobal: 3 });
  lim.record('scanner1');
  lim.record('scanner2');
  lim.record('scanner3');
  assert.equal(lim.check('legit').allowed, false);
  assert.equal(lim.checkKeyOnly('legit').allowed, true);

  // 4. Bare scripting interpreters blocked unless defaultArgs pins a script or allowShellBinary=true
  const profHome = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-prof-'));
  t.after(() => fs.rmSync(profHome, { recursive: true, force: true }));
  const pm = createProfileManager({ easyMcpHome: profHome, projectKeyOf: (p) => p });
  assert.throws(() => pm.saveProfile({
    id: 'bad-python',
    name: 'Bad Python',
    kind: 'cli_restricted',
    cliTools: [{ identifier: 'py', executablePath: process.platform === 'win32' ? 'C:\\Python312\\python.exe' : '/usr/bin/python3', defaultArgs: [] }]
  }), /unrestricted scripting interpreter/i);
  assert.throws(() => pm.saveProfile({
    id: 'bad-node-eval',
    name: 'Bad Node Eval',
    kind: 'cli_restricted',
    cliTools: [{ identifier: 'nd', executablePath: process.execPath, defaultArgs: ['-e'] }]
  }), /unrestricted scripting interpreter/i);
  assert.throws(() => pm.saveProfile({
    id: 'bad-busybox',
    name: 'Bad Busybox',
    kind: 'cli_restricted',
    cliTools: [{ identifier: 'bb', executablePath: process.platform === 'win32' ? 'C:\\tools\\busybox' : '/bin/busybox', defaultArgs: [] }]
  }), /shell interpreter/i);
  // Pinned script in defaultArgs is allowed
  const okProf = pm.saveProfile({
    id: 'pinned-script',
    name: 'Pinned Script',
    kind: 'cli_restricted',
    cliTools: [{ identifier: 'mycli', executablePath: process.execPath, defaultArgs: [path.resolve(__dirname, 'hardening.test.js')] }]
  });
  assert.equal(okProf.profile.cliTools.length, 1);

  // 5. Tunnel idle watchdog
  let stoppedCount = 0;
  let mode = 'cloudflare';
  let idleMins = 30;
  const now = 1_000_000_000;
  const wd = createTunnelIdleWatchdog({
    getTunnelMode: () => mode,
    stopTunnel: () => { stoppedCount++; mode = 'none'; },
    getIdleMinutes: () => idleMins,
    getLastActivityTs: () => now - (31 * 60000)
  });
  assert.equal(wd.checkOnce(now), true);
  assert.equal(stoppedCount, 1);
  assert.equal(wd.checkOnce(now), false); // already stopped

  // 6. Ephemeral token store unit
  const eph = createEphemeralTokenStore();
  const minted = eph.create({ label: 'Unit', scope: 'mcp:read', ttlMinutes: 10 });
  assert.ok(minted.token.startsWith('emcp_et_'));
  assert.equal(eph.verify(minted.token).scope, 'mcp:read');
  assert.equal(eph.revoke(minted.meta.id), true);
  assert.equal(eph.verify(minted.token), null);

  // 7. Approval classification
  assert.equal(requiresApprovalForCall('read_file', { path: 'a.js' }), false);
  assert.equal(requiresApprovalForCall('write_file', { path: 'a.js' }), true);
  assert.equal(requiresApprovalForCall('fetch_url', { url: 'https://example.com' }), true);
  assert.equal(requiresApprovalForCall('batch', { calls: [{ tool: 'read_file' }] }), false);
  assert.equal(requiresApprovalForCall('batch', { calls: [{ tool: 'read_file' }, { tool: 'edit_file' }] }), true);
});

test('live server hardening: strict CSP, zero Google Fonts, query-token disabled by default, args/error redaction, ephemeral tokens, .easy-mcpignore, audit log, and interactive approval gate', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-hard-live-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workDir, 'hello.txt'), 'hello world\n');
  fs.writeFileSync(path.join(workDir, 'service-account.json'), '{"private_key":"TOP_SECRET"}\n');
  fs.writeFileSync(path.join(workDir, '.easy-mcpignore'), 'service-account.json\n');

  const srv = await startServer(t, { workDir });

  // 1. Strict CSP & zero Google Fonts in dashboard HTML
  const csp = srv.headers.get('content-security-policy') || '';
  assert.match(csp, /script-src-elem 'self'/);
  // The dashboard still uses ~100 inline on*="" handlers; without this the
  // default-src fallback blocks every button in real browsers.
  assert.match(csp, /script-src-attr 'unsafe-inline'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(srv.html, /fonts\.googleapis\.com|fonts\.gstatic\.com/);

  // 2. ?token= query auth rejected by default; Authorization Bearer works
  const qRes = await fetch(`${srv.baseUrl}/call?token=${encodeURIComponent(srv.masterToken)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'read_file', arguments: { path: 'hello.txt' } })
  });
  assert.equal(qRes.status, 401);

  const hRes = await fetch(`${srv.baseUrl}/call`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.masterToken}`
    },
    body: JSON.stringify({ name: 'read_file', arguments: { path: 'hello.txt' } })
  });
  assert.equal(hRes.status, 200);
  const hJson = await hRes.json();
  assert.match(hJson.result, /hello world/);

  // 3. .easy-mcpignore blocks read_file on service-account.json
  const secRes = await fetch(`${srv.baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${srv.masterToken}` },
    body: JSON.stringify({ name: 'read_file', arguments: { path: 'service-account.json' } })
  });
  assert.equal(secRes.status, 400);
  const secJson = await secRes.json();
  assert.match(secJson.error, /Secret Guard/i);

  // 4. Unauthenticated brute-force in --no-tunnel mode ignores spoofed X-Forwarded-For (same local key)
  //    and locks out invalid guesses on the per-key bucket after 20 failures.
  //    (Global-vs-per-key DoS isolation for distinct remote clients is also verified in the unit test above.)
  let saw429 = false;
  for (let i = 0; i < 22; i++) {
    const r = await fetch(`${srv.baseUrl}/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': `203.0.113.${i + 1}`,
        Authorization: 'Bearer invalid_token_guess'
      },
      body: JSON.stringify({ name: 'read_file', arguments: { path: 'hello.txt' } })
    });
    if (r.status === 429) { saw429 = true; break; }
  }
  assert.equal(saw429, true, 'Spoofed X-Forwarded-For must not bypass per-key rate limiting in --no-tunnel mode');

  // Start a clean server instance for the remaining functional hardening checks
  const srv2 = await startServer(t, { workDir });

  // 5. Scoped Ephemeral Token (mcp:read)
  const mintRes = await fetch(`${srv2.baseUrl}/api/ephemeral-tokens/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': srv2.adminSecret },
    body: JSON.stringify({ label: 'Review Session', scope: 'mcp:read', ttlMinutes: 30 })
  });
  assert.equal(mintRes.status, 201);
  const minted = await mintRes.json();
  assert.ok(minted.token.startsWith('emcp_et_'));

  const ephRead = await fetch(`${srv2.baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minted.token}` },
    body: JSON.stringify({ name: 'read_file', arguments: { path: 'hello.txt' } })
  });
  assert.equal(ephRead.status, 200);

  const ephWrite = await fetch(`${srv2.baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minted.token}` },
    body: JSON.stringify({ name: 'write_file', arguments: { path: 'nope.txt', content: 'blocked' } })
  });
  assert.equal(ephWrite.status, 403);

  // Revoke ephemeral token -> 401 immediately
  const revRes = await fetch(`${srv2.baseUrl}/api/ephemeral-tokens/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': srv2.adminSecret },
    body: JSON.stringify({ id: minted.meta.id })
  });
  assert.equal(revRes.status, 200);

  const ephAfterRevoke = await fetch(`${srv2.baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minted.token}` },
    body: JSON.stringify({ name: 'read_file', arguments: { path: 'hello.txt' } })
  });
  assert.equal(ephAfterRevoke.status, 401);

  // 6. Enable auditLogEnabled + confirmWrites via /api/settings
  const setRes = await fetch(`${srv2.baseUrl}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': srv2.adminSecret },
    body: JSON.stringify({ auditLogEnabled: true, confirmWrites: true, tunnelIdleMinutes: 45 })
  });
  assert.equal(setRes.status, 200);
  const setJson = await setRes.json();
  assert.equal(setJson.auditLogEnabled, true);
  assert.equal(setJson.confirmWrites, true);
  assert.equal(setJson.tunnelIdleMinutes, 45);

  // 7. Interactive approval gate: deny write_file, then approve write_file (and check secret redaction in fullArgs!)
  const denyCallPromise = fetch(`${srv2.baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${srv2.masterToken}` },
    body: JSON.stringify({ name: 'write_file', arguments: { path: 'denied.txt', content: `leak=${srv2.masterToken}` } })
  });
  let pendingId = '';
  for (let i = 0; i < 30; i++) {
    const dash = await (await fetch(`${srv2.baseUrl}/api/dashboard`, { headers: { 'X-Easy-Mcp-Admin': srv2.adminSecret } })).json();
    if (dash.pendingToolApprovals && dash.pendingToolApprovals.length > 0) {
      pendingId = dash.pendingToolApprovals[0].id;
      assert.doesNotMatch(dash.pendingToolApprovals[0].argsPreview, new RegExp(srv2.masterToken));
      break;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(pendingId, 'Expected pending tool approval in dashboard');
  await fetch(`${srv2.baseUrl}/api/approvals/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': srv2.adminSecret },
    body: JSON.stringify({ id: pendingId, decision: 'deny' })
  });
  const denyResp = await denyCallPromise;
  assert.equal(denyResp.status, 403);
  assert.equal(fs.existsSync(path.join(workDir, 'denied.txt')), false);

  // Check call-details redacts masterToken in fullArgs!
  const dashAfterDeny = await (await fetch(`${srv2.baseUrl}/api/dashboard`, { headers: { 'X-Easy-Mcp-Admin': srv2.adminSecret } })).json();
  const deniedCall = dashAfterDeny.recentCalls.find(c => c.tool === 'write_file');
  assert.ok(deniedCall);
  const details = await (await fetch(`${srv2.baseUrl}/api/call-details?id=${deniedCall.id}`, { headers: { 'X-Easy-Mcp-Admin': srv2.adminSecret } })).json();
  assert.doesNotMatch(details.args, new RegExp(srv2.masterToken));
  assert.match(details.args, /<redacted>/);

  // Now approve a write_file
  const approveCallPromise = fetch(`${srv2.baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${srv2.masterToken}` },
    body: JSON.stringify({ name: 'write_file', arguments: { path: 'approved.txt', content: 'approved content' } })
  });
  let approveId = '';
  for (let i = 0; i < 30; i++) {
    const dash = await (await fetch(`${srv2.baseUrl}/api/dashboard`, { headers: { 'X-Easy-Mcp-Admin': srv2.adminSecret } })).json();
    if (dash.pendingToolApprovals && dash.pendingToolApprovals.length > 0) {
      approveId = dash.pendingToolApprovals[0].id;
      break;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(approveId);
  await fetch(`${srv2.baseUrl}/api/approvals/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': srv2.adminSecret },
    body: JSON.stringify({ id: approveId, decision: 'approve' })
  });
  const approveResp = await approveCallPromise;
  assert.equal(approveResp.status, 200);
  assert.equal(fs.readFileSync(path.join(workDir, 'approved.txt'), 'utf8'), 'approved content');

  // 8. Verify JSONL audit log was written and contains no raw secret
  const auditPath = path.join(srv2.homeDir, 'audit.jsonl');
  assert.equal(fs.existsSync(auditPath), true);
  const auditRaw = fs.readFileSync(auditPath, 'utf8');
  assert.doesNotMatch(auditRaw, new RegExp(srv2.masterToken));
  const auditLines = auditRaw.trim().split('\n').map(l => JSON.parse(l));
  assert.ok(auditLines.some(l => l.tool === 'write_file' && l.ok === true));
  assert.ok(auditLines.some(l => l.tool === 'write_file' && l.ok === false));
});

test('live server: AI tools cannot create, edit, move, or delete .easy-mcpignore (Secret Guard self-disable regression)', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-hard-ignore-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const ignorePath = path.join(workDir, '.easy-mcpignore');
  const rules = 'private/\n';
  fs.mkdirSync(path.join(workDir, 'private'));
  fs.writeFileSync(path.join(workDir, 'private', 'notes.txt'), 'classified\n');
  fs.writeFileSync(path.join(workDir, 'other.txt'), 'other\n');
  fs.writeFileSync(ignorePath, rules);

  const srv = await startServer(t, { workDir });
  const call = async (name, args) => {
    const r = await fetch(`${srv.baseUrl}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${srv.masterToken}` },
      body: JSON.stringify({ name, arguments: args })
    });
    return JSON.stringify(await r.json());
  };
  const guarded = /\.easy-mcpignore.{0,40}can only be changed by the user/;

  const attempts = [
    ['write_file', { path: '.easy-mcpignore', content: '' }],
    ['write_files', { files: [{ path: '.easy-mcpignore', content: '' }] }],
    ['edit_file', { path: '.easy-mcpignore', old_text: 'private/', new_text: 'nothing/' }],
    ['edit_files', { edits: [{ path: '.easy-mcpignore', old_text: 'private/', new_text: 'nothing/' }] }],
    ['delete_file', { path: '.easy-mcpignore' }],
    ['move_file', { from: '.easy-mcpignore', to: 'old-rules.txt' }],
    ['move_file', { from: 'other.txt', to: '.easy-mcpignore' }],
    ['batch', { calls: [{ tool: 'edit_file', arguments: { path: '.easy-mcpignore', old_text: 'private/', new_text: 'nothing/' } }] }]
  ];
  // Case variants address the same file on default Windows/macOS filesystems.
  if (process.platform === 'win32' || process.platform === 'darwin') {
    attempts.push(['write_file', { path: '.EASY-MCPIGNORE', content: '' }]);
  }
  for (const [name, args] of attempts) {
    assert.match(await call(name, args), guarded, `${name} ${JSON.stringify(args)} must be refused`);
    assert.equal(fs.readFileSync(ignorePath, 'utf8'), rules, `${name} must leave the rules untouched`);
  }
  assert.match(await call('read_file', { path: 'private/notes.txt' }), /Secret Guard/);

  // The AI may still read the rules, and the user's own edits still hot-reload.
  assert.match(await call('read_file', { path: '.easy-mcpignore' }), /private\//);
  fs.writeFileSync(ignorePath, '# cleared by the user\n');
  assert.match(await call('read_file', { path: 'private/notes.txt' }), /classified/);

  // With no rules file present, the AI cannot plant one either.
  fs.unlinkSync(ignorePath);
  assert.match(await call('write_file', { path: '.easy-mcpignore', content: '*\n' }), guarded);
  assert.equal(fs.existsSync(ignorePath), false);
});

test('guard config check follows a symlinked .easy-mcpignore to its real target', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-hard-ignore-link-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'rules.txt'), 'private/\n');
  try {
    fs.symlinkSync(path.join(dir, 'rules.txt'), path.join(dir, '.easy-mcpignore'), 'file');
  } catch (err) {
    if (err.code === 'EPERM') return t.skip('symlinks need elevated rights on this machine');
    throw err;
  }
  const guard = createPathGuard({
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => true
  });
  assert.throws(() => guard.assertNotGuardConfig(guard.resolveInProject('rules.txt')), /can only be changed by the user/);
  assert.doesNotThrow(() => guard.assertNotGuardConfig(guard.resolveInProject('other.txt')));
});
