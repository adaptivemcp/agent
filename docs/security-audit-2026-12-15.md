# Security audit — 2026-12-15

Scope: `@adaptivemcp/agent` at `0.5.40` (`main` before the fixes below), the host for MCP servers
(stdio + Streamable HTTP), the agent loop, skills/resources, elicitation, delegation and the CLI.
Method: manual review of the security-relevant modules against the threat model in
[`SECURITY.md`](../SECURITY.md), `pnpm audit --prod`, a local redirect probe, and GitHub repository
settings. Several findings were reproduced with a failing test before the fix; each fix has a
mutation-checked test.

## Findings

| #   | Severity           | Finding                                                                                                                                                                                                                                                         | Status                                                                                                                                                                                        |
| --- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **High**           | Every stdio MCP server inherited the agent's **entire environment** (`process.env`), including model API keys and OAuth client secrets. A stdio server is untrusted code under the threat model, so a third-party server could read and exfiltrate them.        | **Fixed** — only the SDK's safe allowlist (`PATH`, `HOME`, `LOGNAME`, `SHELL`, `TERM`, `USER`; Windows equivalents) plus the spec's explicit `env` reaches a server.                          |
| 2   | **Critical (dep)** | `cross-spawn@7.0.6` (transitive via `@modelcontextprotocol/sdk`) carries GHSA-ghv9-86vm-4v8m (critical: Windows batch-file command injection) and two high Windows argument-injection advisories.                                                               | **Fixed** — pnpm override `cross-spawn: "^7.1.2"` in this repo and `adaptive-mcp`; `pnpm audit --prod`: no known vulnerabilities.                                                             |
| 3   | **Medium**         | Server-supplied elicitation text (message, field name, description, option label, default) passed through `oneLine`, which collapsed whitespace only — ESC/BEL/C1 controls reached the terminal, allowing ANSI/OSC 52 escape injection from a malicious server. | **Fixed** — the shared `oneLine` strips C0/C1 control characters; elicitation uses it.                                                                                                        |
| 4   | **Low**            | The `--history` conversation file (tool output included) and the skill trust record were written with the default umask (`0644`), i.e. world-readable.                                                                                                          | **Fixed** — both are written `0600` (and tightened when already present).                                                                                                                     |
| 5   | **Medium (ops)**   | Repository protections were off: secret scanning, push protection, Dependabot alerts and Dependabot security updates.                                                                                                                                           | **Fixed** — secret scanning, push protection, vulnerability alerts and automated security updates enabled. GHAS-only validity checks / non-provider patterns remain unavailable on this plan. |
| 6   | **Low**            | The release workflow references `actions/checkout@v7`, `pnpm/action-setup@v6`, `actions/setup-node@v7` by major tag rather than commit SHA.                                                                                                                     | **Open** — recommended: pin by SHA (the workflow holds `id-token: write` for npm provenance).                                                                                                 |
| 7   | **Low**            | Static HTTP credentials passed as `--server '{... "headers":{"Authorization":"Bearer …"}}'` appear in shell history and the process list.                                                                                                                       | **Documented** — prefer a config file's `servers` entry, or OAuth with `clientSecretEnv`.                                                                                                     |
| 8   | **Info**           | `@adaptivemcp/thin-client`'s `OAuthMiddleware` lacks PKCE and authenticates with `client_secret`; the agent CLI's own OAuth flow (`src/mcp/oauth.ts`) does use PKCE (`S256`).                                                                                   | **N/A for the agent CLI** — flagged for `thin-client`.                                                                                                                                        |
| 9   | **Info**           | OAuth authorization/token endpoints from discovered metadata are parsed as URLs but not scheme-checked before being logged/opened with `AGENT_OAUTH_OPENER`.                                                                                                    | **Open** — recommended: require `https` (or loopback `http`) for AS endpoints.                                                                                                                |
| 10  | **Low (dev-only)** | `pnpm audit` including devDependencies reports 20 advisories (3 critical, 2 high) in the `vitest@2.1.9` tree (`vite`, `esbuild`, `tinypool`, `minimatch`, `source-map-js`, …). `pnpm audit --prod` is clean; none of these ship in the package.                 | **Open** — Dependabot PR #191 bumps vitest 2.1.9 → 4.1.11 (a major test-runner upgrade; run the suite before merging).                                                                        |

## Verified clean

- **Skill containment and trust**: real-path confinement (`resolveInside`) refuses symlinks out of a
  skill tree and non-regular files; `listSkillFiles` uses `lstat` and skips symlinks; `decideTrust`
  withholds untrusted trees and `blocked` verdicts override `trusted`; content-hash keyed, default
  only for operator-owned trees.
- **Resource confinement**: only URIs a server actually listed can be read (per-toolset catalog,
  failed listings are not cached); reads are bounded and reject an offset past the end.
- **Approval gate**: fail-closed without an approver; deny globs apply to the resolved record's
  server; server-published tools-metadata risk is a floor; declined/denied calls return
  `executed: false` and do not poison the learned failure rate.
- **Delegation**: a child never auto-approves, never receives `task`, and its tool list is only
  narrowed (an empty `tools: []` allows none); the loop only executes specs in that narrowed list.
- **Credential handling**: HTTP credentials are scoped to the call (`AsyncLocalStorage`), a 401
  refresh is single-flight per server, and undici strips `Authorization` on cross-origin redirects
  (verified with a local 302: the redirect target saw `null`).
- **Elicitation safety**: the capability is only advertised when configured; URL mode accepts only
  absolute `http(s)` URLs and a `file:`/`javascript:` link is refused without being shown.
- **Prompt structure**: one-line collapsing for listings and elicitation; server instructions and
  tool output are labelled data.
- **Process execution**: no shell-out in the agent except the operator-configured MCP server
  command, the fixed `headroom` command, and the OAuth browser opener (`spawn`, no shell).
- **Release supply chain**: npm provenance via OIDC (`id-token: write`), no npm token stored,
  `pnpm install --frozen-lockfile`; `SECURITY.md` reporting channel enabled
  (`private-vulnerability-reporting: enabled`).

## Recommendations left for the maintainer

1. Pin the release workflow's actions to commit SHAs (finding 6).
2. Enable branch protection on `main` (required status checks, no force-push) — currently
   unprotected; the maintainer pushes directly, so protection must allow that.
3. Add CodeQL / code scanning (no analysis is configured today; Dependabot alerts are now on).
4. Validate OAuth authorization/token endpoint schemes (finding 9).
5. Add PKCE to `@adaptivemcp/thin-client`'s `OAuthMiddleware` (finding 8).
6. Prefer a config file or OAuth env indirection over inline header secrets in argv (finding 7).
