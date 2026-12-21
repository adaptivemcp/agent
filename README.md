# Adaptive MCP Agent

> **Status:** early scaffold — a working library + CLI vertical slice, not yet a
> finished product.

The product implementation of [Adaptive MCP](https://github.com/kemalelmizan/adaptive-mcp):
a provider-agnostic, MCP-native agent that **owns both the LLM completion and the
tool execution**, so every `@adaptivemcp/*` library has a real host learning from
real usage. This repository lives at <https://github.com/adaptivemcp/agent>.

It consumes all Adaptive MCP libraries — `spec`, `memory`, `telemetry`,
`evaluation`, `extension`, `runtime`, `routing`, `orchestration`, `approval`,
`thin-client`, `middleware`, `graph-analysis` — and adds only three thin seams
plus an agent loop.

## Quick start (offline)

Requires **Node 22+** and **pnpm 11+**. The `@adaptivemcp/*` libraries are
consumed from npm, so no sibling checkout is needed:

```bash
pnpm install
pnpm demo          # vertical slice: loop -> telemetry -> evaluation -> derived view
pnpm test          # offline: scripted model + in-memory toolset
```

To use the agent as a library or CLI in your own project:

```bash
npm install @adaptivemcp/agent        # library: import { AgentRuntime, runAgent } ...
npx adaptivemcp-agent --help          # CLI entry point
```

`pnpm test` stays offline (nothing leaves the machine): besides the scripted
model and in-memory toolset it runs an in-process Streamable HTTP MCP server
end-to-end, including the OAuth flow (static-header and refreshed-token auth).
A separate **real-server** integration test drives
[QueryCleaner/QC](https://github.com/adaptivemcp/qc) over stdio (it needs QC's
`uv` venv); run it with `pnpm test:integration` (it is skipped unless
`QC_MCP_INTEGRATION=1`). `pnpm ci --integration-qc` runs it on this machine
against a sibling `qc` checkout; it stays opt-in because it needs QC's `uv` venv.

`pnpm demo` runs an in-memory toolset and a scripted model (no network, no API
key), accumulates varied telemetry, then prints the derived `tools-metadata`
view, the learned decoding recommendation, and the decoding actually applied to
the next run (`AgentRuntime.decodingProvider`).

## Running it (interactive)

With the sibling `adaptive-mcp` example server built and a local
OpenAI-compatible model running, no flags are needed — `pnpm dev` starts an
interactive, streaming REPL:

```bash
pnpm dev
```

Defaults (each overridable by a flag or an `AI_*` env var):

| Setting        | Default                                                                               |
| -------------- | ------------------------------------------------------------------------------------- |
| Model endpoint | `http://127.0.0.1:9931/v1` (a local `llama-server`)                                   |
| API key        | `$AI_API_KEY`, else `$LLAMA_API_KEY`                                                  |
| Model id       | `Qwen/Qwen3-8B` (any OpenAI-compatible id; llama.cpp ignores the field)               |
| MCP server     | the sibling `adaptive-mcp` example server (`../adaptive-mcp/examples/dist/server.js`) |

In the REPL, type a message and press Enter. Assistant text streams as it is
generated; tool calls and results print underneath. Commands: `/tools`,
`/models`, `/graph` (the per-turn execution DAG), `/steps` (this session's typed
history — tasks, actions, plans — plus what planning cost), `/metadata`, `/cost`,
`/policy`, `/drift`, `/retrieve [hash]`, `/decoding <tool>`, `/decoding-report`,
`/decision` (the last System One decision), `/reset`, `/exit`.

The REPL is the same host as a one-shot run, so run policy applies interactively
too: `--mode tasks` holds a turn open until its list is done, and `--plan-interval`
re-plans here exactly as it does there. (It hands the loop its options wholesale,
so a new seam cannot be dropped by omission — that is how `--plan-interval` used to
do nothing at all in the REPL.)

- **Approvals.** Tools the gate marks `require_confirmation` — high-risk from the
  server's standard MCP annotations, or learned-flaky — prompt
  `approve <tool>? — <reason> (y/N)` in the REPL. **In a non-interactive run
  there is nobody to ask, so such a tool is denied (fail closed)** — the tool
  does not run, the call is recorded as a failure, and the run exits `4`. Pass
  `--yes` to auto-approve instead; that is the only way to opt in.
- **Elicitation.** A server can ask the client for input mid-call (`elicitation/create`) over
  either transport — stdio and Streamable HTTP. The capability is **off unless asked for**,
  because a server should not ask a host that cannot answer:

  | Flag                     | Behaviour                                                                                                                                                                                                                                              |
  | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | `--elicitation prompt`   | shows the whole form, asks one field at a time (schema-typed: integer, number, boolean, enum, arrays as JSON), then shows a **review** of exactly what will be sent — `edit <field>` re-opens one field, `n` re-enters the form, `submit? [Y/n]` sends |
  | `--elicitation defaults` | accepts with the schema's declared defaults (SEP-1034) — for headless runs                                                                                                                                                                             |
  | `--elicitation decline`  | refuses                                                                                                                                                                                                                                                |

  Only declared defaults are filled; a field with no default stays omitted. A value the
  schema rejects is asked once more, then the request is declined. **URL-mode** requests show
  the link in prompt mode and accept only after you confirm you completed the flow there
  (a `file:`/`javascript:` URL is refused without being displayed, and headless modes
  decline). After a confirmation the client waits briefly for the server's
  `notifications/elicitation/complete` and reports whether it corroborated your answer — it
  corroborates, it does not gate. In the REPL the form uses the REPL's own reader, so it does
  not fight the prompt for the terminal; with no TTY, prompt mode declines. A stdio bridge that
  writes files (Basalt's `basalt_make`) asks this way, so `--elicitation` is how a write is
  confirmed or refused.

- **Pausing a run.** In a non-interactive run, `--pause` turns a
  `require_confirmation` into a **suspension** instead of a denial: the question is
  recorded, the run stops with exit `5`, and the work is _waiting_ rather than lost.
  `--suspensions` lists the session's paused runs, and `--resume <id>` continues the
  conversation it stopped in — the unresolved call simply runs, so the model is not
  asked to redo the turn (`--deny` refuses it instead, and the run exits `4`, the same
  code as any other gate denial). The answer is final for that call and that call only:
  a refusal is not overridden by a gate that now allows the tool, and an approval never
  carries to a later call. All three need `--db` and `--session`.
- **Context catalog.** `--list-context` (one-shot) and the REPL's `/context` show
  what the agent currently carries: the prompt sections that are loaded, plus the
  skills, MCP resources and tools it could load, each with its source and an
  estimated token cost. When the store reports them, a `loads` column shows how often
  each item has been loaded across runs, so the catalog distinguishes what is new from
  what keeps earning its tokens. The run summary reports the prompt's size as
  `context=<n>tok(est)` — an estimate, never presented as usage. Selection,
  retrieval and retention are separate concerns and not built yet (ADR-005 in
  `adaptive-mcp`).
- **Context budgets.** `--context-budget <tokens>` caps the assembled prompt, and
  `--context-budget-skills|tasks|resources` cap one kind; the config file takes a
  `contextBudget` object. Sections are dropped whole, lowest priority first, and the
  run summary says so (`context_budget=`, `context_dropped=`) — a truncated skill
  would be worse than none.
- **Deferred tools (`defer_loading`).** `--defer-tools <pattern>` (repeatable; glob
  `*`/`?` over the tool name the model sees, or a config-file `deferTools` list) marks
  matching tools `deferLoading`: their definitions stay **out of the model's tool list**
  — the cached prefix — and the loop adds the built-in `tool_search` tool instead. The
  model searches by keyword, the tool's full definition (name, description, argument
  schema) comes back inline in the conversation as the search result, and the tool is
  appended to the tool list from the next step on, so an unchanged step sends the same
  prefix and reuses its cache. A deferred tool called before it is loaded is refused
  with "call tool_search", never run silently. Discovery survives a pause/resume
  because it is rebuilt from the transcript's `tool_search` result; a step decision that
  names a deferred tool loads it for that step. The search is harness-side and provider
  agnostic (it works with OpenAI-compatible local servers too), matching the
  Anthropic/OpenAI tool-search + `defer_loading` pattern; with no patterns set, nothing
  changes and no search tool is added.
- **Resources.** MCP resources the servers list are indexed in the prompt by name and
  URI, and read on demand with `resources_read_resource` (`offset`/`limit` read part
  of one). Only a URI a server actually listed can be read; the read is an ordinary
  tool call, so the gate and telemetry apply. Both tools and resources are listed
  across every page a server returns (`nextCursor`), so a paginated server's later
  entries are not invisible; a cursor a server repeats ends the walk. The index is
  bounded (200 lines, ~12k characters, each label clipped): a server that lists
  thousands of resources gets `… and N more not shown` instead of the whole list in
  the system prompt.
- **Learned context.** Before each turn the agent injects a compact summary of
  observed tool reliability/insights into the system prompt (progressive
  disclosure of evaluation output); `--no-context` disables it.
- **Skills.** `--skills <dir>` (repeatable) loads `<name>/SKILL.md` skills —
  instructions the model loads on demand. Three levels are searched, highest
  precedence first: the explicit directories, the project's `./skills`, and the
  user-level `$XDG_CONFIG_HOME/agent/skills` (`~/.config/agent/skills`), the latter
  two only when they exist. A project skill overrides a user one of the same name,
  and the prompt groups the listing by level so provenance is visible. Only each
  skill's `name` and `description` enter the system prompt; the body (or one bundled
  file) is read through the `skills_read_skill` tool when the work calls for it, so a
  large skill library costs almost nothing until it is used. A malformed `SKILL.md`
  is reported and skipped rather than failing the run, and the read tool cannot leave
  a skill's own directory — real paths are resolved, so a symlink out is refused.
  A skill you got from somewhere else is kept out of the model's reach entirely:
  name its directory with `--skills-untrusted` and it is neither listed in the
  prompt nor readable, until you vouch for it (`--skills-trust <name>` records its
  content hash in `$XDG_CONFIG_HOME/agent/skills.trust.json`) or a scan clears it.
  `--skills-list` prints what was found, with each skill's level, hash and trust
  status, and needs no MCP server. `pnpm skills:scan` runs a scanner
  (`cisco-ai-defense/mcp-scanner`, keyless `yara`) over the skills and records each
  verdict against its content hash: a flag blocks the skill, a clean scan vouches for
  it, and both are re-checked on every load. That step is deliberately out of band —
  the agent never scans or fetches at run time.
