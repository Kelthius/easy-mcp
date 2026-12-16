# Easy MCP — Hands-On Tutorial

A complete, step-by-step walkthrough for the hardened fork of Easy MCP. By the end you will have connected an AI client to a local project folder, locked down sensitive files, reviewed changes behind an interactive approval gate, run tests without enabling arbitrary shell, and handled the common production pitfalls.

> **New here? You are in the right place.** Steps 1–3 get you connected in about ten minutes. Everything after that is hardening you can adopt incrementally.

---

## Prerequisites & Installation

You need:

- **Node.js `>= 18`** — check with:
  ```bash
  node --version
  ```
- **Zero `npm install`** — this project has no runtime dependencies. `package.json` declares none, and CI verifies that on every run.

Clone the hardened fork (branch `hardened`) and confirm the entry point:

```bash
git clone https://github.com/Kelthius/easy-mcp.git easy-mcp-hardened
cd easy-mcp-hardened
node --check easy-mcp.js
node --check server/index.js
```

Optional tools (detected automatically, never required):

- `git` — enables the `git` tool, `git grep` search backend, and submodule awareness.
- `rg` (ripgrep) — enables the fast search backend. Without it, search falls back to a built-in JS walker.
- `cloudflared` — downloaded automatically on first Cloudflare tunnel use, with SHA-256 verification (see Step 7). Pre-installed is faster.
- `tailscale` — only needed for the persistent Tailscale Funnel mode (Step 7).

> **One project folder at a time.** The server jails every tool call to a single project root. Change projects from the dashboard later, or restart with a different folder.

---

## Step 1: Local-Only First Run (`--no-tunnel`)

Start without exposing anything to the internet. This is the correct first run:

```bash
node easy-mcp.js /path/to/your/project --no-tunnel
```

Easy MCP binds strictly to loopback (`127.0.0.1`) and opens the dashboard in your default browser:

```
http://127.0.0.1:9494/
```

(If port `9494` is busy, the server prints an error telling you to stop the other instance or pass `--port <n>` — see Troubleshooting.)

### Verify the secure defaults

In the dashboard, confirm the startup posture:

| Default | Expected state | Where to check |
|---|---|---|
| **Folder Jail** | **ON** | Security drawer — paths resolve through symlink canonicalization; escapes are rejected |
| **Secret Guard** | **ON** | Security drawer — `.env*`, keys, `.ssh/`, `.aws/credentials`, `.npmrc`, `.netrc` are blocked |
| **Arbitrary Shell** | **OFF** | `execute_command` is hidden/disabled until you explicitly enable it |

If all three match, your first run is already safer than upstream defaults. No telemetry, no update checks, and no third-party assets load from the dashboard.

### Explore the dashboard (2 minutes)

