'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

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
      const r = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for Easy MCP server to start');
}

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function obtainScopedTokens(baseUrl, adminSecret, requestedScope) {
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: `Test Client (${requestedScope || 'omitted'})`,
      redirect_uris: ['https://client.example.com/callback'],
      token_endpoint_auth_method: 'none',
      ...(requestedScope !== undefined ? { scope: requestedScope } : {})
    })
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();

  const { verifier, challenge } = pkcePair();
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', 'https://client.example.com/callback');
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', 'xyz');
  if (requestedScope !== undefined) authUrl.searchParams.set('scope', requestedScope);

  const authRes = await fetch(authUrl);
  assert.equal(authRes.status, 200);
  const authHtml = await authRes.text();
  const m = authHtml.match(/name="req_id" value="([^"]+)"/);
  assert.ok(m, 'authorize HTML should include req_id');
  const reqId = m[1];

  // Verify dashboard API exposes requested scope before approving
  const dashRes = await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  });
  const dash = await dashRes.json();
  const pending = dash.pendingOAuthRequests.find(p => p.reqId === reqId);
  assert.ok(pending);
  assert.equal(pending.scope, requestedScope || 'mcp');

  const decRes = await fetch(`${baseUrl}/api/oauth/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': adminSecret },
    body: JSON.stringify({ reqId, decision: 'approve' })
  });
  assert.equal(decRes.status, 200);

  const compRes = await fetch(`${baseUrl}/oauth/authorize/complete?req_id=${encodeURIComponent(reqId)}`, {
    redirect: 'manual'
  });
  assert.equal(compRes.status, 302);
  const loc = new URL(compRes.headers.get('location'));
  const code = loc.searchParams.get('code');
  assert.ok(code);

  const tokForm = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: client.client_id,
    redirect_uri: 'https://client.example.com/callback',
    code,
    code_verifier: verifier
  });
  const tokRes = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokForm.toString()
  });
  assert.equal(tokRes.status, 200);
  return { client, token: await tokRes.json() };
}

async function rpcCall(baseUrl, bearer, method, params = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearer}`
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function readFirstSseEndpoint(sseUrl, bearer) {
  const controller = new AbortController();
  const res = await fetch(sseUrl, {
    headers: {
      Authorization: `Bearer ${bearer}`,
      Accept: 'text/event-stream'
    },
    signal: controller.signal
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const match = buf.match(/event:\s*endpoint\r?\ndata:\s*([^\r\n]+)/);
    if (match) {
      return { endpoint: match[1].trim(), close: () => controller.abort() };
    }
  }
  controller.abort();
  throw new Error('SSE stream closed before emitting endpoint');
}

test('live server enforces 4-tier OAuth scopes, SSE scope binding, dashboard gating, and rate limits', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-home-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-work-'));
  t.after(() => {
    for (const p of [homeDir, workDir]) {
      try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
    }
  });

  fs.writeFileSync(path.join(workDir, 'hello.txt'), 'world\n');
  fs.mkdirSync(path.join(workDir, '.git'));
  fs.writeFileSync(path.join(workDir, '.git', 'config'), '[core]\n');

  const port = await getFreePort();
  const masterToken = 'test_master_token_abcdef123456';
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
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => {
    if (!child.killed) child.kill();
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForServer(baseUrl);

  // Extract dashboard ADMIN_SECRET & verify static asset routes + tunnel header gate
  const rootRes = await fetch(`${baseUrl}/`);
  assert.equal(rootRes.status, 200);
  const rootHtml = await rootRes.text();
  const adminMatch = rootHtml.match(/<meta name="easy-mcp-admin" content="([^"]+)">/);
  assert.ok(adminMatch, 'dashboard HTML must embed admin meta tag');
  const adminSecret = adminMatch[1];

  const cssRes = await fetch(`${baseUrl}/dashboard/style.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

  const jsRes = await fetch(`${baseUrl}/dashboard/app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') || '', /javascript/);

  for (const dashPath of ['/', '/dashboard/style.css', '/dashboard/app.js']) {
    const blocked = await fetch(`${baseUrl}${dashPath}`, {
      headers: { 'cf-connecting-ip': '203.0.113.5' }
    });
    assert.equal(blocked.status, 404, `${dashPath} must return 404 over tunnel headers`);
  }

  // Verify discovery metadata lists all 4 scopes consistently
  const expectedScopes = ['mcp', 'mcp:read', 'mcp:write', 'mcp:shell'];
  for (const wk of [
    '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp'
  ]) {
    const r = await fetch(`${baseUrl}${wk}`);
    assert.equal(r.status, 200);
    const meta = await r.json();
    assert.deepEqual(meta.scopes_supported, expectedScopes, `${wk} scopes mismatch`);
    if (wk.includes('oauth-protected-resource')) {
      assert.match(String(meta.resource_name || ''), /^Easy MCP v\d+\.\d+\.\d+/, `${wk} should emit RFC 9728 resource_name with version`);
    }
  }

  // Invalid scope rejected at /oauth/authorize
  const { client: dummyClient } = await obtainScopedTokens(baseUrl, adminSecret, 'mcp:read');
  const badAuth = new URL(`${baseUrl}/oauth/authorize`);
  badAuth.searchParams.set('client_id', dummyClient.client_id);
  badAuth.searchParams.set('redirect_uri', 'https://client.example.com/callback');
  badAuth.searchParams.set('response_type', 'code');
  badAuth.searchParams.set('code_challenge', 'abc123');
  badAuth.searchParams.set('code_challenge_method', 'S256');
  badAuth.searchParams.set('scope', 'mcp:admin');
  const badAuthRes = await fetch(badAuth);
  assert.equal(badAuthRes.status, 400);
  assert.equal((await badAuthRes.json()).error, 'invalid_scope');

  // 1) mcp:read
  const readGrant = await obtainScopedTokens(baseUrl, adminSecret, 'mcp:read');
  assert.equal(readGrant.token.scope, 'mcp:read');
  const readList = await rpcCall(baseUrl, readGrant.token.access_token, 'tools/list');
  const readToolNames = new Set(readList.result.tools.map(x => x.name));
  assert.ok(readToolNames.has('read_file'));
  assert.ok(readToolNames.has('batch'));
  assert.equal(readToolNames.has('write_file'), false);
  assert.equal(readToolNames.has('execute_command'), false);

  // batch with mcp:read succeeds on pure-read sub-calls
  const readBatchOk = await rpcCall(baseUrl, readGrant.token.access_token, 'tools/call', {
    name: 'batch',
    arguments: {
      calls: [
        { tool: 'read_file', arguments: { path: 'hello.txt' } },
        { tool: 'list_directory', arguments: { path: '.' } }
      ]
    }
  });
  assert.equal(readBatchOk.result.isError, false);
  assert.match(readBatchOk.result.content[0].text, /batch: 2\/2 succeeded/);

  // batch with mcp:read fails fast with ScopeError (mcp:write) if any sub-call writes
  const readBatchWriteDeny = await fetch(`${baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${readGrant.token.access_token}` },
    body: JSON.stringify({
      name: 'batch',
      arguments: {
        calls: [
          { tool: 'read_file', arguments: { path: 'hello.txt' } },
          { tool: 'write_file', arguments: { path: 'batch_nope.txt', content: 'denied' } }
        ]
      }
    })
  });
  assert.equal(readBatchWriteDeny.status, 403);
  assert.match(readBatchWriteDeny.headers.get('www-authenticate') || '', /insufficient_scope.*scope="mcp:write"/);
  assert.equal(fs.existsSync(path.join(workDir, 'batch_nope.txt')), false);

  const readJobStartDeny = await rpcCall(baseUrl, readGrant.token.access_token, 'tools/call', {
    name: 'background_job',
    arguments: { action: 'start', command: 'echo hi' }
  });
  assert.equal(readJobStartDeny.result.isError, true);
  assert.match(readJobStartDeny.result.content[0].text, /Insufficient OAuth scope/);

  const readJobStopDeny = await rpcCall(baseUrl, readGrant.token.access_token, 'tools/call', {
    name: 'background_job',
    arguments: { action: 'stop', id: 'job#1' }
  });
  assert.equal(readJobStopDeny.result.isError, true);
  assert.match(readJobStopDeny.result.content[0].text, /Insufficient OAuth scope/);

  const readOk = await rpcCall(baseUrl, readGrant.token.access_token, 'tools/call', {
    name: 'read_file',
    arguments: { path: 'hello.txt' }
  });
  assert.equal(readOk.result.isError, false);

  const readWriteDeny = await rpcCall(baseUrl, readGrant.token.access_token, 'tools/call', {
    name: 'write_file',
    arguments: { path: 'nope.txt', content: 'x' }
  });
  assert.equal(readWriteDeny.result.isError, true);
  assert.match(readWriteDeny.result.content[0].text, /Insufficient OAuth scope/);

  const readCallDeny = await fetch(`${baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${readGrant.token.access_token}` },
    body: JSON.stringify({ name: 'write_file', arguments: { path: 'nope.txt', content: 'x' } })
  });
  assert.equal(readCallDeny.status, 403);
  assert.match(readCallDeny.headers.get('www-authenticate') || '', /insufficient_scope.*scope="mcp:write"/);

  // SSE session created with mcp:read remains bound to mcp:read
  const legacySse = await readFirstSseEndpoint(`${baseUrl}/sse`, readGrant.token.access_token);
  const legacyPost = await fetch(`${baseUrl}${legacySse.endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'write_file', arguments: { path: 'sse_nope.txt', content: 'x' } }
    })
  });
  assert.equal(legacyPost.status, 202);
  legacySse.close();
  assert.equal(fs.existsSync(path.join(workDir, 'sse_nope.txt')), false);

  const streamSse = await readFirstSseEndpoint(`${baseUrl}/mcp`, readGrant.token.access_token);
  const streamPost = await fetch(streamSse.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'execute_command', arguments: { command: 'echo hi' } }
    })
  });
  assert.equal(streamPost.status, 200);
  const streamJson = await streamPost.json();
  assert.equal(streamJson.result.isError, true);
  assert.match(streamJson.result.content[0].text, /Insufficient OAuth scope/);
  streamSse.close();

  // Refresh escalation from mcp:read rejected
  for (const escScope of ['mcp:write', 'mcp:shell', 'mcp']) {
    const rf = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: readGrant.client.client_id,
        refresh_token: readGrant.token.refresh_token,
        scope: escScope
      }).toString()
    });
    assert.equal(rf.status, 400);
    assert.equal((await rf.json()).error, 'invalid_scope');
  }

  // 2) mcp:write (read + write, NO shell, .git internals still blocked even with --enable-shell)
  const writeGrant = await obtainScopedTokens(baseUrl, adminSecret, 'mcp:write');
  assert.equal(writeGrant.token.scope, 'mcp:write');
  const writeOk = await rpcCall(baseUrl, writeGrant.token.access_token, 'tools/call', {
    name: 'write_file',
    arguments: { path: 'created.txt', content: 'ok\n' }
  });
  assert.equal(writeOk.result.isError, false);

  const writeShellCall = await fetch(`${baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${writeGrant.token.access_token}` },
    body: JSON.stringify({ name: 'execute_command', arguments: { command: 'echo pwn' } })
  });
  assert.equal(writeShellCall.status, 403);
  assert.match(writeShellCall.headers.get('www-authenticate') || '', /scope="mcp:shell"/);

  // batch with mcp:write fails fast before executing write step #1 if step #2 requires mcp:shell
  const writeBatchShellDeny = await fetch(`${baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${writeGrant.token.access_token}` },
    body: JSON.stringify({
      name: 'batch',
      arguments: {
        calls: [
          { tool: 'write_file', arguments: { path: 'batch_write_never.txt', content: 'nope' } },
          { tool: 'execute_command', arguments: { command: 'echo nope' } }
        ]
      }
    })
  });
  assert.equal(writeBatchShellDeny.status, 403);
  assert.match(writeBatchShellDeny.headers.get('www-authenticate') || '', /scope="mcp:shell"/);
  assert.equal(fs.existsSync(path.join(workDir, 'batch_write_never.txt')), false);

  const writeGitBlocked = await rpcCall(baseUrl, writeGrant.token.access_token, 'tools/call', {
    name: 'write_file',
    arguments: { path: '.git/config', content: '[core]\n' }
  });
  assert.equal(writeGitBlocked.result.isError, true);
  assert.match(writeGitBlocked.result.content[0].text, /git internals/i);

  // Narrow mcp:write -> mcp:read via refresh succeeds, and prevents write afterward
  const narrowedRes = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: writeGrant.client.client_id,
      refresh_token: writeGrant.token.refresh_token,
      scope: 'mcp:read'
    }).toString()
  });
  assert.equal(narrowedRes.status, 200);
  const narrowed = await narrowedRes.json();
  assert.equal(narrowed.scope, 'mcp:read');
  const afterNarrowWrite = await rpcCall(baseUrl, narrowed.access_token, 'tools/call', {
    name: 'write_file',
    arguments: { path: 'after_narrow.txt', content: 'no' }
  });
  assert.equal(afterNarrowWrite.result.isError, true);

  // 3) mcp:shell (shell + job tools only; NO file read/write)
  const shellGrant = await obtainScopedTokens(baseUrl, adminSecret, 'mcp:shell');
  assert.equal(shellGrant.token.scope, 'mcp:shell');
  const shellExec = await rpcCall(baseUrl, shellGrant.token.access_token, 'tools/call', {
    name: 'execute_command',
    arguments: { command: 'echo shell_ok' }
  });
  assert.equal(shellExec.result.isError, false);
  assert.match(shellExec.result.content[0].text, /shell_ok/);

  const shellReadDeny = await fetch(`${baseUrl}/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shellGrant.token.access_token}` },
    body: JSON.stringify({ name: 'read_file', arguments: { path: 'hello.txt' } })
  });
  assert.equal(shellReadDeny.status, 403);
  assert.match(shellReadDeny.headers.get('www-authenticate') || '', /scope="mcp:read"/);

  // 4) omitted scope defaults to full mcp
  const fullGrant = await obtainScopedTokens(baseUrl, adminSecret, undefined);
  assert.equal(fullGrant.token.scope, 'mcp');
  const fullExec = await rpcCall(baseUrl, fullGrant.token.access_token, 'tools/call', {
    name: 'execute_command',
    arguments: { command: 'echo full_ok' }
  });
  assert.equal(fullExec.result.isError, false);

  // 5) Rate limiting on /oauth/token failures
  let token429 = null;
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-For': '198.51.100.10'
      },
      body: 'grant_type=authorization_code&client_id=bad&code=bad&redirect_uri=https://x/cb&code_verifier=v'
    });
    if (r.status === 429) {
      token429 = r;
      break;
    }
  }
  assert.ok(token429, 'expected /oauth/token to return 429 after repeated invalid attempts');
  assert.ok(Number(token429.headers.get('retry-after')) >= 1);

  // 5b) GET /oauth/authorize without client_id must return 400 invalid_client (never 500 ReferenceError)
  const missingClientAuthRes = await fetch(`${baseUrl}/oauth/authorize?response_type=code`, {
    headers: { 'X-Forwarded-For': '198.51.100.33' }
  });
  assert.equal(missingClientAuthRes.status, 400);
  const missingClientAuthJson = await missingClientAuthRes.json();
  assert.equal(missingClientAuthJson.error, 'invalid_client');

  // 6) OAuth discovery probes, authenticated HEAD /mcp, invalid bearer errors, and rate limiting
  for (const method of ['POST', 'GET', 'HEAD']) {
    const probe = await fetch(`${baseUrl}/mcp`, {
      method,
      headers: { 'X-Forwarded-For': '198.51.100.20' }
    });
    assert.equal(probe.status, 401);
    assert.ok(probe.headers.get('www-authenticate'));
  }

  // Authenticated HEAD /mcp returns 200 cleanly
  const authedHead = await fetch(`${baseUrl}/mcp`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${fullGrant.token.access_token}` }
  });
  assert.equal(authedHead.status, 200);

  // Discovery probes must NOT pollute transportErrors
  const dashAfterProbes = await (await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.equal(dashAfterProbes.transportErrors.length, 0);

  // Invalid Bearer token on /mcp MUST record a transportError
  const badBearerRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer forged_invalid_token_xyz',
      'X-Forwarded-For': '198.51.100.21'
    }
  });
  assert.equal(badBearerRes.status, 401);
  const dashAfterBadBearer = await (await fetch(`${baseUrl}/api/dashboard`, {
    headers: { 'X-Easy-Mcp-Admin': adminSecret }
  })).json();
  assert.ok(dashAfterBadBearer.transportErrors.some(e => e.status === 401 && e.path === '/mcp'));

  let mcp429 = null;
  for (let i = 0; i < 25; i++) {
    const r = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer invalid_token',
        'X-Forwarded-For': '198.51.100.20'
      }
    });
    if (r.status === 429) {
      mcp429 = r;
      break;
    }
  }
  assert.ok(mcp429, 'expected /mcp bearer failures to return 429');
  assert.ok(Number(mcp429.headers.get('retry-after')) >= 1);
});
