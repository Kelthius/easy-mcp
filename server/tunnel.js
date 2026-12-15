'use strict';

const fs = require('fs');
const https = require('https');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFile } = require('child_process');
const { safeEqual } = require('./security');

function execFileAsync(file, fargs, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, fargs, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

const CF_QUIC_UDP_ERR_RE = /Serve tunnel error|Failed to dial a quic connection|failed to dial to edge with quic|datagram manager error|unreachable network/i;

function isCloudflareQuicUdpError(raw) {
  return CF_QUIC_UDP_ERR_RE.test(String(raw || ''));
}

function friendlyCloudflareMessage(raw, { exitedAfterReady = false, launchError = false } = {}) {
  const s = String(raw || '');
  if (launchError) return "Couldn't start cloudflared — check Console.";
  if (/cloudflared (download|SHA-256|extract|binary)/i.test(s)) return 'Failed to download cloudflared — check Console.';
  if (/\b429\b|too many requests|rate.?limit/i.test(s)) return 'Cloudflare rate-limited — wait a minute or switch to Tailscale.';
  if (/connection refused/i.test(s) && /127\.0\.0\.1|localhost|origin/i.test(s)) return 'Local server not responding — try Quick Restart.';
  if (/quic|failed to dial.*udp|\budp\b|datagram manager error|unreachable network/i.test(s)) return 'Cloudflare QUIC/UDP blocked by network/VPN — try HTTP/2 protocol or Tailscale.';
  if (/serve tunnel error/i.test(s)) return 'Cloudflare tunnel error (QUIC/network) — try HTTP/2 protocol or Reconnect.';
  if (/no such host|network is unreachable|i\/o timeout|dial tcp|no route to host/i.test(s)) return "Can't reach Cloudflare — check internet or firewall.";
  if (exitedAfterReady) return 'Cloudflare tunnel dropped — reconnect for a new link.';
  return 'Cloudflare tunnel error — check Console.';
}

function fetchTextHttpsGitHub(startUrl, timeoutMs = 15000, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const get = (url, hops) => {
      if (hops > 5) return reject(new Error('Too many redirects'));
      let parsed;
      try { parsed = new URL(url); } catch { return reject(new Error('Invalid URL')); }
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') {
        return reject(new Error('Unexpected host in GitHub release lookup'));
      }
      const req = https.get(url, { headers: { 'User-Agent': 'easy-mcp' }, timeout: timeoutMs }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          return get(new URL(res.headers.location, url).toString(), hops + 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const chunks = [];
        let total = 0;
        res.on('data', d => {
          total += d.length;
          if (total > maxBytes) { res.destroy(); return reject(new Error('Release page too large')); }
          chunks.push(d);
        });
        res.on('end', () => resolve({ finalUrl: url, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('Release page request timed out')); });
      req.on('error', reject);
    };
    get(startUrl, 0);
  });
}

function fetchJsonHttps(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'easy-mcp', Accept: 'application/vnd.github+json' }, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', d => {
        total += d.length;
        if (total > 2 * 1024 * 1024) { res.destroy(); return reject(new Error('Release metadata too large')); }
        chunks.push(d);
      });
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Metadata request timed out')); });
    req.on('error', reject);
  });
}

function extractCloudflaredSha256(release, assetName) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const asset = assets.find(a => a && a.name === assetName);
  if (asset && typeof asset.digest === 'string') {
    const m = asset.digest.match(/^sha256:([0-9a-f]{64})$/i);
    if (m) return { url: asset.browser_download_url, sha256: m[1].toLowerCase() };
  }
  const body = String(release?.body || '');
  const escaped = assetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m1 = body.match(new RegExp(escaped + '\\s*[:\\-|\\s]+([0-9a-f]{64})\\b', 'i'));
  const m2 = body.match(new RegExp('\\b([0-9a-f]{64})\\s+[\\*\\s]*' + escaped + '\\b', 'i'));
  const sha = (m1 && m1[1]) || (m2 && m2[1]) || '';
  return { url: asset?.browser_download_url || '', sha256: sha.toLowerCase() };
}

