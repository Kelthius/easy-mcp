# Easy MCP (Hardened Fork)

[![CI](https://github.com/Kelthius/easy-mcp/actions/workflows/ci.yml/badge.svg?query=branch%3Ahardened)](https://github.com/Kelthius/easy-mcp/actions/workflows/ci.yml?query=branch%3Ahardened)
[![Node >= 18](https://img.shields.io/badge/Node-%3E%3D%2018-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Connect a single local project folder to web AI clients over official Model Context Protocol (MCP) — zero dependencies, hardened by default, with a local-only control dashboard.**

> Hardened fork of [`doc-shashank/easy-mcp`](https://github.com/doc-shashank/easy-mcp) (branched from `v2.7.1`, commit `f95e763`), preserving 100% MCP client compatibility while closing audit-identified security gaps and adding enterprise-grade local guardrails.

> **New here? Follow the [10-minute step-by-step Tutorial](docs/TUTORIAL.md)** — local-only first run, `.easy-mcpignore`, client setup, approval gate, safe testing, and troubleshooting.

---

## Why This Fork Exists

Web AI interfaces (**Claude Web**, **ChatGPT**, **Gemini Web**) and local IDEs (**Antigravity**, **Gemini CLI**, **Cursor**) support connecting to custom MCP servers, allowing your AI assistant to work on local files using its own official subscription — **without browser automation, cookie harvesting, or undocumented API wrappers**.

This hardened fork keeps upstream's zero-dependency Node.js architecture and 39-tool workflow engine, while adding defense-in-depth protections for real-world local & tunneled use:

| Security / Reliability Layer | Upstream `v2.7.1` | Hardened Fork (`hardened`) |
|---|---|---|
| **Dashboard CSP** | `frame-ancestors 'none'` only | Strict `default-src 'self'; script-src-elem 'self'; script-src-attr 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'` |
| **External Phone-Home** | GitHub update check every launch + Google Fonts on dashboard | **Zero silent network calls**: Google Fonts removed; update check opt-in (`--check-updates`) |
| **URL Query Token (`?token=`)** | Accepted on all routes | **Disabled by default** (`--allow-query-token` opt-in; RAM-only SSE session tokens unaffected) |
| **Scoped Ephemeral Tokens** | Permanent master token or OAuth 2.1 | One-click **TTL-expiring, scoped tokens** (`mcp:read`, `mcp:write`, `mcp`), stored as SHA-256 hashes in RAM only |
| **Prompt-Injection Defense** | OAuth consent + manual toggles | Optional **Interactive Dashboard Approval Gate** (`--confirm-writes`) pausing writes, shell, and `fetch_url` for human confirmation |
| **Custom Secret Guard** | Fixed extension/basename denylist | Built-in Secret Guard **plus per-project `.easy-mcpignore`** enforced across file tools, `search_files`, `git diff`, and `git show` |
| **In-Memory Secret Redaction** | Redacted `fullResult` only | Redacts `fullArgs`, `fullError`, `fullResult`, and `summary` in `recentCalls` + approval previews |
| **Windows File Permissions** | POSIX `chmod 0600` skipped on `win32` | **SID-based NTFS ACL tightening (`icacls`)** on `~/.easy-mcp/`, keys, tokens, OAuth state, and audit logs |
| **Rate-Limit & Anti-DoS** | Global cap could lock out valid clients; untrusted proxy headers | Tunnel-mode-aware client IP extraction (rightmost `X-Forwarded-For`); unauthenticated scanner floods cannot DoS authenticated sessions |
| **CLI Sandbox Guard** | 14-shell basename denylist | Symlink-resolved denylist (`28` shells/hosts) **+ bare scripting interpreter guard** (`python`/`node`/`perl`/`ruby`/`php`/`awk`) + Windows `.cmd` delimiter quoting |
| **Tunnel Hygiene** | Unpinned `cloudflared` latest; stays open indefinitely | GitHub redirect host allowlist + `tar`-slip inspection + optional `EASY_MCP_CLOUDFLARED_VERSION`/`SHA256` pinning + **Tunnel Idle Auto-Stop** (`--tunnel-idle-minutes`) |
| **Audit Trail** | RAM-only call history | Optional rotated, redacted **JSONL audit log** (`--audit-log` → `~/.easy-mcp/audit.jsonl`) |

---

> **Several AI plans?** `node delegate.js quota` shows what is left, and `node delegate.js run "task"` hands work to another plan. See the [Delegation Guide](docs/DELEGATION.md).

---

## Client Compatibility Matrix

| Client | Auth method | Recommended link mode |
|---|---|---|
| **Claude Web** | OAuth 2.1 (6-char code match) | Cloudflare Quick Tunnel — bare `/mcp` URL, no token in URL |
| **ChatGPT** | OAuth 2.1 (6-char code match) | Cloudflare Quick Tunnel — bare `/mcp` URL, no token in URL |
| **Gemini Web** | OAuth 2.1 (6-char code match) | Cloudflare Quick Tunnel — bare `/mcp` URL, no token in URL |
| **Antigravity** | Scoped ephemeral token (`Authorization: Bearer`) | Local loopback (`--no-tunnel`) or tunnel when remote |
| **Gemini CLI** | Scoped ephemeral token (`Authorization: Bearer`) | Local loopback (`http://127.0.0.1:9494/mcp`) |
| **Cursor** | Scoped ephemeral token (`Authorization: Bearer`) | Local loopback or tunnel (`mcpServers` JSON in Tutorial Step 3) |

Web apps limit custom MCP servers by plan, country, or account type: see [which plans allow it](docs/DELEGATION.md#1-check-that-the-plan-allows-it).

See [docs/TUTORIAL.md](docs/TUTORIAL.md) Step 3 for concrete per-client setup, including the OAuth verification-code flow and ready-to-paste JSON snippets.

---

## Quick Start

**Requirements:** Node.js `>= 18`. Zero `npm install` needed.

```bash
git clone https://github.com/Kelthius/easy-mcp.git easy-mcp-hardened
cd easy-mcp-hardened

# Recommended: start locally first (no public tunnel) to inspect the dashboard
node easy-mcp.js /path/to/your/project --no-tunnel

# Standard remote web-AI session with Cloudflare Quick Tunnel + 60m idle auto-stop + interactive write confirmation
node easy-mcp.js /path/to/your/project --tunnel-idle-minutes 60 --confirm-writes --audit-log

# Persistent HTTPS URL via Tailscale Funnel
node easy-mcp.js /path/to/your/project --funnel --tunnel-idle-minutes 60
```

Your browser opens the **loopback-only dashboard** at `http://127.0.0.1:9494/`.

### Connecting an AI Client

1. **OAuth 2.1 (Recommended — no token in URL):**
   - Copy the bare `/mcp` URL (`URL Only · OAuth 2.1`) and paste it into your AI client's Custom MCP Connector settings.
   - Verify the 6-character confirmation code in the local dashboard modal and click **Yes — Approve Access**.
2. **Scoped Ephemeral Token (Recommended for quick read-only reviews):**
   - Open **Security → Scoped Ephemeral Tokens**, choose `Read Only (mcp:read)` and a TTL (e.g. `1 hour`), click **Mint Token**, and pass it as `Authorization: Bearer <token>`.
3. **Direct Master Token (Fallback for clients without OAuth/headers):**
   - Use `/mcp/<token>` only when a client cannot send `Authorization: Bearer` headers. Keep the link strictly private — anyone holding it has the same access as the AI.

---

## Default Safety Posture

Out of the box, Easy MCP starts with restrictive defaults:

- **Loopback-only HTTP bind:** Listens strictly on `127.0.0.1` (`server/index.js`). Admin routes (`/`, `/dashboard`, `/api/*`) reject any request containing tunnel/proxy headers or a non-loopback `Host`, and all `/api/*` endpoints require the per-process `X-Easy-Mcp-Admin` secret.
- **Folder Jail: ON** — Resolves symlinks and dangling symlinks along every path component; blocks path traversal and Windows NTFS Alternate Data Streams (`:stream`).
- **Secret Guard: ON** — Blocks reading, writing, searching, and git-diffing `.env*`, private keys (`.pem`, `.key`, `id_rsa`, `id_ed25519`), `.ssh/`, `.aws/credentials`, `.npmrc`, `.netrc`, and any custom patterns in `.easy-mcpignore`.
- **Arbitrary Shell: OFF** — `execute_command` is disabled unless you pass `--enable-shell` or toggle it in the dashboard. Use **Profiles** (`C#`, `Rust`, `Node.js`, `Python`, `CLI Sandbox`) or **Allowlisted Presets** (`run_preset`, `shell: false`) instead.
- **No silent outbound calls** — No telemetry, no Google Fonts, no launch-time GitHub checks unless `--check-updates` is explicitly enabled.

---

## Per-Project `.easy-mcpignore`

Drop a `.easy-mcpignore` file in your project root to extend Secret Guard with project-specific patterns (`.gitignore`-style syntax, up to 1,000 rules, hot-reloaded automatically):

```gitignore
# Protect cloud credentials, Terraform state, and local DBs
service-account*.json
*.tfstate
*.sqlite
private_vault/
/internal-keys.yaml
```

Matched files are blocked across `read_file`, `write_file`, `edit_file`, `move_file`, `delete_file`, `search_files` (ripgrep, git-grep, and JS fallback), `git diff`, and `git show`.

---

## Honest Outbound Network Disclosure

When running Easy MCP, the **only** possible outbound network connections are:

1. **Tunnel transport (only when tunnel is enabled):** `cloudflared` (Cloudflare Quick Tunnel) or `tailscale funnel` forwards public HTTPS requests to `127.0.0.1:<port>`. Use `--no-tunnel` for 100% offline local operation.
2. **One-time `cloudflared` download (only if Cloudflare mode is selected and `cloudflared` is not installed):** Downloads from `github.com` / `*.githubusercontent.com` with mandatory SHA-256 verification and tar-slip checks. Supports explicit version/hash pinning via `EASY_MCP_CLOUDFLARED_VERSION` + `EASY_MCP_CLOUDFLARED_SHA256`.
3. **AI-directed `fetch_url` tool (only when invoked by a connected AI):** Strictly `https://` only, embedded credentials rejected, DNS-pinned against private/loopback/link-local/CGNAT IPv4 & IPv6 ranges. Can be disabled in the dashboard or gated behind `--confirm-writes`.
4. **Opt-in update check (OFF by default):** Only hits `api.github.com` if you pass `--check-updates` or set `EASY_MCP_CHECK_UPDATES=1`.

---

## Documentation

| Document | Contents |
|---|---|
| [docs/TUTORIAL.md](docs/TUTORIAL.md) | Complete hands-on tutorial: install, local-only run, `.easy-mcpignore`, all client setups, approval gate, safe testing, production hygiene, troubleshooting |
| [docs/DELEGATION.md](docs/DELEGATION.md) | Hand tasks to your other AI plans (Gemini, Codex, Claude) with `delegate.js`, a ready-made skill, or a web chat |
| [docs/SECURITY.md](docs/SECURITY.md) | Complete threat model, auth flows, defense-in-depth architecture, and egress audit |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | System diagram, request lifecycle, module map, and `~/.easy-mcp/` storage model |
| [docs/CLI_OPTIONS.md](docs/CLI_OPTIONS.md) | Complete CLI flags and environment variables reference |
| [docs/TOOLS.md](docs/TOOLS.md) | All 39 MCP tools, scopes, output budgets, and safety boundaries |
| [docs/PROFILES.md](docs/PROFILES.md) | Ecosystem profiles (`C#`, `Rust`, `Node.js`, `Python`), CLI Sandbox, and REPL engine |
| [docs/HARDENING_CHANGELOG.md](docs/HARDENING_CHANGELOG.md) | Detailed breakdown of every security fix and feature added in this fork |
| [SECURITY.md](SECURITY.md) | Vulnerability reporting policy |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development workflow, zero-dependency rules, and PR security checklist |

---

## Testing

```bash
node --test --test-concurrency=2 test/*.test.js
```

Security hardening is covered by [test/hardening.test.js](test/hardening.test.js) and [test/must-fix.test.js](test/must-fix.test.js), delegation by [test/delegate.test.js](test/delegate.test.js), alongside the full upstream regression suite.

---

## Attribution & License

Original project by Anh Phong / [`doc-shashank/easy-mcp`](https://github.com/doc-shashank/easy-mcp). Licensed under the [MIT License](LICENSE).
