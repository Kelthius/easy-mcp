# Easy MCP — Profiles, CLI Sandbox & Dashboard

## Tool Call Profiles

Stored in `~/.easy-mcp/profiles.json` with 6 hot-switchable built-in profiles plus custom profiles (including Blank Custom empty-allowlist templates), per-project pinning, optional project auto-switch, and 1-click factory reset:

- **`Default`** — File Read/Write, Git, Web, Workflow (`read_batch`, `batch`), and Shell/Presets (subject to global toggles).
- **`C# / .NET`** — Structured `shell: false` tools: `dotnet_build`, `dotnet_test`, `dotnet_format`, `dotnet_project`.
- **`Rust / Cargo`** — Structured `shell: false` tools: `cargo_check`, `cargo_build`, `cargo_test`, `cargo_lint`.
- **`Node.js / TS`** — Structured `shell: false` tools: `node_script` (strictly allowlisted to `package.json` `scripts`), `node_test`, `node_typecheck`.
- **`Python`** — Structured `shell: false` tools: `python_test` (`pytest`), `python_lint` (`ruff`), `python_typecheck` (`pyright`/`mypy`) with configurable system or `.venv` Python path.
- **`CLI Sandbox`** — Allowlist specific local executables via the native file picker without enabling general Shell.

## CLI Sandbox (`available_paths`, `execute`)

Supports a 3-mode execution engine:
- **`oneshot`** — Single invocation with optional `input` stdin, mandatory auto-detach, and 8s duplicate cooldown.
- **`repl`** — Persistent interactive sessions with prompt regex + idle settle, `session_status`, `reset_session`, `close_session`, and automatic idle reaping.
- **`auto`** — Probes the executable and automatically promotes interactive tools to a managed REPL session.

### Hardening: symlink-resolved denylist + bare-interpreter guard

Entries are validated (`strict` save path in `server/profiles.js`) before they can join the allowlist:

- **Symlink-resolved shell denylist (28 binaries)** — `cmd`, `powershell`/`pwsh`, `bash`/`sh`/`zsh`/`fish`, `wsl`, `wscript`/`cscript`, `mshta`, `rundll32`, `busybox`, `ssh`, `env`, and friends are matched on the *realpath-resolved* basename, so renaming or symlinking a shell cannot bypass the check.
- **Bare scripting-interpreter guard** — `python`/`python3`/`py`, `node`, `perl`, `ruby`, `php`, `awk`/`gawk`/`mawk` are rejected when `defaultArgs` is empty, and a trailing eval flag (`-c`, `-e`, `--eval`, `-m`, `-i`, …) is rejected because caller-supplied args would provide the code. Pin a specific script in `defaultArgs` (e.g. `node /path/to/tool.js`) or explicitly confirm `allowShellBinary: true` in the dashboard warning dialog.
- **`--confirm-writes` also gates `execute`** — with the approval gate on, every CLI execution pauses for dashboard confirmation like other write/shell tools.

## Local Dashboard (`http://127.0.0.1:9494/`)

- **Connection & Tunnel Controls** — Copyable MCP URL (OAuth 2.1 vs Instant Token) and live Cloudflare/Tailscale switching.
- **Workspace & Native Folder Picker** — Switch active projects on the fly via recent workspaces or the OS folder dialog.
- **Profiles Drawer** — Switch, create, duplicate, pin, or reset profiles, configure ecosystem settings, and view live REPL logs.
- **Real-Time Tool Feed & Granular Revert** — SSE-pushed live rows, inline Unified/Split diffs, 1-click Undo/Revert (including per-file revert modal for multi-file batches), and Markdown audit export.
- **Security Drawer Hardening Controls** — Folder Jail / Secret Guard (+ per-project `.easy-mcpignore`) toggles, arbitrary-shell toggle, `--confirm-writes` approval gate with pending-call overlays, scoped ephemeral token minting/revocation, and optional `--audit-log` JSONL trail at `~/.easy-mcp/audit.jsonl`.
- **Live Console, Sessions, Errors & Jobs** — Filterable log drawer, active session list, transport error log, and clickable background job viewer.
