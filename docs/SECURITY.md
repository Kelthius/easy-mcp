# Security Architecture & Threat Model

This document details the trust boundaries, authentication model, defense-in-depth controls, and known residual risks of **Easy MCP (Hardened Fork)**.

---

## 1. Threat Model & Trust Boundaries

Easy MCP connects a remote or local AI assistant to **one local project directory** while keeping administrative controls exclusively on the local machine.

| Actor / Surface | Trust Level | Access Boundary |
|---|---|---|
| **Local Human Operator (`127.0.0.1`)** | Trusted | Full control via loopback-only dashboard + per-process `X-Easy-Mcp-Admin` secret |
| **Authenticated AI Client (OAuth 2.1 / Ephemeral Token / Master Token)** | Semi-trusted (susceptible to prompt injection) | Restricted by Folder Jail, Secret Guard + `.easy-mcpignore`, OAuth/Ephemeral Scopes, Active Profile, optional Interactive Approval Gate (`--confirm-writes`), and Shell OFF by default |
| **Untrusted Project Files / Web Content** | Untrusted | Cannot modify `~/.easy-mcp/` presets/profiles; `rg`/`git` binaries resolved excluding project/CWD; `git` runs with `core.fsmonitor=false` and `diff.external=` |
| **Public Internet (via Tunnel URL)** | Untrusted | Blocked from all admin routes (`/`, `/api/*`); rate-limited per-IP and globally on auth failures; cannot DoS already-authenticated sessions |

> **Critical Prompt-Injection Note:** Any MCP server faithfully executes valid tool calls sent by a connected AI model. If the AI reads malicious instructions inside a repository file or web page, it may attempt harmful writes or commands. **Keep Arbitrary Shell OFF**, use **Read-Only / `mcp:read` ephemeral tokens** when auditing untrusted code, and enable **`--confirm-writes`** when letting an AI mutate files.

---

## 2. Authentication & Authorization

### Supported Credentials

1. **OAuth 2.1 + PKCE (`S256`) (Recommended):**
   - Enforces 4 capability scopes: `mcp` (read+write+shell), `mcp:read`, `mcp:write` (read+write), `mcp:shell`.
   - Access tokens (`emcp_at_*`) and refresh tokens are stored **only as SHA-256 hashes** (`server/oauth.js`).
   - Client secrets are hashed; public clients (`token_endpoint_auth_method: "none"`) rotate refresh tokens on every refresh; scope escalation on refresh is rejected.
   - `redirect_uri` is restricted to `https:` or loopback `http:` (`127.0.0.1`, `localhost`, `[::1]`) with no fragments or embedded credentials.
   - Consent page (`/oauth/authorize`) enforces a per-response nonce CSP (`default-src 'none'; script-src 'nonce-...'`) and requires matching a 6-character code in the local dashboard.

2. **Scoped Ephemeral Tokens (`emcp_et_*`) (Recommended for temporary access):**
   - Minted via the local dashboard (`Security → Scoped Ephemeral Tokens`) or `POST /api/ephemeral-tokens/create`.
   - Stored **strictly as SHA-256 hashes in RAM** (never persisted to disk); automatically expire after `1–1440` minutes and are revocable individually or globally.

3. **Master Token (`~/.easy-mcp/keys.json` & `token`):**
   - 192-bit random hex (`crypto.randomBytes(24)`), constant-time comparison (`crypto.timingSafeEqual`).
   - **URL query auth (`?token=`) is disabled by default** (`server/index.js`). Only pass `--allow-query-token` if a legacy client requires it.
   - Path token `/mcp/<token>` remains supported for connectors that cannot set `Authorization: Bearer` headers, but **the URL is the credential** — treat it like a password and prefer OAuth 2.1 or `Authorization: Bearer`.

4. **RAM-Only SSE Session Tokens:**
   - Bound to a single active SSE stream (`sessionId`), inheriting the originating token's exact scope and revoked when the stream closes.

---

## 3. Local Dashboard Hardening