function createTunnelManager({
  easyMcpHome,
  pidFile,
  port,
  loadConfig,
  saveConfig,
  getProjectRoot,
  realpathOrAncestor,
  getToken,
  getTokenSource,
  getTokenExplicitOverride,
  restorePersistentToken,
  rotateMasterToken,
  getCloudflareRotateToken,
  getIncludeTokenInLink,
  pushServerLog,
  origConsoleWarn,
  origConsoleError,
  onStateChanged = () => {}
}) {
  let publicUrl = (process.env.EASY_MCP_PUBLIC_URL || '').replace(/\/+$/, '');
  let tunnelMode = process.env.EASY_MCP_TUNNEL || loadConfig().tunnel || 'cloudflare';
  if (!['cloudflare', 'funnel', 'none'].includes(tunnelMode)) tunnelMode = 'cloudflare';
  let cloudflareProtocol = process.env.EASY_MCP_CF_PROTOCOL || loadConfig().cloudflareProtocol || 'auto';
  if (cloudflareProtocol !== 'auto' && cloudflareProtocol !== 'http2') cloudflareProtocol = 'auto';
  if (!publicUrl && tunnelMode === 'funnel') {
    const cachedHost = String(process.env.EASY_MCP_FUNNEL_HOST || loadConfig().lastFunnelHost || '').trim().replace(/\.$/, '');
    if (cachedHost) publicUrl = 'https://' + cachedHost;
  }

  let tunnelProc = null;
  let tunnelError = '';
  let tunnelErrorSeverity = ''; // '' | 'warn' | 'error'
  let tunnelGen = 0;
  let cloudflaredDownloadPromise = null;

  function setTunnelStatus(msg, severity = 'error') {
    tunnelError = msg ? String(msg) : '';
    tunnelErrorSeverity = tunnelError ? (severity === 'warn' ? 'warn' : 'error') : '';
    try { onStateChanged('tunnel'); } catch {}
  }

  function writePidFile() {
    try {
      fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
      const tmp = pidFile + '.tmp.' + process.pid;
      const payload = { serverPid: process.pid, tunnelPid: tunnelProc?.pid || null, port };
      fs.writeFileSync(tmp, JSON.stringify(payload) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, pidFile);
      if (process.platform !== 'win32') fs.chmodSync(pidFile, 0o600);
    } catch {}
  }

  function clearPidFile() {
    try {
      const rec = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      if (rec && rec.serverPid === process.pid) fs.unlinkSync(pidFile);
    } catch {}
  }

  function cloudflaredPath() {
    return path.join(easyMcpHome, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  }

  function findSystemCloudflared() {
    const pathEnv = process.env.PATH || process.env.Path || '';
    if (!pathEnv) return '';
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    // Never execute a binary from CWD or the project folder (prevents Windows CWD hijacking).
    const blockedDirs = [];
    for (const d of [process.cwd(), getProjectRoot()]) {
      try {
        const rp = realpathOrAncestor(path.resolve(d));
        blockedDirs.push(norm(rp));
      } catch {}
    }
    const isBlocked = (dir) => {
      const nd = norm(dir);
      return blockedDirs.some(b => nd === b || nd.startsWith(b.endsWith(path.sep) ? b : b + path.sep));
    };
    const seen = new Set();
    for (const rawEntry of pathEnv.split(path.delimiter)) {
      const entry = rawEntry.trim().replace(/^"|"$/g, '');
      if (!entry || !path.isAbsolute(entry)) continue;
      let dirReal;
      try { dirReal = fs.realpathSync(entry); } catch { continue; }
      const key = norm(dirReal);
      if (seen.has(key) || isBlocked(dirReal)) continue;
      seen.add(key);
      const candidate = path.join(dirReal, exeName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile() || st.size <= 100000) continue;
        const binReal = fs.realpathSync(candidate);
        if (isBlocked(path.dirname(binReal))) continue;
        const r = spawnSync(binReal, ['--version'], { shell: false, windowsHide: true, stdio: 'ignore', timeout: 5000 });
        if (r && r.status === 0) return binReal;
      } catch {}
    }
    return '';
  }

  function ensureCloudflared() {
    const bin = cloudflaredPath();
    if (fs.existsSync(bin)) {
      try {
        if (fs.statSync(bin).size > 100000) return Promise.resolve(bin);
        fs.unlinkSync(bin);
      } catch {}
    }
    const sysBin = findSystemCloudflared();
    if (sysBin) {
      pushServerLog('info', 'tunnel', `Using system cloudflared: ${sysBin}`);
      return Promise.resolve(sysBin);
    }
    if (cloudflaredDownloadPromise) return cloudflaredDownloadPromise;
    const name = process.platform === 'win32' ? 'cloudflared-windows-amd64.exe'
      : process.platform === 'darwin' ? (process.arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz')
      : (process.arch === 'arm64' ? 'cloudflared-linux-arm64' : 'cloudflared-linux-amd64');
    fs.mkdirSync(path.dirname(bin), { recursive: true, mode: 0o700 });
    const tmp = bin + '.tmp.' + process.pid;
    const extractDir = tmp + '.dir';

    cloudflaredDownloadPromise = (async () => {
      const ALLOWED_DOWNLOAD_HOSTS = new Set([
        'github.com',
        'objects.githubusercontent.com',
        'release-assets.githubusercontent.com',
        'github-releases.githubusercontent.com'
      ]);
      const pinnedVersion = String(process.env.EASY_MCP_CLOUDFLARED_VERSION || '').trim();
      const pinnedSha256 = String(process.env.EASY_MCP_CLOUDFLARED_SHA256 || '').trim().toLowerCase();
      let downloadUrl = '';
      let expectedSha = '';
      if (pinnedVersion && pinnedSha256 && /^[A-Za-z0-9._-]+$/.test(pinnedVersion) && /^[0-9a-f]{64}$/.test(pinnedSha256)) {
        downloadUrl = `https://github.com/cloudflare/cloudflared/releases/download/${encodeURIComponent(pinnedVersion)}/${name}`;
        expectedSha = pinnedSha256;
      } else try {
        const release = await fetchJsonHttps('https://api.github.com/repos/cloudflare/cloudflared/releases/latest', 15000);
        const parsed = extractCloudflaredSha256(release, name);
        downloadUrl = parsed.url;
        expectedSha = parsed.sha256;
      } catch (metaErr) {
        pushServerLog('warn', 'tunnel', `GitHub release API unavailable (${metaErr.message}); checking GitHub web release page for checksum...`);
      }
      if (!downloadUrl || !expectedSha) {
        const web = await fetchTextHttpsGitHub('https://github.com/cloudflare/cloudflared/releases/latest', 15000);
        const tagMatch = web.finalUrl.match(/^https:\/\/github\.com\/cloudflare\/cloudflared\/releases\/tag\/([A-Za-z0-9._-]+)$/);
        const parsedWeb = extractCloudflaredSha256({ body: web.body }, name);
        if (tagMatch && parsedWeb.sha256) {
          downloadUrl = `https://github.com/cloudflare/cloudflared/releases/download/${encodeURIComponent(tagMatch[1])}/${name}`;
          expectedSha = parsedWeb.sha256;
        }
      }
      if (!downloadUrl || !expectedSha) {
        throw new Error(`Could not verify SHA-256 checksum for ${name} from Cloudflare GitHub release`);
      }
      pushServerLog('info', 'tunnel', `Downloading ${name}...`);
      await new Promise((resolve, reject) => {
        let settled = false;
        const done = (err) => {
          if (settled) return;
          settled = true;
          if (err) {
            try { fs.unlinkSync(tmp); } catch {}
            try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
            return reject(err);
          }
          resolve();
        };
        const get = (url, hops) => {
          if (hops > 5) return done(new Error('cloudflared download: too many redirects'));
          if (!/^https:\/\//.test(url)) return done(new Error('cloudflared download: non-HTTPS URL blocked'));
          let targetHost = '';
          try { targetHost = new URL(url).hostname.toLowerCase(); } catch { return done(new Error('cloudflared download: invalid URL')); }
          if (!ALLOWED_DOWNLOAD_HOSTS.has(targetHost)) {
            return done(new Error(`cloudflared download: untrusted redirect host "${targetHost}" blocked`));
          }
          const req = https.get(url, { headers: { 'User-Agent': 'easy-mcp' }, timeout: 60000 }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
              res.resume();
              return get(new URL(res.headers.location, url).toString(), hops + 1);
            }
            if (res.statusCode !== 200) {
              res.resume();
              return done(new Error('cloudflared download failed: HTTP ' + res.statusCode));
            }
            const hash = crypto.createHash('sha256');
            const out = fs.createWriteStream(tmp, { mode: 0o600 });
            let writeFinished = false;
            res.on('data', chunk => hash.update(chunk));
            res.pipe(out);
            out.on('finish', () => { writeFinished = true; });
            out.on('close', () => {
              if (!writeFinished || settled) return;
              const actualSha = hash.digest('hex').toLowerCase();
              if (!expectedSha || !safeEqual(actualSha, expectedSha)) {
                return done(new Error(`cloudflared SHA-256 mismatch (expected ${expectedSha.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…)`));
              }
              const finalize = (attemptsLeft) => {
                try {
                  if (name.endsWith('.tgz')) {
                    const listRes = spawnSync('tar', ['-tzf', tmp], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
                    if (listRes.status !== 0) return done(new Error('cloudflared archive inspection failed'));
                    const entries = String(listRes.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                    if (!entries.length || entries.some(e => e.startsWith('/') || e.includes('\\') || /^[A-Za-z]:/.test(e) || e.split('/').includes('..'))) {
                      return done(new Error('cloudflared archive contains unsafe path entries'));
                    }
                    fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
                    const r = spawnSync('tar', ['-xzf', tmp, '-C', extractDir, '--no-same-owner'], { stdio: 'ignore', windowsHide: true });
                    if (r.status !== 0) return done(new Error('cloudflared extract failed'));
                    const extracted = path.join(extractDir, 'cloudflared');
                    if (!fs.existsSync(extracted)) return done(new Error('cloudflared binary missing in archive'));
                    if (process.platform !== 'win32') fs.chmodSync(extracted, 0o755);
                    fs.renameSync(extracted, bin);
                    try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
                    try { fs.unlinkSync(tmp); } catch {}
                  } else {
                    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o755);
                    fs.renameSync(tmp, bin);
                  }
                  pushServerLog('ok', 'tunnel', `cloudflared ready (${bin})`);
                  done();
                } catch (e) {
                  if (attemptsLeft > 0 && (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES')) {
                    return setTimeout(() => finalize(attemptsLeft - 1), 250);
                  }
                  done(e);
                }
              };
              finalize(8);
            });
            out.on('error', done);
            res.on('error', done);
          });
          req.on('timeout', () => { req.destroy(); done(new Error('cloudflared download timed out')); });
          req.on('error', done);
        };
        get(downloadUrl, 0);
      });
      return bin;
    })().finally(() => { cloudflaredDownloadPromise = null; });

    return cloudflaredDownloadPromise;
  }

  function stopTunnel() {
    tunnelGen++;
    const proc = tunnelProc;
    tunnelProc = null;
    if (proc) {
      try {
        if (process.platform === 'win32' && proc.pid) {
          execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
        } else {
          proc.kill();
        }
      } catch {}
    }
    writePidFile();
    publicUrl = '';
  }

  async function startTunnel(mode, { protocolOverride = null, fallbackAttempted = false } = {}) {
    const gen = ++tunnelGen;
    setTunnelStatus('', '');
    const explicitOverride = getTokenExplicitOverride();
    if (mode === 'none') {
      tunnelMode = 'none';
      if (getTokenSource() === 'ephemeral' && !explicitOverride) restorePersistentToken();
      pushServerLog('info', 'tunnel', 'Tunnel disabled (--no-tunnel / local only)');
      return;
    }
    if (mode === 'funnel') {
      tunnelMode = 'funnel';
      if (getTokenSource() === 'ephemeral' && !explicitOverride) restorePersistentToken();
      pushServerLog('info', 'tunnel', `Configuring Tailscale Funnel for 127.0.0.1:${port}...`);
      let funnelStartErr = '';
      try {
        await execFileAsync('tailscale', ['funnel', '--bg', String(port)], { timeout: 20000, windowsHide: true });
      } catch (err) {
        funnelStartErr = String(err.stderr || err.stdout || err.message || '').trim().split(/\r?\n/)[0];
        pushServerLog('warn', 'tunnel', `tailscale funnel --bg ${port} failed: ${funnelStartErr}`);
        origConsoleWarn(`Tailscale Funnel warning: ${funnelStartErr}`);
      }
      if (gen !== tunnelGen) return;
      let dnsName = '';
      try {
        const { stdout } = await execFileAsync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
        dnsName = JSON.parse(stdout || '{}').Self?.DNSName?.replace(/\.$/, '') || '';
      } catch {}
      if (gen !== tunnelGen) return;
      dnsName = dnsName || process.env.EASY_MCP_FUNNEL_HOST || '';
      if (!dnsName) {
        const msg = funnelStartErr
          ? `Tailscale Funnel failed: ${funnelStartErr}`
          : 'Tailscale not found or not signed in. Install: https://tailscale.com/download';
        setTunnelStatus(msg, 'error');
        pushServerLog('error', 'tunnel', msg);
        origConsoleError(msg);
        return;
      }
      publicUrl = 'https://' + dnsName;
      try { onStateChanged('tunnel'); } catch {}
      try { saveConfig({ lastFunnelHost: dnsName }); }
      catch (err) { pushServerLog('warn', 'tunnel', `Could not persist lastFunnelHost: ${err?.message || err}`); }
      if (funnelStartErr) {
        setTunnelStatus(`Tailscale Funnel warning: ${funnelStartErr}`, 'warn');
      }
      pushServerLog('ok', 'tunnel', `Tailscale Funnel ready: ${publicUrl}`);
      const tok = getToken();
      console.log(`MCP link:  ${publicUrl}/mcp${getIncludeTokenInLink() && tok ? '/' + tok : ''}`);
      return;
    }
    // cloudflare
    tunnelMode = 'cloudflare';
    if (getCloudflareRotateToken() && !explicitOverride && !fallbackAttempted) {
      rotateMasterToken({ revokeOAuthAndSessions: false, saveToActiveKey: false, ephemeral: true });
      pushServerLog('info', 'tunnel', 'Generated fresh ephemeral master token for Cloudflare tunnel');
    } else if (getTokenSource() === 'ephemeral' && !explicitOverride) {
      restorePersistentToken();
    }
    const effectiveProtocol = (protocolOverride === 'auto' || protocolOverride === 'http2') ? protocolOverride : cloudflareProtocol;
    const cfArgs = ['tunnel'];
    if (effectiveProtocol === 'http2') cfArgs.push('--protocol', 'http2');
    cfArgs.push('--url', `http://127.0.0.1:${port}`);
    pushServerLog('info', 'tunnel', `Starting Cloudflare quick tunnel (${effectiveProtocol.toUpperCase()}) to 127.0.0.1:${port}...`);
    const bin = await ensureCloudflared();
    if (gen !== tunnelGen) return;
    const proc = spawn(bin, cfArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    tunnelProc = proc;
    writePidFile();
    let outputBuf = '';
    let lastErrLine = '';
    let quicUdpErrors = 0;
    let fallbackRestarting = false;
    const onData = (d) => {
      if (gen !== tunnelGen || tunnelProc !== proc) return;
      const chunk = String(d);
      outputBuf = (outputBuf + chunk).slice(-16384);
      for (const rawLine of chunk.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/Registered tunnel connection/i.test(line)) {
          quicUdpErrors = 0;
          if (tunnelErrorSeverity === 'warn') setTunnelStatus('', '');
        }
        if (/\b(ERR|WRN|error|failed|unable)\b/i.test(line) || isCloudflareQuicUdpError(line)) {
          lastErrLine = line.slice(0, 260);
          pushServerLog(/\b(ERR|error|failed)\b/i.test(line) ? 'error' : 'warn', 'tunnel', `[cloudflared] ${lastErrLine}`);
          if (!publicUrl) {
            if (effectiveProtocol === 'auto' && !fallbackAttempted && isCloudflareQuicUdpError(line)) {
              quicUdpErrors++;
              if (quicUdpErrors >= 2 && !fallbackRestarting) {
                fallbackRestarting = true;
                pushServerLog('warn', 'tunnel', 'QUIC/UDP 7844 unreachable — retrying Cloudflare tunnel over HTTP/2 (TCP)');
                stopTunnel();
                startTunnel('cloudflare', { protocolOverride: 'http2', fallbackAttempted: true }).catch(err => {
                  setTunnelStatus(friendlyCloudflareMessage(err?.message || ''), 'error');
                  pushServerLog('error', 'tunnel', `Cloudflare HTTP/2 fallback failed: ${err?.message || err}`);
                });
                return;
              }
            }
          } else {
            if (/connection refused/i.test(line) && /127\.0\.0\.1|localhost|origin/i.test(line)) {
              setTunnelStatus('Local server not responding — try Quick Restart.', 'error');
            } else if (isCloudflareQuicUdpError(line)) {
              setTunnelStatus('Cloudflare QUIC/UDP unreachable — reconnecting (try HTTP/2 protocol or Reconnect if persistent).', 'warn');
            } else if (/unregistered|connection reset|context canceled|EOF|broken pipe|retrying|failed to serve quic/i.test(line)) {
              setTunnelStatus('Cloudflare reconnecting — active sessions may briefly drop.', 'warn');
            }
          }
        }
      }
      if (!publicUrl) {
        const m = outputBuf.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
        if (m) {
          publicUrl = m[0];
          try { onStateChanged('tunnel'); } catch {}
          if (tunnelErrorSeverity === 'warn') setTunnelStatus('', '');
          pushServerLog('ok', 'tunnel', `Cloudflare tunnel ready: ${publicUrl}`);
          const tok = getToken();
          console.log(`MCP link:  ${publicUrl}/mcp${getIncludeTokenInLink() && tok ? '/' + tok : ''}`);
        }
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (err) => {
      if (gen !== tunnelGen || tunnelProc !== proc) return;
      tunnelProc = null;
      writePidFile();
      const rawMsg = `Cloudflare tunnel failed to launch: ${err.message}`;
      setTunnelStatus(friendlyCloudflareMessage(err.message, { launchError: true }), 'error');
      pushServerLog('error', 'tunnel', rawMsg);
      origConsoleError(rawMsg);
    });
    proc.on('exit', (code, signal) => {
      if (gen !== tunnelGen || tunnelProc !== proc) return;
      tunnelProc = null;
      writePidFile();
      if (!publicUrl) {
        const rawMsg = lastErrLine
          ? `Cloudflare tunnel exited (${code ?? signal}): ${lastErrLine}`
          : `Cloudflare tunnel failed to start (exit ${code ?? signal}, no internet route?)`;
        setTunnelStatus(friendlyCloudflareMessage(lastErrLine || rawMsg), 'error');
        pushServerLog('error', 'tunnel', rawMsg);
        origConsoleError(rawMsg);
      } else {
        publicUrl = '';
        setTunnelStatus(friendlyCloudflareMessage(lastErrLine, { exitedAfterReady: true }), 'error');
        pushServerLog('warn', 'tunnel', `Cloudflare tunnel exited (code ${code ?? signal})`);
      }
    });
  }

  async function disableTailscaleFunnel() {
    try {
      await execFileAsync('tailscale', ['funnel', '--https=443', 'off'], { timeout: 15000, windowsHide: true });
      return '';
    } catch {
      try {
        await execFileAsync('tailscale', ['funnel', 'off'], { timeout: 15000, windowsHide: true });
        return '';
      } catch {
        const msg = `Could not disable Tailscale Funnel automatically — port ${port} may still be publicly routed. Run "tailscale funnel off" manually.`;
        console.warn(msg);
        return msg;
      }
    }
  }

  async function setTunnel(mode) {
    if (!['cloudflare', 'funnel', 'none'].includes(mode)) throw new Error('Unknown tunnel mode: ' + mode);
    const prevMode = tunnelMode;
    stopTunnel();
    let funnelOffWarning = '';
    if (prevMode === 'funnel' && mode !== 'funnel') {
      funnelOffWarning = await disableTailscaleFunnel();
    }
    try { saveConfig({ tunnel: mode }); }
    catch (err) { pushServerLog('warn', 'tunnel', `Could not persist tunnel mode: ${err?.message || err}`); }
    await startTunnel(mode);
    if (funnelOffWarning && !tunnelError) setTunnelStatus(funnelOffWarning, 'warn');
  }

  async function setCloudflareProtocol(proto) {
    if (proto !== 'auto' && proto !== 'http2') throw new Error('cloudflareProtocol must be "auto" or "http2"');
    cloudflareProtocol = proto;
    try { saveConfig({ cloudflareProtocol: proto }); }
    catch (err) { pushServerLog('warn', 'tunnel', `Could not persist cloudflareProtocol: ${err?.message || err}`); }
    if (tunnelMode === 'cloudflare') {
      stopTunnel();
      await startTunnel('cloudflare');
    }
  }

  return {
    getPublicUrl: () => publicUrl,
    getTunnelMode: () => tunnelMode,
    getCloudflareProtocol: () => cloudflareProtocol,
    setCloudflareProtocol,
    getTunnelError: () => tunnelError,
    getTunnelErrorSeverity: () => tunnelErrorSeverity,
    setTunnelStatus,
    friendlyCloudflareMessage,
    isCloudflareQuicUdpError,
    writePidFile,
    clearPidFile,
    startTunnel,
    stopTunnel,
    setTunnel
  };
}

module.exports = {
  isCloudflareQuicUdpError,
  friendlyCloudflareMessage,
  createTunnelManager
};