- **Delegation.** `--task` exposes a `task` tool: the model can hand a
  self-contained job to a **sub-agent** that runs in its own session and returns
  only its result — so a broad search or a long review cannot flood the caller's
  context. The child shares the parent's memory (its calls land in the same graph,
  under its own session) but **inherits no authority**: it never auto-approves,
  even under `--yes`, and it does not receive the `task` tool itself, so
  delegation cannot recurse. `background: true` returns immediately and reports
  once on completion — the parent is told not to poll, and the result arrives as a
  steering message on its next step; the loop checks once more before it accepts a
  stop, so a child that finishes while the parent is writing its final answer is
  still seen rather than printed after the fact. Pass `agent: "<name>"` to delegate to a
  **named specialist**: a skill whose frontmatter declares `tools`/`deny` becomes
  an agent definition, and the child gets the intersection of its parent's tools
  and that policy — an allowlist can only narrow, never grant, and an empty
  `tools: []` means the child may use none (omitting it inherits the parent's).
  An unknown name fails the call rather than quietly acting as a generalist.
- **Task list.** `--tasks` exposes a shared task list as ordinary tools —
  `tasks_create`, `tasks_list`, `tasks_update`. Work that spans steps is written
  down before it starts, with `dependsOn` naming the ids it waits on, and a task
  moves `pending → in_progress → completed` as it is picked up and finished, with
  the `result` recorded on it. `tasks_list` with `ready: true` answers "what can
  start now" — every dependency completed, and an id that names no task blocks
  rather than unblocks, so a typo is visible instead of skipped — and an update
  reports what it left unmet or just unblocked. The list lives in the run's store,
  so `--db` makes it outlive the run and a resumed run reads the same plan; it is
  the shared state that makes multi-step orchestration legible
  (`docs/archetypes/orchestrator-agent.md`). Ids are unique across the sessions
  sharing a store (a second session's plan does not overwrite the first's), and an
  update only touches the calling session's tasks. Both guarantees are reads — a
  store that keeps tasks but cannot list them or read one by id is refused with the
  missing method named, rather than silently sharing ids across sessions.
- **Orchestration modes.** `--mode <name>` names the coordination pattern instead
  of leaving it to the model, and implies the tools it needs. `coordinate` (a
  supervisor: delegate the independent parts, then synthesise one answer), `route`
  (one specialist answers, and its answer stands — no re-writing), `broadcast` (the
  same request to every member, reported separately), `tasks` (plan in the shared
  list and finish it — delegation plus the task list). Each mode contributes a
  paragraph to the system prompt; `tasks` goes further and installs a **stop
  guard**, so a run does not end while the list still holds a task that is neither
  completed, failed nor cancelled: the model is shown what is left and takes
  another step (`⚠` in the output), rather than the mode hoping it keeps going.
- **Planning passes and typed memory steps.** Every tool call the loop attempts is
  recorded as a typed **action step**, so a run's history reads "what was done" in
  order — and a call the gate refused or paused is recorded as an attempt, not as a
  tool failure. `--plan-interval <n>` (off unless set) adds a **planning pass**:
  before the first step, and then every `n` steps, the run's model is asked for a
  short plan **from the recorded state** — the task list, the action steps and the
  previous plan, not the conversation — and the plan is recorded as a **plan step**
  and injected as a turn the model can act on. A pass that cannot produce a plan is
  reported and the step proceeds unplanned, so planning never fails a run. Because
  the history is typed, one read (`store.getSteps`) returns tasks, actions and plans
  in order, and `/steps` renders exactly that. A delegated child never plans: the
  pass reads the leader's session. Because a planning call is the run's own model
  call and happens **outside** the loop, nothing in the recorded telemetry sees it;
  the run summary is where its cost is reported instead —
  `stop=completed steps=4 plans=2 plan_tokens=1234 plan_ms=4100` (`plan_tokens` is
  omitted when no backend reports usage), and `/steps` ends with a
  `planning: plans=…` footer.
- **Cost.** Priced models record their token cost per tool call; `/cost` shows
  the recorded totals.
- **Cost of the run's own model calls.** Planning passes and System One decisions
  are the run's **own** model calls, made outside the tool loop, so no tool
  telemetry sees them. Both are reported in the run summary, and `/decision`
  carries the decision layer's running total:
  `stop=completed steps=4 decisions=2 decision_tokens=52 decision_ms=180`. As
  with `plan_tokens`, tokens are omitted rather than reported as `0` when no
  backend reports usage, because `0` would read as "free", which is not what
  happened. A run that calls neither prints exactly what it printed before.
- **Decoding telemetry.** The decoding applied per step is recorded on each tool
  execution (`ToolDecoding` + token usage); `/decoding-report` summarizes it by
  `(tool, profile, model)` via `DecodingAnalyzer` (`@adaptivemcp/routing`).
- **Compression.** `--compress` routes large tool output through the headroom MCP
  server (`HeadroomMiddleware`); `/retrieve` fetches the original by hash.
- **Persistence.** `--history <file>` restores and saves the conversation as
  JSON; a file that is not a conversation (corrupt, or an array of things that are
  not messages) is ignored, so the run starts fresh instead of handing it to the
  model. `--session <id>` keeps the graph/stats session stable across runs.
- **Reporting.** `--report` sends each tool observation back to servers that
  expose the `report_observation` tool (the spec-legal client→server channel).
- **Server-governed policy.** Each server's `dev.adaptivemcp/tools-metadata`
  resource is read at startup and applied as a floor: static `owner`/`risk`/
  `description`, `require_approval`, and per-tool budgets (`/policy` shows what
  is in effect; `--no-server-policy` disables).
- **Guardrails & planning.** `--workflow <id>` enables cross-session
  graph/pattern learning: the learned context can include an observed tool
  procedure, and new failure-cascade/anomaly signals are injected into the
  conversation as warnings.

## Config file

Every option can live in a config file (YAML or JSON — JSON is a subset of YAML)
so a repeatable run is one flag instead of a wall of them. **Flags override the
file, and the file overrides the built-in defaults.**

```bash
adaptivemcp-agent --config agent.yaml --prompt "list my sources"
```

```yaml
# agent.yaml — one place for a repeatable setup
servers:
  - "qc=qc mcp" # stdio shorthand
  - '{"name":"mf","command":"npx","args":["-y","server-filesystem","."],"cwd":"/repo"}'
  - '{"name":"remote","url":"https://host/mcp"}' # HTTP MCP server
model: gpt-4o-mini
baseUrl: http://127.0.0.1:9931/v1 # overrides the local integration
apiKey: ... # or leave to $AI_API_KEY
db: .agent/agent.db
yaml: .agent/tools-metadata.yaml
session: dev
maxSteps: 12
planInterval: 3 # re-plan before the first step and every 3 after it
defaultRisk: high
compress: true
system1Backend: ollama,openai # one tier, or a list for failover
```

Allowed keys are the "how to run it" options: `servers`, `model`, `models`, `db`,
`yaml`, `session`, `workflow`, `history`, `baseUrl`, `apiKey`, `maxSteps`,
`planInterval`, `routerMinInvocations`, `defaultRisk`, `system1`, `system1Model`,
`system1Backend`, `awaitJobs`, `noOllama`, `noStream`, `autoApprove`, `context`,
`serverPolicy`, `compress`, `report`, `verbose`. An unknown key or a wrong type
is an error, not a silent no-op. Per-run choices (`--prompt`, `--interactive`,
`--list-tools`, `--help`, `--version`) are deliberately not configurable.

### The `--server` spec

`--server` takes either the stdio shorthand `"name=command args"`, or a JSON
object — for per-server `cwd`/`env`, **or an HTTP MCP server**:

```bash
# stdio with cwd/env
adaptivemcp-agent --server '{"name":"qc","command":"qc","args":["mcp"],"cwd":"/project"}'
# remote HTTP (needs auth on the server side)
adaptivemcp-agent --server '{"name":"qc","url":"https://qc.example.com/mcp"}'
```

### Authentication for remote servers

Static credentials are the simplest case — put an `Authorization` header on the spec. For a
server that advertises OAuth, opt in per server and the CLI does discovery and the grant:

```bash
# OAuth 2.1 authorization code, opened in a browser (default)
adaptivemcp-agent --server '{"name":"remote","url":"https://host/mcp","oauth":{}}'

# headless: follow the redirect without a browser
adaptivemcp-agent --server '{"name":"remote","url":"https://host/mcp","oauth":{"authorize":"fetch"}}'
```

The `oauth` object accepts:

| Key                                                                         | Meaning                                                                                                                                                                    |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize`                                                                 | `browser` (default; loopback callback, prints the URL) or `fetch` (headless driver)                                                                                        |
| `redirectUri` / `clientName` / `scopes`                                     | callback override, registration name, requested scopes                                                                                                                     |
| `grant`                                                                     | `authorization_code` (default), `client_credentials` (machine-to-machine), `jwt_bearer` (enterprise managed OAuth / SEP-990)                                               |
| `clientId`, `clientSecretEnv`                                               | pre-registered client; the **secret comes from an env var**, never argv or config                                                                                          |
| `clientPrivateKeyEnv`                                                       | PEM key for `private_key_jwt` (ES256) client authentication                                                                                                                |
| `clientMetadataUrl`                                                         | Client ID Metadata Document URL, used when the server advertises CIMD                                                                                                      |
| `idTokenEnv`, `idpTokenEndpoint`, `idpIssuer`, `idpClientId`, `idpAudience` | `jwt_bearer`: the operator's IdP ID token (env), and the IdP endpoint or issuer (the endpoint is discovered from `{issuer}/.well-known/openid-configuration` when omitted) |

What the client does, in the flow the server chooses: path-based protected-resource
metadata, RFC 8414/OpenID authorization-server metadata, dynamic registration (or the
configured identity), PKCE **S256** with a `resource`-bound token, refresh on `401`, and
scope step-up on `403 insufficient_scope`. `client_credentials` never performs an
authorization request; `jwt_bearer` exchanges the ID token for an ID-JAG and presents that.
A PRM that names a different origin is refused before anything is authorized.

## Models

The agent has a **catalog of model integrations**. Adaptive MCP picks which one
serves each turn from the `Router`'s learned per-tool recommendation — the
cheapest model for fast tools, the lowest-latency one for slow tools — falling
back to a default until there is enough signal.

Built-in integrations (only those whose key is set become active):

| id               | provider                      | default model             | key                            |
| ---------------- | ----------------------------- | ------------------------- | ------------------------------ |
| `local`          | OpenAI-compatible (llama.cpp) | `Qwen/Qwen3-8B`           | `LLAMA_API_KEY` / `AI_API_KEY` |
| `openai`         | OpenAI-compatible             | `gpt-4o-mini`             | `OPENAI_API_KEY`               |
| `anthropic`      | Anthropic                     | `claude-3-5-haiku-latest` | `ANTHROPIC_API_KEY`            |
| `google`         | Google                        | `gemini-2.5-flash`        | `GOOGLE_GENERATIVE_AI_API_KEY` |
| `ollama-<model>` | Ollama (auto-discovered)      | each pulled model         | none (local)                   |

- **Ollama (auto-discovered).** On startup the agent queries a running Ollama
  server's `GET /api/tags` (default `http://127.0.0.1:11434`, override with
  `$OLLAMA_BASE_URL`) and registers each pulled model as an integration
  (`ollama-qwen3-5-4b`, `ollama-tev1-0-8b`, …). Discovery is best-effort: if the
  server is down the catalog simply starts without those entries. `--no-ollama`
  disables it.
