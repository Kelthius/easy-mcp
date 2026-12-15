# Contributing

Thank you for contributing to **Easy MCP (Hardened Fork)**!

## Core Engineering Principles

1. **Zero runtime dependencies:** `package.json` must remain free of `dependencies`. Use Node.js (`>= 18`) built-in modules only.
2. **Backwards-compatible MCP surface:** Never break official Streamable HTTP (`/mcp`), legacy SSE (`/sse` + `/messages`), or OAuth 2.1 flows.
3. **Fail closed:** Every security check (auth, scope, jail, Secret Guard, `.easy-mcpignore`, SSRF, approval gate) must fail closed on parse errors or unexpected inputs.
4. **No silent third-party calls:** Do not add external CDN assets, analytics, or automatic update pings without an explicit opt-in flag.

## Local Development

```bash
# Run the full test suite
node --test test/*.test.js

# Run targeted hardening & security tests
node --test test/hardening.test.js test/security.test.js test/oauth-scopes.test.js
```

## Pull Request Security Checklist

Before opening a PR, verify:
- [ ] All tests pass (`node --test test/*.test.js`) and new behavior includes regression tests.
- [ ] Any new HTML rendering in `dashboard/app.js` escapes every dynamic value with `esc()` and introduces zero inline `<script>` tags or `on*=` attributes.
- [ ] Any new subprocess call uses `shell: false` (argv array), scrubs `EASY_MCP_*` via `buildSafeChildEnv()`, and guards against flag injection (`--`).
- [ ] Any new secret/config write uses atomic temp-file writes (`0600` on POSIX + `tightenWin32Acl` on Windows) and registers secrets with `redactLogSecrets()`.
- [ ] Any new CLI flag or env var is documented in `docs/CLI_OPTIONS.md` and `docs/SECURITY.md`.
