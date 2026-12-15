# Architecture Overview

Easy MCP is a zero-dependency Node.js application composed of a lightweight launcher (`easy-mcp.js`), an HTTP/MCP composition root (`server/index.js`), and focused security, transport, profile, and tool modules.

---

## System Topology

```mermaid
flowchart LR
    AI["Web / IDE AI Client<br/>(Claude, ChatGPT, Gemini, Antigravity)"]
    Tunnel["Optional Public Tunnel<br/>(Cloudflare Quick Tunnel / Tailscale Funnel)"]
    HTTP["HTTP Server (127.0.0.1:9494)<br/>server/index.js"]
    Dash["Local Web Dashboard<br/>(Loopback + X-Easy-Mcp-Admin)"]
    Hard["Hardening Controls<br/>server/hardening.js<br/>(Ephemeral Tokens, Approval Gate,<br/>Audit Log, Idle Watchdog)"]
    Guard["Security Guard<br/>server/security.js<br/>(Folder Jail, Secret Guard,<br/>.easy-mcpignore, SSRF, ACLs)"]
    Tools["39 MCP Tools + Profiles<br/>server/tools/* & cli-runner.js"]
    FS["Single Local Project Folder"]

    AI -->|"HTTPS (OAuth 2.1 / Bearer)"| Tunnel
    Tunnel -->|"HTTP to 127.0.0.1"| HTTP
    AI -.->|"Direct loopback (--no-tunnel)"| HTTP
    Dash <-->|"Loopback only + SSE /api/events"| HTTP
    HTTP --> Hard
    HTTP --> Guard
    HTTP --> Tools
    Tools --> Guard
    Guard --> FS
```

---

## Module Map

| Path | Responsibility |
|---|---|
| `easy-mcp.js` | CLI launcher: parses flags, manages PID cleanup, generates/loads initial master token with `0600`/Win32 ACLs, spawns `server/index.js`, opens local browser, optional `--check-updates` |
| `server/index.js` | Composition root: HTTP server (`127.0.0.1`), host/tunnel-header gating, rate limiting, auth verification, MCP Streamable HTTP & legacy SSE transport, `/api/*` admin control plane, SSE dashboard push |
| `server/security.js` | `createPathGuard` (Folder Jail, symlink canonicalization, Secret Guard, `.easy-mcpignore`), SSRF IPv4/IPv6 classifiers, tunnel-aware `getClientRateKey`, sliding-window rate limiter, `tightenWin32Acl`, preset parser, env scrubbing |
| `server/hardening.js` | `createEphemeralTokenStore` (RAM-only hashed scoped TTL tokens), `createAuditLogger` (redacted rotated JSONL), `createApprovalGate` (interactive human confirmation for sensitive tools), `createTunnelIdleWatchdog` |
| `server/oauth.js` | OAuth 2.1 server (`/.well-known/*`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`), PKCE `S256`, 4-tier scope model, hashed token/secret persistence, nonce-CSP consent page |
| `server/tunnel.js` | Cloudflare Quick Tunnel & Tailscale Funnel lifecycle, SHA-256-verified `cloudflared` installer with redirect host allowlist & tar-slip checks |
| `server/profiles.js` | Built-in (`default`, `csharp`, `rust`, `node`, `python`, `cli_restricted`) & custom tool profiles, project pinning, shell & bare-interpreter denylist |
| `server/cli-runner.js` | Structured 3-mode (`oneshot`, `repl`, `auto`) allowlisted CLI execution engine with bounded transcripts & idle cleanup |
| `server/snapshots.js` | 20 MB in-memory ring buffer storing pre-edit file snapshots for atomic 1-click Undo / partial batch revert |
| `server/folder-picker.js` | Native OS folder & file picker dialogs (macOS AppleScript, Windows PowerShell/WinForms, Linux zenity/kdialog) |
| `server/tools/` | 39 self-describing MCP tools across `core/` (files, edit, search, git, shell, web, batch, cli), `profiles/` (`dotnet`, `cargo`, `node`, `python`), and `shared/` (`edit-engine`, `runner`, `fs-helpers`, `output`, `validation`) |
| `dashboard/` | Zero-framework vanilla HTML/CSS/JS local control plane (`index.html`, `app.js`, `style.css`), zero external network dependencies |

---

## Request Lifecycle

1. **URL & Host Hardening (`server/index.js`):** Rejects malformed URLs, Private Network Access preflights (`Access-Control-Request-Private-Network`), invalid `Host` headers (`hostAllowed`), and cross-site loopback mutations (`Sec-Fetch-Site: cross-site`).
2. **Route Split:**
   - **Admin Routes (`/`, `/dashboard`, `/dashboard/*`, `/api/*`):** Must pass `isLocalAdminRequest()` (loopback `Host` + zero proxy/tunnel headers). All `/api/*` routes additionally require `X-Easy-Mcp-Admin === ADMIN_SECRET`.
   - **Public OAuth Routes (`/.well-known/*`, `/oauth/*`):** Rate-limited and handled by `server/oauth.js`.
   - **Protected MCP Routes (`/mcp`, `/sse`, `/messages`, `/call`):**
     1. Compute tunnel-mode-aware `rateKey` (`getClientRateKey`).
     2. Check per-key brute-force limit (`checkKeyOnly`).
     3. Authenticate credential (`authorized`: Master Token, RAM-only SSE session token, hashed Ephemeral Token, or hashed OAuth 2.1 Bearer token).
     4. On auth failure, check full global+per-key limit and record failure.
3. **Tool Dispatch:**
   - Validate JSON-RPC schema & `Mcp-Session-Id` / protocol version.
   - Enforce active Profile visibility, `READ_ONLY`, `DISABLE_SHELL`, and token OAuth/ephemeral scope (`mcp:read`, `mcp:write`, `mcp:shell`, `mcp`).
   - If `CONFIRM_WRITES` is ON and the call is sensitive (`requiresApprovalForCall`), pause and await human decision via `/api/approvals/decide`.
   - Execute tool inside `pathGuard` + `snapshots` + output budget caps.
   - Record redacted metadata to `recentCalls`, live console, and optional `audit.jsonl`.

---

## Local State Directory (`~/.easy-mcp/`)

All persisted state lives outside your project folder (override with `EASY_MCP_HOME`), created with `0700` (POSIX) / current-user SID ACLs (Windows):

| File | Permissions | Contents |
|---|---|---|
| `token` | `0600` / SID ACL | Active master token |
| `keys.json` | `0600` / SID ACL | Named saved master keys |
| `config.json` | `0600` / SID ACL | Presets, disabled tools, hardening toggles (`auditLogEnabled`, `confirmWrites`, `tunnelIdleMinutes`) |
| `oauth-clients.json` | `0600` / SID ACL | Approved OAuth 2.1 clients (secrets stored as SHA-256 hashes) |
| `oauth-tokens.json` | `0600` / SID ACL | Active OAuth tokens keyed by SHA-256 hash (no plaintext tokens) |
| `profiles.json` | `0600` / SID ACL | Saved Tool Call Profiles & project bindings |
| `recent-projects.json` | `0600` / SID ACL | Last 12 opened project paths |
| `server.pid` | `0600` | Running server & tunnel PIDs for safe restart cleanup |
| `audit.jsonl` (+ `.1`) | `0600` / SID ACL | Optional redacted JSONL tool-call audit log (5 MB rotation) |
| `bin/cloudflared*` | `0755` | SHA-256-verified `cloudflared` binary (only if Cloudflare tunnel used) |