- **Key pooling.** Several keys for the same provider/model (e.g.
  `OPENAI_API_KEY`, `OPENAI_API_KEY_2`, `OPENAI_API_KEY_3`) become a _key pool_:
  one catalog entry whose `ChatModel` is a `PooledChatModel` that round-robins
  across the keys and fails over to the next one, cooling a key down, when a call
  throws (rate limit, auth, transient error). `$NAME` and `$NAME_2…` are pooled;
  _alternative_ env names (e.g. `AI_API_KEY` vs `LLAMA_API_KEY`) are not — the
  first set one wins. `/models` shows `(N keys pooled)`.
- `--model <id>` pins one catalog model (turns adaptive selection off).
- `/models` lists the active integrations; the REPL prefixes each turn with the
  model being used, e.g. `[local]`.
- `--models <file>` (or `$AGENT_MODELS`) adds or overrides integrations:

```json
{
  "default": "local-cheap",
  "models": [
    {
      "id": "local-cheap",
      "provider": "openai-compatible",
      "model": "Qwen/Qwen3-8B",
      "baseURL": "http://127.0.0.1:9931/v1",
      "apiKeyEnv": "LLAMA_API_KEY",
      "costWeight": 1,
      "latencyWeight": 1,
      "default": true
    },
    {
      "id": "local-fast",
      "provider": "openai-compatible",
      "model": "Qwen/Qwen3-8B",
      "baseURL": "http://127.0.0.1:9931/v1",
      "apiKeyEnv": "LLAMA_API_KEY",
      "costWeight": 2,
      "latencyWeight": 0.5
    }
  ]
}
```