- **Loopback-only HTTP bind:** `server.listen(PORT, '127.0.0.1')`.
- **Tunnel-header isolation:** `isLocalAdminRequest()` (`server/security.js`) requires a loopback `Host` header AND the complete absence of proxy/tunnel headers (`cf-connecting-ip`, `cf-ray`, `x-forwarded-for`, `x-forwarded-host`, `forwarded`, `tailscale-user-login`). Requests arriving via Cloudflare or Tailscale receive `404` on `/`, `/dashboard`, and `/api/*`.
- **Per-process admin secret:** Every `/api/*` call requires `X-Easy-Mcp-Admin: <256-bit random hex>`, injected only into loopback-served HTML.
- **Browser-to-localhost protections:** Rejects `Access-Control-Request-Private-Network: true`, enforces `Host` allowlist (`hostAllowed`), blocks cross-site non-GET requests (`Sec-Fetch-Site: cross-site`), and does **not** emit CORS headers on admin routes.
- **Content Security Policy:** Dashboard HTML serves:
  `default-src 'self'; script-src-elem 'self'; script-src-attr 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`
- **No external assets:** Google Fonts `<link>` tags have been removed; the dashboard makes zero third-party network requests.

---

## 4. Filesystem, Secret Guard & `.easy-mcpignore`

- **Folder Jail (ON by default):** `resolveCanonicalPath()` (`server/security.js`) resolves symlinks along every segment — including dangling symlinks — preventing symlink-based escape for both reads and writes. On Windows, NTFS Alternate Data Streams (`:stream`) and trailing dots/spaces are rejected.
- **Secret Guard (ON by default):**
  - Blocks `.env`, `.env.*` (allowing `.env.example`/`.sample`/`.template`/`.dist`/`.defaults`/`.schema`), private keys (`.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.kdbx`), SSH/AWS credentials (`.ssh/*`, `.aws/credentials`), `id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`, `.npmrc`, `.pypirc`, `.netrc`, `.htpasswd`, `.pgpass`, `master.key`, and `credentials.yml.enc`.
  - Prevents directory-rename smuggling via recursive inspection (`assertDirHasNoSensitiveFiles`).
  - Blocks writing `.git`, `.gitmodules`, `.gitattributes` whenever shell is disabled or token lacks `mcp:shell`.
  - Redacts protected files from `git diff` and `git show` (including `HEAD:.env` and raw blob/tree SHAs).
- **Per-Project `.easy-mcpignore`:**
  - Any `.easy-mcpignore` file in the project root extends Secret Guard with custom glob patterns (hot-reloaded on file change, max 1,000 rules, max 256 KB, UTF-8 or UTF-16 with BOM, `[...]` classes supported, `!` exceptions not supported). If the file exists but cannot be fully applied, all AI file access is blocked and the dashboard says why.
  - Enforced uniformly across file read/write/edit/move/delete, `search_files` (ripgrep, git-grep, and JS fallback), `git diff`, and `git show`.
  - **Read-only to the AI:** MCP file tools cannot create, edit, move, or delete `.easy-mcpignore` (`assertNotGuardConfig`); only you can, by editing it outside MCP. Shell commands are not covered by this check, so leave Shell off if you rely on these rules.

---

## 5. Interactive Per-Call Approval Gate (`--confirm-writes`)

When enabled via CLI (`--confirm-writes`), environment (`EASY_MCP_CONFIRM_WRITES=1`), or the dashboard Security drawer:

- Read-only tools (`read_file`, `search_files`, `git`, `list_directory`, etc.) continue uninterrupted.
- Sensitive operations (`write_file`, `write_files`, `edit_file`, `edit_files`, `delete_file`, `move_file`, `create_directory`, `execute_command`, `background_job`, `run_preset`, `set_project`, `execute`, `fetch_url`, and `batch` calls containing any of these) pause up to 120 seconds and present an **Approve Once / Deny** modal in the local dashboard. The modal shows the complete arguments (secrets redacted, invisible characters made visible), and Approve is disabled until they have loaded.
- While the dashboard tab is in the background, its title changes when an approval is waiting. Desktop notifications can be turned on in the Security drawer. A closed dashboard tab cannot alert you.
- Denying, timing out, disconnecting, or restarting fails closed without modifying disk.

---

## 6. Execution Sandboxing & Process Hygiene

