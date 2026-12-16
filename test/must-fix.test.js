'use strict';

// Regressions for five confirmed failures: silent approval truncation, a regex that
// froze the server, edits that corrupted non-UTF-8 files, `.easy-mcpignore` files that
// silently stopped protecting, and approval requests missed in a background tab.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const { createPathGuard } = require('../server/security');
const { createApprovalGate, describeArguments } = require('../server/hardening');
const { globToRegExp, extractFileOutline } = require('../server/tools/shared/fs-helpers');
const ui = require('../dashboard/app.js');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-mustfix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  return dir;
}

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

async function startServer(t, extraArgs = []) {
  const home = tmpDir(t);
  const proj = tmpDir(t);
  const port = await getFreePort();
  const token = 'must_fix_master_token_secret_123456';
  const child = spawn(process.execPath, [path.resolve(__dirname, '..', 'server', 'index.js'), proj, '--port', String(port), '--no-tunnel', ...extraArgs], {
    env: { ...process.env, EASY_MCP_HOME: home, EASY_MCP_PORT: String(port), EASY_MCP_TOKEN: token, EASY_MCP_TOKEN_EXPLICIT: '1', EASY_MCP_TUNNEL: 'none' },
    stdio: 'ignore'
  });
  t.after(() => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGKILL');
  }));
  const base = `http://127.0.0.1:${port}`;
  let admin = '';
  for (let i = 0; i < 100 && !admin; i++) {
    try { admin = (await (await fetch(base + '/')).text()).match(/easy-mcp-admin" content="([^"]+)"/)?.[1] || ''; }
    catch { await new Promise(r => setTimeout(r, 80)); }
  }
  assert.ok(admin, 'server started');
  const call = async (name, args) => {
    const r = await fetch(base + '/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name, arguments: args })
    });
    return { status: r.status, text: await r.text() };
  };
  const api = (p, body) => fetch(base + p, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': admin },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { base, proj, token, call, api };
}

// --- 1. Approval window ----------------------------------------------------

test('approval: every argument is described in full, with hidden characters made visible', () => {
  const tail = 'x'.repeat(5000) + '\nHIDDEN_PAYLOAD';
  const { sections, chars } = describeArguments({ content: tail, path: 'a/b.txt', edits: [{ new_text: 'p‮q' }] }, s => s);
  const by = Object.fromEntries(sections.map(s => [s.name, s.text]));
  assert.equal(by.content, tail);
  assert.equal(by.path, 'a/b.txt');
  assert.equal(by['edits[0].new_text'], 'p⟨U+202E⟩q');
  assert.equal(sections[0].name, 'path', 'short fields come first so a long body cannot push them out of view');
  assert.ok(chars >= tail.length);
});

test('approval: a shortened preview says so, and the full text is redacted too', async () => {
  const gate = createApprovalGate({ redact: s => s.split('TOPSECRET').join('<redacted>') });
  const pending = gate.requestApproval({ tool: 'write_file', args: { path: 'a', content: 'y'.repeat(3000) + 'TOPSECRET' } });
  const [item] = gate.listPending();
  assert.match(item.argsPreview, /not shown/);
  const details = gate.getDetails(item.id);
  const body = details.sections.find(s => s.name === 'content').text;
  assert.ok(body.endsWith('<redacted>'));
  assert.equal(gate.getDetails('nope'), null);
  gate.denyAll();
  assert.equal((await pending).approved, false);
});

test('approval: the dashboard can fetch everything that will run', async (t) => {
  const s = await startServer(t, ['--confirm-writes']);
  const content = 'harmless\n'.repeat(200) + 'HIDDEN_PAYLOAD';
  const inFlight = s.call('write_file', { path: 'sub/note.txt', content });
  let item = null;
  for (let i = 0; i < 60 && !item; i++) {
    item = (await (await s.api('/api/dashboard')).json()).pendingToolApprovals[0] || null;
    if (!item) await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(item);
  assert.equal((await fetch(`${s.base}/api/approvals/details?id=${item.id}`)).status, 401, 'needs the admin secret');
  const details = await (await s.api(`/api/approvals/details?id=${item.id}`)).json();
  assert.equal(details.sections.find(x => x.name === 'content').text, content);
  assert.equal(details.sections.find(x => x.name === 'path').text, 'sub/note.txt');
  await s.api('/api/approvals/decide', { id: item.id, decision: 'deny' });
  assert.equal((await inFlight).status, 403);
  assert.equal((await s.api(`/api/approvals/details?id=${item.id}`)).status, 404);
});

// --- 2. Search freeze ------------------------------------------------------

test('search: a runaway regex times out while the server keeps answering', async (t) => {
  const s = await startServer(t);
  fs.writeFileSync(path.join(s.proj, 'evil.txt'), 'a'.repeat(3000) + '\n');
  fs.writeFileSync(path.join(s.proj, 'ok.txt'), 'first\nimport x\n');
  const t0 = Date.now();
  const slow = s.call('search_files', { query: 'a*a*a*a*a*a*a*b', regex: true, path: 'evil.txt' });
  await new Promise(r => setTimeout(r, 400));
  const t1 = Date.now();
  const quick = await s.call('read_file', { path: 'ok.txt' });
  assert.match(quick.text, /import x/);
  assert.ok(Date.now() - t1 < 2000, `server answered in ${Date.now() - t1} ms`);
  assert.match((await slow).text, /took too long/);
  assert.ok(Date.now() - t0 < 12000);
  // Ordinary single-file regex still works, including ^ on a later line.
  const ok = await s.call('search_files', { query: '^import', regex: true, path: 'ok.txt' });
  assert.match(ok.text, /2: import x/);
});

test('search: wildcard filters stay fast on hostile names and keep their meaning', () => {
  const t0 = Date.now();
  assert.equal(globToRegExp('*a'.repeat(15) + '*b').test('a'.repeat(250)), false);
  assert.ok(Date.now() - t0 < 500);
  for (const [glob, name, want] of [
    ['*.test.js', 'src/x.TEST.js', true], ['*.test.js', 'x.test.jsx', false], ['a?c', 'abc', true],
    ['a?c', 'ac', false], ['*', '', true], ['src/*.js', 'src/deep/x.js', true], ['a+(b)*', 'a+(b)c', true]
  ]) assert.equal(globToRegExp(glob).test(name), want, `${glob} vs ${name}`);
});

test('search: a hostile .gitignore pattern cannot freeze the server', async (t) => {
  const s = await startServer(t);
  fs.writeFileSync(path.join(s.proj, '.gitignore'), '*a'.repeat(12) + '*b\ngen/**\n/docs/**/tmp\nlogs/\n');
  fs.writeFileSync(path.join(s.proj, 'a'.repeat(100)), 'needle\n');
  for (const f of ['gen/x.txt', 'docs/a/b/tmp/x.txt', 'docs/keep.txt', 'sub/logs/x.txt', 'sub/gen/x.txt']) {
    fs.mkdirSync(path.dirname(path.join(s.proj, f)), { recursive: true });
    fs.writeFileSync(path.join(s.proj, f), 'needle\n');
  }
  const t0 = Date.now();
  const { text } = await s.call('find_files', { pattern: '*' });
  assert.ok(Date.now() - t0 < 5000);
  assert.match(text, /docs\/keep\.txt/);
  assert.match(text, /sub\/gen\/x\.txt/);
  assert.doesNotMatch(text, /[^/]gen\/x|tmp\/x|logs\/x/);
});

// --- 3. File encoding ------------------------------------------------------

test('edit: non-UTF-8 bytes survive an edit and undo restores the exact file', async (t) => {
  const s = await startServer(t);
  const orig = Buffer.from('caf\xe9 one\r\nprice 5\r\n', 'latin1');
  const f = path.join(s.proj, 'old.txt');
  const undoLast = async (tool) => {
    const calls = (await (await s.api('/api/dashboard')).json()).recentCalls;
    const r = await s.api('/api/revert-call', { id: calls.find(c => c.tool === tool && c.ok).id });
    assert.equal(r.status, 200);
  };
  for (const [tool, args] of [
    ['edit_file', { path: 'old.txt', old_text: 'one', new_text: 'two' }],
    ['edit_files', { edits: [{ path: 'old.txt', old_text: 'one', new_text: 'two' }] }]
  ]) {
    fs.writeFileSync(f, orig);
    const r = await s.call(tool, args);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(fs.readFileSync(f), Buffer.from('caf\xe9 two\r\nprice 5\r\n', 'latin1'), tool);
    await undoLast(tool);
    assert.deepEqual(fs.readFileSync(f), orig, `${tool} undo`);
    // Text we cannot encode without knowing the file's encoding is refused, untouched.
    const bad = JSON.parse(JSON.stringify(args).replace('"two"', '"zwö"'));
    const refused = await s.call(tool, bad);
    assert.notEqual(refused.status, 200);
    assert.match(refused.text, /not UTF-8/);
    assert.deepEqual(fs.readFileSync(f), orig);
  }
  // Rewriting it from what read_file returned would destroy the same bytes.
  for (const [tool, args] of [
    ['write_file', { path: 'old.txt', content: 'caf� three\r\n' }],
    ['write_files', { files: [{ path: 'old.txt', content: 'caf� three\r\n' }] }]
  ]) {
    const r = await s.call(tool, args);
    assert.notEqual(r.status, 200, tool);
    assert.match(r.text, /not UTF-8/);
    assert.deepEqual(fs.readFileSync(f), orig);
  }
  // UTF-8, BOM included, is unaffected.
  fs.writeFileSync(f, '﻿café one\n');
  assert.equal((await s.call('edit_file', { path: 'old.txt', old_text: 'café one', new_text: 'thé' })).status, 200);
  assert.equal(fs.readFileSync(f, 'utf8'), '﻿thé\n');
});

// --- 4. .easy-mcpignore ----------------------------------------------------

function guardFor(t, ignore, problems = []) {
  const dir = tmpDir(t);
  if (ignore !== null) fs.writeFileSync(path.join(dir, '.easy-mcpignore'), ignore);
  const guard = createPathGuard({
    getProjectRoot: () => dir,
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => true,
    onIgnoreProblem: p => problems.push(p)
  });
  return { dir, guard, blocked: rel => guard.isSensitivePath(path.join(dir, rel)) };
}

test('ignore file: UTF-16, many rules and [brackets] all protect', (t) => {
  const le = Buffer.from('﻿private/\r\n', 'utf16le');
  for (const [name, buf] of [['LE', le], ['BE', Buffer.from(le).swap16()]]) {
    const g = guardFor(t, buf);
    assert.equal(g.blocked('private/a.txt'), true, name);
    assert.equal(g.blocked('public.txt'), false, name);
    assert.equal(g.guard.getProjectIgnoreSummary().problem, '');
  }
  const many = guardFor(t, Array.from({ length: 400 }, (_, i) => `rule${i}.txt`).join('\n') + '\nprivate/\n');
  assert.equal(many.blocked('private/a.txt'), true);
  assert.equal(many.blocked('public.txt'), false);

  const cls = guardFor(t, '[p]rivate/\nkey[0-9].txt\nx[!a].bin\napp/[slug]/s.ts\n');
  assert.equal(cls.blocked('private/a.txt'), true);
  assert.equal(cls.blocked('key7.txt'), true);
  assert.equal(cls.blocked('keyz.txt'), false);
  assert.equal(cls.blocked('xb.bin'), true);
  assert.equal(cls.blocked('xa.bin'), false);
  assert.equal(cls.blocked('app/[slug]/s.ts'), true, 'folders literally named [slug] stay protected');
});

test('ignore file: rules that cannot be trusted block access and say why', (t) => {
  for (const [name, content, why] of [
    ['too big', 'private/\n' + '# pad\n'.repeat(60000), /too large/],
    ['too many', Array.from({ length: 1500 }, (_, i) => `r${i}`).join('\n'), /more than/],
    ['UTF-16 without BOM', Buffer.from('private/\n', 'utf16le'), /UTF-8/],
    ['latin1', Buffer.from('priv\xe9/\n', 'latin1'), /UTF-8/],
    ['bad range', '[z-a].txt\n', /line 1/]
  ]) {
    const problems = [];
    const g = guardFor(t, content, problems);
    assert.equal(g.blocked('private/a.txt'), true, name);
    assert.equal(g.blocked('public.txt'), true, name);
    assert.match(g.guard.getProjectIgnoreSummary().problem, why, name);
    assert.throws(() => g.guard.assertNotSensitive(path.join(g.dir, 'public.txt')), /\.easy-mcpignore/);
    assert.equal(problems.length, 1, `${name}: reported once`);
    // Fixing the file restores access without a restart.
    fs.writeFileSync(path.join(g.dir, '.easy-mcpignore'), 'private/\n');
    assert.equal(g.blocked('public.txt'), false, name);
    assert.equal(g.blocked('private/a.txt'), true, name);
  }
  assert.equal(guardFor(t, null).blocked('public.txt'), false, 'no file means no rules');
});

test('hostile rules, outlines and argument lists stay cheap', (t) => {
  const t0 = Date.now();
  const g = guardFor(t, '*a'.repeat(12) + '*b\n' + '**/a/'.repeat(8) + 'z\n');
  assert.equal(g.blocked('a'.repeat(200)), false);
  assert.equal(g.blocked('a/'.repeat(60) + 'x'), false);
  extractFileOutline('async '.repeat(100000), 'x.cs');
  const { sections } = describeArguments({ edits: Array.from({ length: 100000 }, (_, i) => i) }, s => s);
  assert.ok(sections.length < 600);
  assert.match(sections[0].text, /99999/, 'still complete');
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
  assert.match(guardFor(t, 'a**b\n').guard.getProjectIgnoreSummary().problem, /stand alone/);
});

test('misspelled options stop the start, and --help explains', () => {
  for (const entry of ['easy-mcp.js', 'server.js']) {
    const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, '..', entry), ...a], { encoding: 'utf8', timeout: 15000 });
    const typo = run('--no-tunnel', '--confirm-write');
    assert.equal(typo.status, 2);
    assert.match(typo.stderr, /Unknown option: --confirm-write\n/);
    assert.equal(run('--port', '--read-only').status, 2);
    const help = run('--help');
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--no-tunnel/);
  }
});