- **Connection panel** — copyable MCP URLs (OAuth 2.1 bare `/mcp` vs. token URLs) and tunnel controls.
- **Tool feed** — every call from a connected AI appears live, with diffs and 1-click Undo.
- **Security drawer** — jail/secret/shell toggles, scoped token minting, approval gate.
- **Profiles drawer** — ecosystem tools (Node/Python/Rust/C#), CLI Sandbox, presets.

Leave the server running; you will reuse this same instance through the next steps.

---

## Step 2: Locking Down Sensitive Files with `.easy-mcpignore`

Secret Guard ships with a built-in denylist. `.easy-mcpignore` extends it per-project — drop the file in your project root and rules hot-reload automatically (up to 1,000 patterns, `.gitignore`-style syntax).

Create `.easy-mcpignore` in `/path/to/your/project`:

```gitignore
# Protect cloud credentials, Terraform state, and local databases
service-account*.json
*.tfstate
*.tfstate.backup
*.sqlite
*.db
private_vault/
internal/
secrets.yaml
/root-only.yaml
.env.local
*.pem
```

Pattern rules worth knowing:

- `name` matches at any depth (`config/service-account.json` is blocked too).
- `dir/` blocks the whole subtree.
- `/name` anchors to the project root only.
- `*` matches within one path segment; `**` spans segments.

### Verify the block actually works

Ask your AI client (or use it yourself via the dashboard tool playground) to:

1. `read_file` on `secrets.yaml` → expected: `Access to sensitive file "secrets.yaml" is blocked by Secret Guard…`
2. `search_files` for a string that only exists in `private_vault/` → expected: no hits from that file, plus a `[note: skipped N protected secret file(s)]` trailer.
3. `git` with `action: "diff"` on a modified `*.tfstate` → expected: the file is omitted with `[note: omitted N protected secret file(s)]`.

Matching files are blocked across `read_file`, `write_file`, `edit_file`, `move_file`, `delete_file`, `search_files` (ripgrep, git-grep, and JS fallback), `git diff`, and `git show`.

> To temporarily disable protection for a trusted local experiment, use the dashboard's "Protect Secrets" toggle or `--allow-secrets`. Leave it ON for anything tunneled.

---

## Step 3: Connecting Your AI Client

Easy MCP supports three credential styles. Pick per client:

| Method | How it works | Best for |
|---|---|---|
| **OAuth 2.1** (recommended) | Bare `/mcp` URL; client redirects to a consent page; you match a 6-character code in the local dashboard and approve | Claude Web, ChatGPT, Gemini Web — no token in any URL |
| **Scoped Ephemeral Token** | Short-lived `emcp_et_*` token minted in the dashboard, sent as `Authorization: Bearer …` | Quick safe reviews (`mcp:read`, 1-hour TTL), Cursor / CLI clients that support headers |
| **Master Token path** `/mcp/<token>` | The URL *is* the credential | Fallback only, for connectors that cannot send headers |

### 3a. Claude Web / ChatGPT / Gemini Web via OAuth 2.1

1. Start the server with a tunnel (OAuth redirects must reach you over HTTPS):
   ```bash
   node easy-mcp.js /path/to/your/project --tunnel-idle-minutes 60
   ```
2. In the dashboard connection panel, copy the **URL Only · OAuth 2.1** link (`https://<your-tunnel-host>/mcp` — no token in the URL).
3. In your AI client's custom MCP connector settings, paste that URL and connect. Not every plan has this setting; see [which plans allow it](DELEGATION.md#1-check-that-the-plan-allows-it).
4. The client opens an OAuth consent page showing a **6-character verification code** (formatted like `ABC-234`). A matching approval popup appears in your local dashboard — codes must match exactly.
5. Click **Yes — Approve Access** in the dashboard. The client receives scoped tokens (access tokens expire in 24 h and auto-renew; refresh tokens persist until you revoke them).

> ⚠️ The code exists so you can prove the consent page in your browser tab is the same one your local dashboard is showing. If the codes differ, do not approve.

### 3b. Quick Safe Code Reviews via Scoped Ephemeral Tokens

For a one-off read-only review, do not hand out your permanent master token:

1. Dashboard → **Security → Scoped Ephemeral Tokens**.
2. Label it (e.g. `Gemini Web Review`), choose **Read Only (`mcp:read`)** and a TTL — **15 min, 1 hour, 4 hours, or 24 hours** (1–1440 minutes total).
3. Click **Mint Token** and copy the `emcp_et_…` value.
4. Pass it as a header where the client supports it:
   ```bash
   curl -H "Authorization: Bearer emcp_et_REPLACE_ME" https://<your-tunnel-host>/mcp
   ```
5. The token is stored only as a SHA-256 hash **in RAM** — restarting the server revokes it, and it can be revoked anytime from the same dashboard list. Read-only means write/shell tools are rejected even if the AI asks.

### 3c. Antigravity / Gemini CLI / Cursor (JSON snippets)

**Cursor** (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "easy-mcp": {
      "url": "https://<your-tunnel-host>/mcp",
      "headers": { "Authorization": "Bearer emcp_et_REPLACE_ME" }
    }
  }
}
```

**Gemini CLI** (`~/.gemini/settings.json`):

```json
{
  "mcpServers": {
    "easy-mcp": {
      "httpUrl": "http://127.0.0.1:9494/mcp",
      "headers": { "Authorization": "Bearer emcp_et_REPLACE_ME" }
    }
  }
}
```

**Antigravity** (`~/.gemini/config/mcp_config.json`, or `.agents/mcp_config.json` in a project; for a loopback-only connection skip the tunnel entirely):

```json
{
  "mcpServers": {
    "easy-mcp": {
      "serverUrl": "http://127.0.0.1:9494/mcp",
      "headers": { "Authorization": "Bearer emcp_et_REPLACE_ME" }
    }
  }
}
```

For local clients you can also start with `--no-tunnel` and reuse Step 1's dashboard URL. Prefer OAuth 2.1 when the client supports it; prefer a scoped ephemeral token over the master token in all other cases.

---

## Step 4: Enabling the Interactive Approval Gate (`--confirm-writes`)

With the gate on, sensitive calls pause until a human approves them in the local dashboard — the direct defense against prompt-injection turning into a silent write.

```bash
node easy-mcp.js /path/to/your/project --confirm-writes
```

(or tick **"Confirm writes, shell & web fetch in dashboard"** in the Security drawer.)

### Walk through an approval

1. Ask the AI to edit a file. The call pauses; the dashboard shows a **Confirm Sensitive Tool Call?** overlay with the tool name, summary, and everything that will run. Known secrets are masked.
2. **Approve Once** — this single call proceeds. Nothing is remembered; the next sensitive call pauses again.
3. **Deny** — the call is rejected with `Denied by user in Easy MCP dashboard` and recorded in the feed.
4. If nobody responds within **120 seconds**, the call times out and is denied automatically.

Gated tools: `write_file`, `write_files`, `edit_file`, `edit_files`, `delete_file`, `move_file`, `create_directory`, `execute_command`, `background_job`, `run_preset`, `set_project`, `execute`, `fetch_url` — plus any write/shell/profile-execution tool, and `batch` calls containing any of them.

### Undo and revert snapshots

Approval prevents bad writes; snapshots undo approved ones:

- Every mutating call records a pre-change snapshot. Use **Undo** in the tool feed for a 1-click rollback.
- Multi-file calls (including `batch`) open a **per-file revert modal** — revert all, or select individual files.
- If a file changed on disk after the call, revert refuses with a conflict notice instead of clobbering your edits. **Force Revert** is available when you are sure.

---

## Step 5: Running Tests Safely Without Enabling Arbitrary Shell

Arbitrary shell (`execute_command`) stays **OFF** by default. Use one of these structured alternatives instead:

### Option A — Ecosystem Profiles

Switch profiles in the dashboard Profiles drawer:

| Profile | Tools unlocked | Notes |
|---|---|---|
| **Node.js / TS** | `node_script`, `node_test`, `node_typecheck` | `node_script` is strictly allowlisted to `package.json` `scripts`; `node_test` runs the Node test runner |
| **Python** | `python_test`, `python_lint`, `python_typecheck` | `pytest`, `ruff`, `pyright`/`mypy`; configurable system or `.venv` Python |
| **Rust / Cargo** | `cargo_check`, `cargo_build`, `cargo_test`, `cargo_lint` | Structured `cargo` invocations, shell disabled |
| **C# / .NET** | `dotnet_build`, `dotnet_test`, `dotnet_format`, `dotnet_project` | Structured `dotnet` invocations, shell disabled |

### Option B — CLI Sandbox (allowlisted executables)

For a custom tool, pin one executable in the **CLI Sandbox** profile via the native file picker. Two guards keep this safe:

- **Symlink-resolved shell denylist (28 binaries)** — shells and hosts (`bash`, `powershell`, `pwsh`, `cmd`, `wsl`, `ssh`, `busybox`, …) are resolved through symlinks before the check, so a renamed copy cannot slip through.
- **Bare-interpreter guard** — `python`, `node`, `perl`, `ruby`, `php`, `awk` and friends are rejected unless `defaultArgs` pins a specific script (or an explicit `allowShellBinary` confirmation is set). A dangling eval flag (`-e`, `-c`, …) with caller-supplied code is also rejected.

### Option C — Allowlisted Presets (`run_preset`)

Presets are fixed argv arrays executed with `shell: false` — no shell operators, no command substitution. The dashboard also auto-detects suggested presets from your project (e.g. `npm test` from `package.json`, `pytest` from `pyproject.toml`, `cargo test` from `Cargo.toml`).

> All command tools auto-detach after 10 s (clampable to 100 ms–25 s) into `background_job`, and identical commands are deduplicated/coalesced — safe defaults for long test runs.

---

## Step 6: Production Hygiene (`--tunnel-idle-minutes 60 --audit-log`)

For a tunneled session that stays open for a long time:

```bash
node easy-mcp.js /path/to/your/project --tunnel-idle-minutes 60 --confirm-writes --audit-log
```

- **`--tunnel-idle-minutes 60`** — after 60 minutes without MCP activity, the public tunnel auto-closes while the local dashboard stays alive. No more forgotten overnight tunnels.
- **`--audit-log`** — every tool call appends a redacted JSONL record (`ts`, `callId`, `tool`, `ok`, `ms`, `authKind`, `scope`, `clientId`, redacted `summary`/`error`) to:

  ```
  ~/.easy-mcp/audit.jsonl
  ```

  The file is created `0600` (SID-tightened ACL on Windows), rotates to `audit.jsonl.1` at 5 MB, and contains truncated, secret-redacted summaries only — never arguments or outputs.

Inspect it with:

```bash
tail -n 20 ~/.easy-mcp/audit.jsonl
```

> With `--confirm-writes`, changes are denied after 2 minutes when nobody is there to approve them. Reading continues, so combine it with Step 2 (`.easy-mcpignore`). To let the AI make changes while you are away, you must turn the approval gate off and rely on Undo and Git.

---

## Step 7: Troubleshooting

### Port conflicts

```
Port 9494 is already in use — Easy MCP may already be running. Stop the old instance or use --port <n>.
```

Stop the previous instance (dashboard **Restart**, or `Ctrl+C` in its terminal), or start on another port: `node easy-mcp.js <project> --port 9500`. Remember to use the new port in local client URLs. The dashboard is always loopback-only (`127.0.0.1`); there is no public dashboard by design.

### Cloudflare QUIC/UDP-blocked networks → HTTP/2 fallback

Some VPNs, corporate networks, and ISPs block UDP, which breaks Cloudflare's default QUIC transport. The server auto-detects this and retries over HTTP/2 (TCP):

```
QUIC/UDP 7844 unreachable — retrying Cloudflare tunnel over HTTP/2 (TCP)
```

If it persists, force HTTP/2 from the dashboard tunnel controls, or switch to Tailscale Funnel below. `Serve tunnel error` / `Failed to dial a quic connection` in the log means the same thing — it is a network restriction, not a server bug.

### Tailscale Funnel setup (persistent URL)

For a stable `*.ts.net` HTTPS URL instead of an ephemeral Cloudflare one:

1. Install Tailscale and `tailscale up` on this machine.
2. Enable Funnel for the node (in your tailnet admin, or `tailscale funnel` permissions).
3. Start Easy MCP in funnel mode:
   ```bash
   node easy-mcp.js /path/to/your/project --funnel --tunnel-idle-minutes 60
   ```
4. Copy the `https://<machine>.<tailnet>.ts.net/mcp` URL into your AI client.

