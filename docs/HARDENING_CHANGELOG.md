# Hardening Changelog (Fork vs. Upstream `v2.7.1`)

Branched from [`doc-shashank/easy-mcp@f95e763`](https://github.com/doc-shashank/easy-mcp) (`v2.7.1`). Every change below maintains 100% backwards compatibility with existing MCP clients, OAuth 2.1 flows, and upstream tests.

---

## Security Fixes

1. **Strict Dashboard Content Security Policy (`server/index.js`, `dashboard/app.js`):**
   - Replaced `Content-Security-Policy: frame-ancestors 'none'` with `default-src 'self'; script-src-elem 'self'; script-src-attr 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`.
   - Replaced dynamic inline `onchange="..."` in revert modal HTML with a delegated event listener.
2. **Eliminated Silent External Network Calls (`dashboard/index.html`, `easy-mcp.js`):**
   - Removed Google Fonts `<link>` tags from `dashboard/index.html`.
   - Gated the launch-time GitHub release check behind `--check-updates` / `EASY_MCP_CHECK_UPDATES=1`.
3. **Disabled `?token=` Query Auth by Default (`server/index.js`):**
   - Master, OAuth, and ephemeral tokens are no longer accepted via `?token=` unless `--allow-query-token` / `EASY_MCP_ALLOW_QUERY_TOKEN=1` is explicitly passed.
   - RAM-only SSE session tokens bound to `sessionId` remain functional for `/messages` and `/mcp` SSE streams.
4. **Full In-Memory Secret Redaction (`server/index.js`):**
   - Applied `redactLogSecrets()` to `fullArgs`, `fullError`, `args`, `error`, and `summary` in `recordCall()` (previously only `fullResult` was redacted), plus interactive approval previews.
5. **Windows SID-Based NTFS ACL Hardening (`server/security.js`, `easy-mcp.js`, `server/index.js`, `server/oauth.js`):**
   - Added `tightenWin32Acl()` resolving the current user's Windows SID via `whoami /user /fo csv /nh` and applying `icacls /inheritance:r /grant:r *<SID>:F` (or `:(OI)(CI)F` on directories) to `~/.easy-mcp/`, `token`, `keys.json`, `config.json`, `oauth-clients.json`, `oauth-tokens.json`, and `audit.jsonl`.
6. **Tunnel-Mode-Aware Rate Limiting & Anti-DoS Isolation (`server/security.js`, `server/index.js`):**
   - `getClientRateKey(req, { tunnelMode })` only trusts `cf-connecting-ip` in `cloudflare` mode, uses the rightmost `x-forwarded-for` hop behind tunnels, and ignores forwarded headers in `--no-tunnel` mode.
   - Added `checkKeyOnly()` so authenticated clients are not DoS'd when an unauthenticated scanner exhausts the global auth-failure bucket (`maxGlobal`).
7. **CLI Sandbox Symlink & Bare-Interpreter Guard (`server/profiles.js`):**
   - Expanded `SHELL_BINARY_BASENAMES` to 28 shell/host executables (including extensionless `cmd`, `powershell`, `wsl`, `dash`, `ash`, `ksh`, `csh`, `tcsh`, `busybox`, `env`, `ssh`, `rundll32.exe`, `regsvr32.exe`) with `fs.realpathSync` symlink resolution.
   - Added `isBareInterpreterPath()` blocking bare `python`/`node`/`perl`/`ruby`/`php`/`awk` profiles (empty `defaultArgs` or dangling `-c`/`-e` eval flags) unless `allowShellBinary: true`.
8. **Windows `.cmd`/`.bat` Delimiter Quoting (`server/tools/shared/runner.js`):**
   - Updated `quoteCmdArg` to quote `cmd.exe` batch delimiters (`,`, `;`, `=`, `(`, `)`) in addition to whitespace.
9. **Hardened `cloudflared` Installer (`server/tunnel.js`):**
   - Restricted download redirects to trusted GitHub HTTPS hosts (`github.com`, `*.githubusercontent.com`).
   - Added `tar -tzf` archive inspection rejecting absolute paths, backslashes, drive letters, and `..` traversal before extracting with `--no-same-owner`.
   - Added optional explicit `EASY_MCP_CLOUDFLARED_VERSION` + `EASY_MCP_CLOUDFLARED_SHA256` pinning.
10. **`.easy-mcpignore` Self-Disable Fix (`server/security.js`, `server/tools/core/file-write.js`, `server/tools/core/file-edit.js`, `server/tools/shared/fs-helpers.js`):**
   - MCP file tools can no longer create, edit, move, or delete `.easy-mcpignore`. Previously a client with write access could empty the rules and then read the files they protected.
11. **Complete Approval Window (`server/hardening.js`, `dashboard/`):**
   - The approval window previously cut arguments at 600 characters without saying so. It now loads everything that will run through `/api/approvals/details`.
12. **Interruptible Regex Search (`server/tools/shared/regex-matcher.js`, `server/tools/core/search.js`, `server/tools/shared/fs-helpers.js`):**
   - Regexes run on a worker thread that is terminated on timeout, so one pattern can no longer freeze the server. Wildcard filters and `.gitignore` patterns no longer use regexes.
13. **Byte-Preserving Edits (`server/tools/shared/fs-helpers.js`, `server/tools/core/file-edit.js`, `server/tools/core/file-write.js`):**
   - ASCII edits to non-UTF-8 files keep every other byte, and undo restores the exact original. Edits or rewrites that would lose characters are refused.
14. **`.easy-mcpignore` Fails Closed (`server/security.js`):**
   - UTF-16 files and `[...]` classes now work. A file that is too large, unreadable, or contains an invalid rule blocks file access with a visible reason instead of protecting nothing.
15. **Background Approval Alerts (`dashboard/app.js`):**
   - A hidden dashboard tab keeps listening for approvals, changes its title, and can show a desktop notification.
16. **Bounded Rule Matching (`server/wildcard.js`, `server/security.js`, `server/hardening.js`):**
   - `.easy-mcpignore` patterns, code outlines, and approval windows can no longer freeze the server or dashboard on hostile input. `a**b` inside one folder name is now reported as an invalid rule; write `a/**/b`.
17. **Misspelled Options Stop the Start (`server/cli-options.js`):**
   - Unknown options were ignored, so `--confirm-write` started a public server without the approval gate. They now stop with an error, and `--help` works.
18. **File Permissions From Git Bash (`server/security.js`):**
   - On Windows, the private-file permissions were skipped when the server was started from Git Bash. `whoami` and `icacls` now run from System32.

---

## High-Value Features Added

1. **Per-Project `.easy-mcpignore` (`server/security.js`, `server/tools/core/search.js`, `server/tools/core/git.js`):**
   - Hot-reloaded `.gitignore`-style secret protection rules enforced across all file tools, `search_files`, `git diff`, and `git show`.
2. **Scoped Ephemeral Tokens (`server/hardening.js`, `server/index.js`, `dashboard/`):**
   - Mint TTL-expiring (`1–1440` min), scoped (`mcp:read`, `mcp:write`, `mcp`) tokens stored solely as SHA-256 hashes in RAM, manageable via dashboard Security drawer and `/api/ephemeral-tokens/*`.
3. **Interactive Per-Call Approval Gate (`server/hardening.js`, `server/index.js`, `dashboard/`):**
   - Optional `--confirm-writes` mode pausing write/delete/move/shell/CLI/`fetch_url` calls until approved or denied in the local dashboard modal.
4. **Tunnel Idle Auto-Shutdown (`server/hardening.js`, `server/index.js`, `dashboard/`):**
   - Optional `--tunnel-idle-minutes <n>` watchdog automatically closing public tunnels after `n` minutes of MCP inactivity.
5. **Redacted Persistent JSONL Audit Log (`server/hardening.js`, `server/index.js`, `dashboard/`):**
   - Optional `--audit-log` appending redacted JSONL call entries to `~/.easy-mcp/audit.jsonl` with 5 MB auto-rotation and `0600`/Win32 SID ACLs.
6. **Cross-Platform CI & Hardening Test Suite (`.github/workflows/ci.yml`, `test/hardening.test.js`):**
   - Added GitHub Actions CI matrix (Ubuntu, macOS, Windows × Node 18/20/22) and comprehensive unit + live-server tests covering every security fix and feature above.
7. **Delegation (`delegate.js`, `skills/delegate/`, `docs/DELEGATION.md`):**
   - Hands a task to another AI plan through its official CLI, or prepares it for a web chat connected through Easy MCP.
