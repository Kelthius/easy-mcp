# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in this repository (e.g., Folder Jail escape, Secret Guard bypass, SSRF bypass, Dashboard XSS / CSRF, OAuth/token leakage, or command injection), **please do not open a public GitHub issue with exploit details**.

Instead:
1. Use GitHub's **Private Vulnerability Reporting** (Security → Advisories → Report a vulnerability) if enabled on the repository, or contact the repository maintainer privately.
2. Include:
   - Affected file(s) and commit SHA
   - Clear reproduction steps or minimal proof of concept
   - Assessed impact and suggested fix (if known)

## Scope

In-scope security boundaries (see [docs/SECURITY.md](docs/SECURITY.md) for full details):
- Loopback-only enforcement of `/`, `/dashboard`, and `/api/*`
- Folder Jail & symlink/ADS containment when `--dangerously-skip-jail` is OFF
- Secret Guard & `.easy-mcpignore` enforcement across file, search, and git tools
- OAuth 2.1, Ephemeral Token, and Master Token authentication & scope enforcement
- `fetch_url` SSRF protections
- CLI Sandbox (`cli_restricted`), `run_preset` (`shell: false`), and Windows `.cmd`/`.bat` argument handling
- Dashboard CSP & XSS defenses

Out-of-scope by design:
- Actions taken when the local operator explicitly enables `--enable-shell`, `--dangerously-skip-jail`, or `--allow-secrets`
- Local processes already running under the same OS user account reading `~/.easy-mcp/`