- **Arbitrary Shell OFF by default:** `execute_command` is hidden and rejected unless `--enable-shell` is passed or toggled in the dashboard.
- **Allowlisted Presets (`run_preset`):** Stored exclusively outside the repo in `~/.easy-mcp/config.json`; tokenized with `shell: false`, rejecting shell metacharacters (`&&`, `||`, `;`, `|`, `>`, `<`, `` ` ``, `$()`).
- **CLI Sandbox (`cli_restricted` profile):**
  - Resolves symlinks (`fs.realpathSync`) before checking against a 28-binary shell/host denylist (`cmd`, `powershell`, `pwsh`, `bash`, `sh`, `zsh`, `fish`, `dash`, `wsl`, `busybox`, `env`, `ssh`, `rundll32.exe`, `mshta.exe`, etc.).
  - Rejects **bare scripting interpreters** (`python`, `node`, `perl`, `ruby`, `php`, `awk`) when `defaultArgs` is empty or ends with an eval flag (`-c`, `-e`, `--eval`, `-p`, etc.), unless explicitly confirmed with `allowShellBinary: true`.
- **Windows `.cmd`/`.bat` Hardening (`server/tools/shared/runner.js`):**
  - Resolves `npm.cmd`/`npx.cmd` directly to `node npm-cli.js` (bypassing `cmd.exe`).
  - For other `.cmd`/`.bat` shims, rejects `[\r\n\0&|<>^%!"]` in paths and arguments and quotes whitespace and `cmd.exe` batch delimiters (`,`, `;`, `=`, `(`, `)`).
- **Environment Scrubbing:** `buildSafeChildEnv()` strips all `EASY_MCP_*` environment variables from every child process (shell, git, search, presets, CLI tools).

---

## 7. SSRF, Rate Limiting & Tunnel Security

- **`fetch_url` SSRF Pinning (`server/tools/core/web.js`):**
  - Requires `https://`, blocks embedded credentials, rejects private/loopback/link-local/CGNAT (`100.64.0.0/10`)/RFC1918/IPv4-mapped IPv6/ULA addresses before connecting, pins resolved IPs via a custom `lookup` callback to prevent DNS rebinding, and re-validates every redirect hop (max 5 hops, 500 KB cap).
- **Tunnel-Mode-Aware Rate Limiting (`server/security.js`, `server/index.js`):**
  - `cf-connecting-ip` is trusted only when `tunnelMode === 'cloudflare'`; `x-forwarded-for` uses the **rightmost** hop only when a tunnel is active; direct loopback mode ignores forwarded headers entirely.
  - Per-key checks run before auth; the global unauthenticated-failure cap (`60/min`) applies only to unauthenticated/failed requests so internet scanners cannot DoS an active authenticated session.
- **Tunnel Supply Chain & Idle Auto-Stop (`server/tunnel.js`, `server/hardening.js`):**
  - `cloudflared` downloads enforce an HTTPS redirect host allowlist (`github.com` / `*.githubusercontent.com`), mandatory SHA-256 verification, tar-slip entry validation before extraction, `--no-same-owner`, and optional `EASY_MCP_CLOUDFLARED_VERSION` + `EASY_MCP_CLOUDFLARED_SHA256` pinning.
  - `--tunnel-idle-minutes <n>` automatically shuts down Cloudflare/Tailscale tunnels after `n` minutes of MCP inactivity.

---

## 8. Secret Storage, Windows ACLs & Audit Logging

- **File Permissions:** All files in `~/.easy-mcp/` (`token`, `keys.json`, `config.json`, `oauth-clients.json`, `oauth-tokens.json`, `audit.jsonl`) are written atomically with mode `0600` inside a `0700` directory on POSIX, and tightened to the current user's **SID** via `icacls /inheritance:r /grant:r "*<SID>:F"` on Windows (`tightenWin32Acl`).
- **In-Memory Redaction:** Master tokens, `ADMIN_SECRET`, and ephemeral tokens are registered with `redactLogSecrets()`, which scrubs `serverLogs`, `fullArgs`, `fullError`, `fullResult`, `summary`, approval previews, and audit logs.
- **Optional Persistent Audit Log:** Enable with `--audit-log` (or dashboard toggle) to append redacted JSONL records to `~/.easy-mcp/audit.jsonl` (auto-rotated at 5 MB with 1 backup).

---

## 9. Residual Risks (Honest Limitations)

1. **Master keys in `keys.json` are plaintext on disk** (protected by `0600` / Windows SID ACLs, not OS Keychain encryption). Any local process running as your user account can read `~/.easy-mcp/`.
2. **Public Quick Tunnel metadata:** Cloudflare Quick Tunnel terminates TLS at Cloudflare's edge and forwards MCP traffic over Cloudflare's network. For private-network-only access, use `--no-tunnel` or Tailscale within your tailnet.
3. **Undo snapshots in RAM:** `server/snapshots.js` holds up to 20 MB of previous file buffers in process memory for 1-click Undo; cleared on soft/hard restart or process exit.
4. **Arbitrary Shell when enabled:** Turning Shell ON intentionally grants the AI arbitrary command execution as your OS user, which bypasses Folder Jail and Secret Guard. Keep it OFF unless actively needed.