### Windows NTFS ACLs

State lives in `~/.easy-mcp/` (keys, OAuth state, audit log). On Windows the server denies inherited ACLs and grants only your user SID (`icacls`) on that directory and sensitive files, matching POSIX `0600`/`0700` elsewhere. If you see permission weirdness, run the server from the same Windows account that owns `~/.easy-mcp` — do not copy that folder between users.

### Rate limits (429s)

Authentication failures are rate-limited per client key and globally (sliding window, tunnel-mode-aware — spoofed `X-Forwarded-For` values cannot burn someone else's budget, and unauthenticated scanner floods cannot lock out authenticated sessions). If a client legitimately receives `429` with `Retry-After`, wait that many seconds; repeated bad-token attempts are the usual cause.

### `cloudflared` version / SHA-256 pinning

On first Cloudflare use, `cloudflared` downloads from GitHub with mandatory SHA-256 verification and tar-slip inspection. To pin an exact release:

```bash
EASY_MCP_CLOUDFLARED_VERSION=2025.4.0 \
EASY_MCP_CLOUDFLARED_SHA256=<64-hex-sha256> \
node easy-mcp.js /path/to/your/project --cloudflare
```

Both variables must be set together. A checksum mismatch aborts the download — that is the guard working as intended.

---

## Next Steps

- [docs/DELEGATION.md](DELEGATION.md) — hand tasks to another AI plan to save quota.
- [README.md](../README.md) — overview, client compatibility matrix, and hardening comparison.
- [docs/TOOLS.md](TOOLS.md) — all 39 tools, scopes, and safety boundaries.
- [docs/PROFILES.md](PROFILES.md) — ecosystem profiles and the CLI Sandbox.
- [docs/CLI_OPTIONS.md](CLI_OPTIONS.md) — every flag and environment variable.
- [docs/SECURITY.md](SECURITY.md) — threat model and egress audit.
