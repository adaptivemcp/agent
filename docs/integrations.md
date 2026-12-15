# Using the agent with Basalt and Strata

Two MCP servers the agent was exercised against on 2026-12-15:

- **Basalt** — `@basaltkit/mcp` exposes a Basalt app's opted-in routes as MCP tools (Streamable
  HTTP at `POST /mcp`, or a stdio entry); `@basaltkit/ai-mcp` is the dev bridge exposing Basalt's
  analyze/doctor/plan/review/make workflows over stdio. Tested with `@basaltkit/ai-mcp@0.4.1`.
- **Strata** — Klavis AI's open-source MCP router (`strata-mcp`, tested at `1.0.2`), which puts
  many downstream MCP servers behind a small set of discovery/execution tools. Run it over stdio
  (`strata run`) or HTTP (`strata run --port …`).

Both work as ordinary MCP servers — the agent's blanket `--server` support, plus three fixes made
for these servers: `--list-tools` no longer requires a model key, a sessionful Streamable HTTP
server's `404` re-initializes the session, and elicitation works over stdio as well as HTTP.

## Basalt

### A Basalt app's runtime MCP server

`@basaltkit/mcp` mounts `POST /mcp` (with `Mcp-Session-Id` sessions) or a stdio entry built with
`serveMcpStdio(app)`.

```bash
# HTTP: point at the app's /mcp endpoint
adaptivemcp-agent --server '{"name":"app","url":"https://app.example.com/mcp"}'

# stdio: the dedicated entry that boots the app without listening
adaptivemcp-agent --server '{"name":"app","command":"node","args":["/path/to/dist/mcp-stdio.js"]}'
```

- **Auth.** Pass `headers` (an `Authorization` or `x-api-key` header, plus tenant headers the app
  forwards) or configure OAuth (`oauth`); the agent sends the credential on `initialize`,
  `tools/list` and `tools/call`. Basalt binds a session to the caller that opened it and answers
  `404` when a session has expired or a rotated credential changed the caller — the agent closes
  the stale client, handshakes again and retries the call once (see
  `src/mcp/session-recovery.integration.test.ts`).
- **Results.** A handler's JSON-object return arrives as `structuredContent` (the agent prefers it
  over the text twin); a `4xx`/`5xx` route result arrives with `isError: true`, which the agent
  reports as a failed tool call carrying the server's message.
- **Tools hidden from `tools/list`.** Basalt hides tools the caller statically cannot use. Give
  the request the credentials that can see them before listing — `--list-tools` shows exactly
  what the model will see.

### The `@basaltkit/ai-mcp` dev bridge

```bash
adaptivemcp-agent --server "basalt=npx -y @basaltkit/ai-mcp --cwd=$PWD"
```

Tools are namespaced as `basalt_basalt_analyze`, `basalt_basalt_doctor`, `basalt_basalt_plan`,
`basalt_basalt_review`, `basalt_basalt_make`.

- `basalt_analyze` and `basalt_doctor` are offline and need no key.
- `basalt_plan`, `basalt_review` and `basalt_make` without a ready plan call the bridge's **own**
  model provider (`AI_API_KEY` / `AI_PROVIDER`). The agent does not pass its environment to a
  spawned server, so give the bridge its key in the server spec's `env` — preferably through a
  config file's `servers` entry rather than argv:

  ```json
  {
    "servers": [
      "{\"name\":\"basalt\",\"command\":\"npx\",\"args\":[\"-y\",\"@basaltkit/ai-mcp\",\"--cwd=/repo\"],\"env\":{\"AI_API_KEY\":\"…\"}}"
    ]
  }
  ```

- `basalt_make` is a **preview** by default; `mode: "apply"` writes and asks the client through
  MCP elicitation. The capability is opt-in on the agent side: run with `--elicitation prompt`
  (a person confirms in the TTY), `--elicitation defaults` (accept the declared defaults,
  headless), or no flag (the bridge refuses the write — fail closed). Elicitation now works over
  **stdio** as well as HTTP, which is what the stdio bridge uses.

## Strata

```bash
# Configure downstream servers once:
strata add --type stdio demo npx -y some-mcp-server
# Then point the agent at the router:
adaptivemcp-agent --server "strata=strata run --no-banner"
```

HTTP mode (`strata run --port 8080`) serves Streamable HTTP at `/mcp` (and SSE at `/sse`):
`{"name":"strata","url":"http://127.0.0.1:8080/mcp"}`. Strata binds `0.0.0.0`, so firewall the port,
and prefer stdio unless you need the network transport.

The agent lists Strata's five tools — `discover_server_actions`, `get_action_details`,
`execute_action`, `search_documentation`, `handle_auth_failure` — with the connected server names
in their `enum`s, and `execute_action` returns the downstream tool's result.

Practical notes (Strata `1.0.2`):

- **Config location.** `strata run` reads `~/.config/strata/servers.json` via `XDG_CONFIG_HOME`.
  The agent passes `HOME`, `PATH`, `USER`, `SHELL`, `TERM` and `LOGNAME` to a spawned server but
  not `XDG_CONFIG_HOME`; keep the config at the default path, or add it to the server's `env`:
  `{"name":"strata","command":"strata","args":["run","--no-banner"],"env":{"XDG_CONFIG_HOME":"/custom/config"}}`.
  (`--config-path` on `strata run` is ignored in 1.0.2 because the module-level client manager is
  built before the flag is applied.)
- **Python dependency.** `strata-mcp 1.0.2` allows `mcp>=1.0.0`, but `mcp 2.x` renamed
  `streamablehttp_client`; install it with `mcp<2` in the same environment.
- **Downstream environment.** Strata spawns its downstream stdio servers with the environment it
  received, which from the agent is the minimal inherited set plus Strata's `env` — put any
  variable a downstream server needs in Strata's own server config, not in the agent's process.
- **Output size.** Strata's `execute_action` can trim large results with
  `include_output_fields` / `maximum_output_characters`; the agent forwards tool results whole,
  so prefer those parameters for big responses.

## Verifying the wiring without a model

`--list-tools` only asks the servers; it needs no API key:

```bash
adaptivemcp-agent --no-ollama --list-tools --server "basalt=npx -y @basaltkit/ai-mcp --cwd=$PWD"
adaptivemcp-agent --no-ollama --list-tools --server "strata=strata run --no-banner"
```
