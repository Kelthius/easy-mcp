# CLI Options & Environment Variables

```bash
node easy-mcp.js [project-folder] [options]
```

If `[project-folder]` is omitted, Easy MCP serves the current working directory. `--help` lists the main options. An unknown or misspelled option stops the start.

---

## Core & Tunnel Flags

| Flag | Environment Variable | Default | Description |
|---|---|---|---|
| `--port <n>` | `EASY_MCP_PORT` | `9494` | Local loopback HTTP port (`127.0.0.1:<port>`). Automatically finds the next free port if busy. |
| `--cloudflare` | `EASY_MCP_TUNNEL=cloudflare` | *(default)* | Expose MCP via Cloudflare Quick Tunnel (ephemeral `*.trycloudflare.com` HTTPS URL). |
| `--funnel` | `EASY_MCP_TUNNEL=funnel` | Off | Expose MCP via Tailscale Funnel (persistent `*.ts.net` HTTPS URL). |
| `--no-tunnel` | `EASY_MCP_TUNNEL=none` | Off | Local-only mode (`127.0.0.1` only, zero outbound tunnel traffic). |
| `--tunnel-idle-minutes <n>` | `EASY_MCP_TUNNEL_IDLE_MINUTES` | `0` (off) | Auto-stop Cloudflare/Tailscale tunnel after `n` minutes (`1–1440`) of MCP inactivity while keeping the local dashboard alive. |
| `--no-open` | — | Off | Do not auto-open the dashboard in your default browser on launch. |

---

## Security & Hardening Flags

| Flag | Environment Variable | Default | Description |
|---|---|---|---|
| `--read-only` | `EASY_MCP_READ_ONLY=1` | Off | Disable all file mutations and command execution tools. |
| `--enable-shell` | `EASY_MCP_ENABLE_SHELL=1` | Off | Enable arbitrary `execute_command` shell execution (OFF by default). |
| `--allow-secrets` | `EASY_MCP_PROTECT_SECRETS=0` | Off (Secret Guard ON) | Disable Secret Guard and `.easy-mcpignore` blocking. |
| `--dangerously-skip-jail` | `EASY_MCP_SKIP_JAIL=1` | Off (Jail ON) | Disable Folder Jail so tools can access outside the project root. |
| `--confirm-writes` | `EASY_MCP_CONFIRM_WRITES=1` | Off | Pause writes, edits, deletes, moves, shell commands, CLI executions, and `fetch_url` calls until manually approved in the local dashboard. |
| `--audit-log` | `EASY_MCP_AUDIT_LOG=1` | Off | Write redacted JSONL tool-call audit records to `~/.easy-mcp/audit.jsonl` (rotated at 5 MB, `0600` / Windows SID ACL). |
| `--allow-query-token` | `EASY_MCP_ALLOW_QUERY_TOKEN=1` | Off | Opt-in legacy `?token=<token>` query string authentication (disabled by default to prevent URL log leakage). |
| `--token <token>` | `EASY_MCP_TOKEN` | Saved key | Override the runtime master token (12–256 URL-safe chars) without modifying `~/.easy-mcp/keys.json`. |
| `--rotate-token` | — | Off | Immediately generate a new master token and revoke saved OAuth clients/tokens before startup. |
| `--check-updates` | `EASY_MCP_CHECK_UPDATES=1` | Off | Opt-in check against GitHub releases on launch (zero update pings by default). |

---

## Advanced Environment Variables

| Variable | Description |
|---|---|
| `EASY_MCP_HOME` | Override state directory (default: `~/.easy-mcp`). |
| `EASY_MCP_CLOUDFLARED_VERSION` | Pin an exact `cloudflared` release tag (e.g. `2025.4.0`). Must be paired with `EASY_MCP_CLOUDFLARED_SHA256`. |
| `EASY_MCP_CLOUDFLARED_SHA256` | Expected 64-char hex SHA-256 checksum for the pinned `cloudflared` platform asset. |
| `EASY_MCP_PROJECT` | Override initial project root path. |

---

## Examples

```bash
# Maximum local-only safety (zero external network, read-only)
node easy-mcp.js ./my-repo --no-tunnel --read-only

# Hardened remote session with 60-minute tunnel auto-stop, interactive write approval, and audit logging
node easy-mcp.js ./my-repo --tunnel-idle-minutes 60 --confirm-writes --audit-log

# Pin cloudflared download to a specific verified release
EASY_MCP_CLOUDFLARED_VERSION=2025.4.0 \
EASY_MCP_CLOUDFLARED_SHA256=<64-hex-sha256> \
node easy-mcp.js ./my-repo --cloudflare
```