A catalog file that cannot be read, is not JSON, or whose `models` entry lacks an `id` stops
the run before anything spawns, with the file and the problem named (`exit 3`) — a bad catalog
is configuration, never a mid-run surprise.

`costWeight`/`latencyWeight` feed the Router (lower latency weight = faster).
Selection starts after `--router-min-invocations` (default 10) observations per
tool, so it needs either a few runs against a persistent `--db` or a lower
threshold for demos.

### System One decisions (fast path)

`--system1` adds a _System-1_ decision layer in front of the router: one cheap,
local call to an Ollama System One model
([`/v1/systemone`](https://docs.ollama.com/api/systemone)) that turns the learned
Adaptive MCP metadata (tool reliability, annotations) plus the user's request
into a single JSON verdict on **which model**, **which tool** (if any), and
**which decoding profile** to use. The loop applies the verdict before the slower
chat model runs; when the decision model is down or not confident, it declines
and the Router/`--model` fallback takes over.

```bash
ollama pull tev1:0.8b          # a local System One model
pnpm dev -- --system1          # uses $SYSTEM1_MODEL, else tev1:0.8b
```

- `--system1-model <id>` selects the decision model (`$SYSTEM1_MODEL`).
- `--system1-backend <ollama|openai>` selects the tier (`$SYSTEM1_BACKEND`,
  default `ollama`): the local Ollama endpoint above, or the remote
  OpenAI-compatible tier below. The `openai` tier needs a model — pass
  `--system1-model` or set `$SYSTEM1_MODEL` (there is no guessed default, since
  a wrong hosted model name is a runtime 404); a bad tier or missing model
  fails fast (`exit 2` for an invalid tier selector, `exit 3` for a missing
  model).
- The same flag accepts a **comma list** for failover:
  `--system1-backend ollama,openai` (or `$SYSTEM1_BACKEND=ollama,openai`)
  resolves to a two-tier chain — `TieredSystemOneBackend` tries the local tier
  first and falls back to the remote tier **on errors only** (one fallback per
  decision call; the selector rejects more than two tiers). In a list,
  `--system1-model` names the `openai` element and the `ollama` element keeps
  its local default (`$SYSTEM1_MODEL`, else `tev1:0.8b`):

  ```bash
  # local tier answers when healthy, hosted gpt-4o-mini on failure
  pnpm dev -- --system1 --system1-backend ollama,openai --system1-model gpt-4o-mini
  ```

- The backend URL reuses `$OLLAMA_BASE_URL` (default `http://127.0.0.1:11434`).
- `/decision` shows the last decision (model, tools, decoding, confidence,
  rationale) plus what the decision layer's calls have cost this run
  (`decisions=… decision_tokens=… decision_ms=…`), which nothing else reports —
  the loop's telemetry only ever sees tool executions.

**Remote backends.** The decision layer is not tied to a local Ollama. The same
`DecisionBackend` seam has a second, remote tier: `OpenAiSystemOneBackend` posts
one prompt to any OpenAI-compatible `/chat/completions` endpoint (a hosted
`gpt-4o-mini`, a self-hosted vLLM/llama-server, or a gateway) and coerces the
JSON reply back into the `SystemOneResponse` shape, so hosts without a local
`tev1` model can still use the fast path. From the CLI:

```bash
pnpm dev -- --system1 --system1-backend openai --system1-model gpt-4o-mini
```

or inject it (or any backend) programmatically — the injected backend
overrides the built-in Ollama construction entirely:

```ts
import { OpenAiSystemOneBackend } from "@adaptivemcp/agent";

const provider = runtime.systemOneProvider(catalog, {
  backend: new OpenAiSystemOneBackend({
    model: "gpt-4o-mini", // required
    baseURL: process.env.SYSTEM1_BASE_URL, // defaults to $SYSTEM1_BASE_URL, else OpenAI
    apiKey: process.env.SYSTEM1_API_KEY, // defaults to $SYSTEM1_API_KEY, else $OPENAI_API_KEY
  }),
});
```

To exercise the remote tier against a real endpoint (opt-in, skipped when the
backend is absent so the default `pnpm test` stays offline):

```bash
SYSTEM1_LIVE=1 \
SYSTEM1_LIVE_BASE_URL=https://api.openai.com/v1 \
SYSTEM1_LIVE_API_KEY=$OPENAI_API_KEY \
SYSTEM1_LIVE_MODEL=gpt-4o-mini \
pnpm test:system1
```

**Failover across tiers.** Pass several backends and they compose into one
tiered decision backend (`TieredSystemOneBackend`) that keeps the fast path
fast:

- **Ordering by `tier`** — local first (`0`), remote second (`1`); pass them
  in any order, the tier field decides.
- **Errors only** — a tier falls through to the next on transport/HTTP errors
  (connection refused, timeout, 4xx/5xx, unparseable reply). A _low-confidence_
  verdict never triggers failover: the tier answered, and declining on
  confidence is the advisor's call.
- **One shared timeout budget** — `timeoutMs` (default 8000ms) is split across
  the tiers, so failover can never double decision latency: a hung local tier
  burns only its slice and the remote tier still gets the rest.
- **One fallback per decision call** — at most a primary plus one fallback
  (constructing with more than two backends throws); the cap is structural.
- **Attribution** — `/decision` reports which tier answered, e.g.
  `backend openai:gpt-4o-mini (fell back from ollama:tev1:0.8b)`.

```ts
import { OllamaSystemOneBackend, OpenAiSystemOneBackend } from "@adaptivemcp/agent";

const provider = runtime.systemOneProvider(catalog, {
  backends: [
    new OllamaSystemOneBackend({ model: "tev1:0.8b" }),
    new OpenAiSystemOneBackend({ model: "gpt-4o-mini" }),
  ],
  onFallback: (error, from, to) => console.warn(`failover ${from.id} → ${to.id}`),
  onError: (error) => console.error(`decision declined: ${error}`), // every tier failed
});
```

`onFallback` fires when a tier fails and the next one is actually tried;
`onError` still means the decision layer declined entirely (all tiers failed).

### Against your own endpoint and servers

```bash
AI_API_KEY=... AI_BASE_URL=https://api.openai.com/v1 AI_MODEL=gpt-4o-mini \
pnpm dev -- \
  --server "files=npx -y @modelcontextprotocol/server-filesystem /tmp"
```

- `--server "name=command args"` is repeatable; tool names are always namespaced
  `<server>_<tool>` (a sanitised collision — `read.file` and `read_file` are the
  same name — gets a numeric suffix, so every tool stays callable). For a server that needs its own working directory or
  environment (e.g. QC, which resolves `qc.toml` and secrets from `cwd`), pass a
  JSON object instead:
  `--server '{"name":"qc","command":"/path/.venv/bin/qc","args":["mcp"],"cwd":"/path/project","env":{"QC_SQLITE_PATH":"/path/demo.db"}}'`.
  A spawned server does **not** inherit the agent's environment (API keys stay in the
  agent); it sees only `PATH`/`HOME`/`USER`/`SHELL`/`TERM`/`LOGNAME` plus the `env`
  you name here. Remote servers use the Streamable HTTP form:
  `--server '{"name":"remote","transport":"http","url":"http://127.0.0.1:8765/mcp","headers":{"Authorization":"Bearer …"}}'`
  — prefer a config-file `servers` entry for static headers, since argv is visible in
  the process list.
- `--prompt "..."` runs a single turn and exits instead of starting the REPL.
- `--no-stream` disables token streaming; `-v/--verbose` prints applied decoding
  and the derived view after a one-shot run.
- `AI_BASE_URL` accepts any OpenAI-compatible endpoint (OpenAI, Ollama, llama.cpp,
  vLLM, ...).
- `--no-ollama` skips Ollama model auto-discovery; `--system1` /
  `--system1-model <id>` / `--system1-backend <ollama|openai>` enable and
  configure the System One decision layer (see
  [System One decisions](#system-one-decisions-fast-path)).
- `--default-risk <low|medium|high|none>` sets a local fallback risk for tools
  whose server sends no MCP `annotations` (default `medium`), so the approval
  gate has a seed even for thinner third-party servers. A server's own
  annotations always win, and existing (human/learned) values are never
  overwritten. Each server's `initialize` instructions are surfaced to the model
  as clearly-labelled **untrusted** data, never as higher-priority directives.
- `--await-jobs` makes the agent poll a long-running tool's job handle to
  completion (via the server's `get_job_status`) before the loop continues, for
  asynchronous servers. `--await-jobs` is off by default.
- `--list-tools` prints discovered tools and exits; `--db`/`--yaml` persist the
  store and the derived view of the agent's own store (the MCP server keeps its
  own).
- Exit codes are stable: `0` ok, `1` runtime error, `2` usage/no-server,
  `3` provider/catalog config, `4` the gate blocked at least one call, `5` the run
  paused for a decision and can be resumed (`src/exit-codes.ts`). `4` describes the run, not one call: the model still
  receives the denial and may finish its turn, but a supervising script can tell
  that something was refused.

## Architecture

```text
LLM provider (AI SDK)  ── owns completion ──►  routing / decoding recommendations
      ▲
      │ messages                    AgentRuntime (Adaptive MCP)
runAgent loop (plan → tools) ──► ThinClient (approval + retry + middleware
      │                                          + execution graph)
      ▼
Toolset (stdio MCP / in-memory) ──► tools from one or many servers
      │
      ▼
TelemetryRecorder → MemoryStore → Evaluator / GraphAnalyzer → ExtensionController
                                   → tools-metadata view (YAML/JSON)
```

- **Model seam** (`ChatModel`): `AiSdkModel` (Vercel AI SDK, OpenAI-compatible,
  `step` + `stream`) and `ScriptedModel` (deterministic, for tests/demo). Each
  model advertises the decoding knobs it supports (`capabilities`);
  `AgentRuntime.decodingProvider(...)` resolves learned profiles against them and
  applies them to each step. `stream()` powers the REPL's token streaming.
- **Transport seam** (`Toolset`): `StdioToolset` (official MCP SDK), `InMemoryToolset`,
  and `AggregateToolset` for multiple servers.
- **Execution seam** (`AgentExecutor`): `AgentRuntime`, which wires
  `AdaptiveRuntime` + `ThinClient` + `GraphTrackingMiddleware`.

See [`docs/architecture.md`](./docs/architecture.md) and [`AGENTS.md`](./AGENTS.md).
The five agent archetypes, their components, and where this host stands against
them: [`docs/archetypes/`](./docs/archetypes/README.md). What ships next, and the
evidence that would justify it: [`docs/roadmap.md`](./docs/roadmap.md). Using the
agent with Basalt (a Basalt app's `/mcp` or `@basaltkit/ai-mcp`) and Strata (Klavis's
MCP router): [`docs/integrations.md`](./docs/integrations.md).

## Security

How to report a vulnerability privately, the trust boundaries, and the mitigations:
[`SECURITY.md`](./SECURITY.md). The short version:

- **Local by default.** The stdio transport spawns a local MCP server, which is
  what the examples and the whole test suite use.
- **HTTP is a _client_ transport** — `--server` takes a JSON object with a `url`
  for a shared or remote server (`src/mcp/http.ts`). Credentials are transport
  concerns: static headers on the server spec and/or the `OAuthMiddleware` from
  `@adaptivemcp/thin-client`, both of which set `Authorization`. A rejected
  request comes back as a failed tool result carrying the status (a `401` is not
  thrown), so the auth middleware can refresh and retry.
- **Untrusted input stays untrusted.** Server `initialize` instructions reach the
  prompt labelled as data; a skill's files are confined to that skill's own
  directory; and a `require_confirmation` call is denied rather than run when
  there is nobody to ask (see **Approvals** above).
- **A stdio server sees a minimal environment** (`PATH`, `HOME`, `USER`, `SHELL`, `TERM`,
  `LOGNAME` and their Windows equivalents) plus the `env` named in its spec — never the
  agent's API keys or OAuth secrets; the `--history` file and the skill trust record are
  written owner-only (`0600`); server-supplied elicitation text has control characters
  stripped before it reaches a terminal. The last internal audit and its open
  recommendations: [`docs/security-audit-2026-12-15.md`](./docs/security-audit-2026-12-15.md).
- Dependency overrides in `pnpm-workspace.yaml` pin patched transitive versions
  pulled by the MCP SDK (see the
  [Adaptive MCP README](https://github.com/kemalelmizan/adaptive-mcp#security)).
  Run `pnpm audit --prod` before releases.

## License

MIT. Copyright (c) 2026 Kemal Elmizan.