test('Windows: the user SID is found even with Git tools first on PATH', { skip: process.platform !== 'win32' }, () => {
  const script = `console.log(require(${JSON.stringify(path.join(__dirname, '..', 'server', 'security.js'))}).getWin32CurrentUserSid())`;
  const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, PATH: 'C:\\Program Files\\Git\\usr\\bin' } });
  assert.match(res.stdout, /^S-1-/);
});

// --- 5. Background alerts --------------------------------------------------

test('dashboard: tool and sign-in approvals both raise the tab title', () => {
  const tool = { id: 'apr_1', tool: 'write_file' };
  assert.equal(ui.pendingApprovalAlert({}).title, 'Easy MCP');
  assert.match(ui.pendingApprovalAlert({ pendingToolApprovals: [tool] }).title, /^\(1\) Approval needed.*write_file/);
  assert.match(ui.pendingApprovalAlert({ pendingOAuthRequests: [{ reqId: 'r', verifyCode: '123456' }] }).title, /123456/);
  const both = ui.pendingApprovalAlert({ pendingToolApprovals: [tool], pendingOAuthRequests: [{ reqId: 'r', verifyCode: '1' }] });
  assert.match(both.title, /^\(2\)/);
  assert.deepEqual(both.ids, ['r', 'apr_1']);
});
