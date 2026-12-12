# AGENTS.md — Adaptive MCP Agent

This repo is the **product implementation** of Adaptive MCP: a provider-agnostic,
MCP-native agent that owns both the LLM completion and the tool execution, so the
`@adaptivemcp/*` libraries finally have a real host generating real telemetry.

It is a **consumer** of the sibling `adaptive-mcp` monorepo, not a fork. Use every
Adaptive MCP library; never reimplement the learning loop here.

## Relationship to `adaptive-mcp`

- Libraries are consumed from **npm** (`@adaptivemcp/*`, published at 0.4.x and
  up). No sibling checkout or `link:` is needed to build or test this repo.
- **Keep the pinned `@adaptivemcp/*` versions current** when a library changes:
  publish it from `../adaptive-mcp`, then bump the ranges here.
- Do not modify `../adaptive-mcp` from here. If a library needs a change, do it in
  that repo, publish, then bump the dependency here.
- No first-class `adaptiveTool`/`adaptiveSkill`/`adaptiveIntent`/`adaptiveWorkflow`.
  MCP standardizes capabilities; Adaptive MCP learns behavior.

## Requirements

- **Node 22+** (Node 26 recommended; `node:sqlite` without a flag).
- **pnpm 11+** (pinned `pnpm@11.15.1`).

## Commands

```bash
pnpm install
pnpm build         # tsc -> dist/
pnpm typecheck     # tsc --noEmit
pnpm test          # vitest (offline; scripted model + in-memory toolset)
pnpm lint          # eslint
pnpm format        # prettier --write (the tree is formatted; this is a no-op on a clean tree)
pnpm format:check  # what the gate runs
pnpm demo          # offline vertical slice: loop -> telemetry -> derived view
pnpm dev           # interactive REPL (streaming, multi-turn)
pnpm dev -- --prompt "..." --server "fs=npx ..."   # one-shot
pnpm dev -- --compress --history /tmp/agent-history.json --session dev
pnpm dev -- --config agent.yaml   # options from a file (flags override it)
pnpm dev -- --help # CLI (tsx)
pnpm release:prepare minor      # release, phase 1: version + notes + gates + build (no OTP)
pnpm release:publish --otp CODE # release, phase 2: publish + commit + tag + notes (fast)
pnpm skills:scan                # scan skills for known-malicious patterns; record the verdicts
```

**Releasing from a tag needs no credential at all.**
`.github/workflows/release.yml` runs on a pushed `v*` tag: it checks that the tag is the
`package.json` version, builds, and publishes through npm **trusted publishing** (GitHub
OIDC), polls until the registry serves the version, then writes the release notes and opens
the GitHub Release — the same generator the local flow uses (`scripts/release-notes.ts`), so
the two paths cannot describe a release differently. It is idempotent: a re-run skips a
version the registry already serves, because a release that published and then failed should
be finishable, not blocked by its own success. Nothing else runs there — every gate
stays local (`pnpm ci`). `package.json` must carry the matching `repository.url`, and
the trusted publisher on npmjs.com must name owner `adaptivemcp`, repository `agent`,
workflow `release.yml`, with `npm publish` allowed. To cut one: bump the version, commit,
tag `vX.Y.Z` on that commit, push the tag. To preview what a version's notes would say:
`node scripts/release.ts notes --version X.Y.Z`.

**Locally, releasing is two phases, because they need different things.**
`pnpm release:prepare <patch|minor|major>` is the slow, OTP-free half: it refuses
a dirty tree, refuses a version already on the registry, derives the release notes
from the commits since the last tag, runs the gates, builds, bumps `package.json`,
and stores the pending release in `.release/state.json`.
`pnpm release:publish --otp <CODE>` is the fast half and the **only** step in this
local flow that needs the second factor — so the code cannot expire while tests run. It publishes,
commits the bump, tags with those notes (`git tag -F`, so `tag.gpgSign` cannot
open an editor), and opens a GitHub Release. Nobody writes release prose by hand,
and `publish` refuses a tree that changed beyond `package.json`. It also waits for
the registry to **serve** the new version before it commits and tags — a tag is a
claim about npm, and the registry is eventually consistent, so success from the
publish command is not yet a version anyone can install. If the version never
appears, `publish` stops before the tag and leaves the prepared tree intact (a
re-run finishes it); `--skip-verify` is only for a machine that cannot read the
registry at all.

**Config file.** `--config <file>` (YAML or JSON) holds the "how to run it"
options (`servers`, `model`, `db`/`yaml`, `session`, `maxSteps`, `system1*`, …),
so a repeatable run is one flag. Flags override the file, the file overrides the
defaults; unknown keys and wrong types are errors. `src/agent-config.ts` loads
and validates it; `parseFlags`/`resolveArgs` (`src/cli-args.ts`) do the layering.
Per-run choices (`--prompt`, `--interactive`, `--list-tools`, `--help`,
`--version`) are not configurable. `--server` also accepts a JSON object for
per-server `cwd`/`env` and for HTTP MCP servers.

By default `pnpm dev` targets a local `llama-server`
(`${AI_BASE_URL:-http://127.0.0.1:9931/v1}`, key `$AI_API_KEY`/`$LLAMA_API_KEY`)
and the sibling `adaptive-mcp` example MCP server; `AI_*` flags/env override both.

**Gate denials are visible to scripts.** `ToolExecutionResult.executed === false`
means the _gate_ blocked the call, as opposed to the tool running and failing; a
one-shot run that blocked at least one call exits `4` (`ExitCode.ApprovalDenied`).
`decision` alone cannot tell the two apart — an **approved** confirmation also
carries `decision: "require_confirmation"`.

**Definition of done:** `pnpm build` + `pnpm typecheck` + `pnpm test` + `pnpm lint`
all green.

**Type-checking covers the tests.** `pnpm typecheck` runs two configs: the build
config (`tsconfig.json`, which excludes `**/*.test.ts` so `pnpm build` never emits
them) and `tsconfig.test.json`, which includes them. Until the second config
existed, **30 type errors sat in the suite unnoticed** — vitest transpiles without
checking, so only a runtime failure would ever have revealed them.

**Trap when editing a tsconfig:** a malformed one makes `tsc -p` ignore it and
compile the whole tree in place (no `outDir`), emitting `.js` beside every source
file — and those then shadow the `.ts` modules in vitest's module resolution. If
tests suddenly fail with `exports is not defined`, look for emitted files under
`src/` and delete them.

**The CLI has an end-to-end test.** `src/cli.e2e.test.ts` spawns the real entry
point against two local fixtures — `src/testing/openai-stub.ts` (an
OpenAI-compatible endpoint) and `src/testing/mcp-server.ts` (a stdio MCP server) —
so flags, catalog, MCP transport, loop, runtime and renderer are exercised
together with no network. `tsconfig.json` excludes `src/testing/**`, so no fixture
is ever built or published; the tests run them through `tsx`.

**Formatting is gated.** The tree was normalized once (2026-12-13, #49) and prettier is
pinned to an exact version, so `pnpm format` is a no-op on a clean tree and
`pnpm format:check` runs in `pnpm ci`. The mass reformat is listed in
`.git-blame-ignore-revs`, so `git blame` skips it. Package-manager files
(`pnpm-lock.yaml`, `pnpm-workspace.yaml`) are in `.prettierignore`: pnpm owns them.

**Coverage gate.** `pnpm test:coverage` enforces ratcheted v8 thresholds
(`vitest.config.ts`); `pnpm ci` runs it. Type-only modules and the CLI/REPL entry points
are excluded — `src/cli.ts` runs `main()` at import time, so it is exercised by
spawning it (`src/cli.e2e.test.ts`) and `src/repl.ts` has a unit test; what the
gate measures is the library core and adapters, by import.

**Local gates** (`pnpm ci`, i.e. `scripts/ci.sh`) enforce the same on this machine; there
is no hosted CI. The `@adaptivemcp/*` dependencies come from npm (they are published, not
`link:`ed), so the install comes from the registry and needs no sibling checkout.
`pnpm ci --conformance` runs the official client harness against
`scripts/conformance-client.mjs`, whose flags select the interaction a scenario grades:
`--call` (a scripted model asks for a tool), `--auth` (OAuth discovery), `--client-credentials`
and `--cross-app` (the two machine grants), `--elicitation` (SEP-1034 defaults). Every client
scenario the harness ships passes; there is no expected-failures baseline.

The gates run **Node
26** (the documented recommendation), where `node:sqlite` is available without a
flag. `pnpm ci --integration-qc` is opt-in because it needs QC's Python toolchain
against a sibling `qc` checkout.

## Architecture (seams)

The agent is three seams plus a loop (`src/`):

| Seam      | Interface                        | Implementations                                                                                                                                                           |
| --------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model     | `ChatModel` (`src/types.ts`)     | `AiSdkModel` (Vercel AI SDK, OpenAI-compatible; `step` + token streaming), `ScriptedModel` (tests/demo)                                                                   |
| Transport | `Toolset` (`src/mcp/toolset.ts`) | `StdioToolset` (official MCP SDK, stdio), `HttpToolset` (official MCP SDK, Streamable HTTP), `InMemoryToolset` (tests/demo), `AggregateToolset` (namespaced multi-server) |
| Execution | `AgentExecutor` (`src/types.ts`) | `AgentRuntime` (`src/runtime.ts`)                                                                                                                                         |

`runAgent` (`src/agent/loop.ts`) is the tool-calling loop: ask the model for one
step, execute any tool calls through the executor, append the results, repeat
until no tool calls or `maxSteps`. Each step's model can be chosen by
`selectModel` (Adaptive MCP routing via `AgentRuntime.modelProvider`) from the
`src/models/` catalog; `--model <id>` pins one. An optional `decide`
(`DecisionProvider`, e.g. `AgentRuntime.systemOneProvider`) runs first and may
override the step's model, tool subset, and decoding.

The model catalog (`src/models/`) is the _pool of resources_: it auto-discovers
pulled Ollama models from `GET /api/tags` (`src/models/ollama.ts`) and pools
several keys for the same provider/model (`OPENAI_API_KEY`, `OPENAI_API_KEY_2`,
…) into one `PooledChatModel` (`src/models/pool.ts`) that fails over between
them. The System One decision layer (`src/decision/`) is a separate, local,
non-chat HTTP seam — never a `ChatModel`.

**Skills** (`src/skills.ts`) are host-owned instructions, not a protocol concept
(ADR-004): a directory of `<name>/SKILL.md` files, discovered from `--skills <dir>`
(plus the `./skills` convention and the user-level `$XDG_CONFIG_HOME/agent/skills`)
and exposed to the model as an ordinary toolset (`skillsToolset`, namespaced
`skills_*`), so reading one goes through `AgentRuntime.execute` like any MCP tool.
The levels are searched in precedence order — explicit, then project, then user —
and a name defined at a higher level wins, so a project skill overrides the user's
copy of the same name rather than merging; the prompt groups the listing by level so
each skill's provenance is visible. Only `name`/`description` enter the system
prompt — progressive disclosure — and the body is fetched on demand; the read tool
is confined to the skill's own directory — real paths are resolved, so a symlink out is
refused, not followed — and a malformed `SKILL.md` is warned about and skipped rather
than failing the run.

**Skill trust** (`src/skill-trust.ts`) decides whether a skill is offered at all, which
is the control that matters for the real threat: a `SKILL.md` is instructions the model
obeys. An untrusted skill is **neither listed in the prompt nor readable** — the listing
is itself a foothold, since names and descriptions are injected for every skill — so
unvetted text never enters the context window. Trust is _declared by the operator, never
by the skill_ (a malicious `SKILL.md` would simply claim to be trusted), so the record
lives outside it, in `$XDG_CONFIG_HOME/agent/skills.trust.json`, keyed by the skill's
**content hash**: "I reviewed this" is worth nothing if the bytes can change underneath
the review. The operator's own trees are trusted by default — `--skills`, the project's
`./skills`, the user-level shelf; nothing arrives without them putting it there — a
directory they got elsewhere is named with `--skills-untrusted`, and a **blocked**
verdict refuses a skill whatever else says. `--skills-trust <name>` vouches for one by
recording its hash, and `--skills-list` prints the discovered skills with their level,
hash and status. A scan (a separate, out-of-band step) is what turns "unvetted" into a
recorded verdict — the runtime never fetches and never scans.

**Scanning** (`src/skill-scan.ts` + `scripts/scan-skills.ts`, `pnpm skills:scan`) is
that step. It turns the discovered skills into the document `cisco-ai-defense/mcp-scanner`
reads (`static --resources`) and records the report as trust entries. `yara` is the
keyless detection engine — note that `prompt_defense` is _not_ an analyzer (passing it
does nothing) and that the scanner exits `0` even when it finds a threat, so the
verdict lives in the report and nowhere else. Two things the integration learned the
hard way: the scanner analyses the **URI** as well as the text, so targets carry a
skill-relative path (an absolute `/tmp/...` URI is flagged as system manipulation on
perfectly ordinary text, and it leaks the machine's layout), and a file the report never
mentions is **not** cleared — absence of a finding is not a finding of absence. A clean
scan is recorded as exactly that: a pattern scan found nothing, which is not the same
as safe.

**Delegation** (`src/delegation.ts`) is a `task` tool, off unless `--task`: a
sub-agent that runs in its own session and returns only its result. Two rules
bound it — the child never auto-approves (delegation must not amplify authority)
and it never receives the `task` tool itself (recursion is bounded). A **named
agent** is a skill whose frontmatter declares `tools`/`deny`: `narrowTools`
intersects it with the parent's list, so a definition can only narrow, and an
unknown name fails the call rather than quietly acting as a generalist. Its
completion notifications arrive through `AgentRuntime.queueMessage`, which
`review()` drains one step at a time.

**Task list** (`src/tasks.ts`) is the shared plan, off unless `--tasks`:
`tasks_create`/`tasks_list`/`tasks_update` over the `spec` `Task` that `memory`
persists, with the store's `readyTasks` doing the dependency ordering — an id that
names no task blocks, so a typo is visible rather than skipped. It is an ordinary
toolset like the others, so writing a task lands in the same graph and telemetry as
any other call; `tasksPrompt()` is the system-prompt paragraph and lives with the
tools so the two cannot drift.

**Orchestration modes** (`src/modes.ts`) name the coordination pattern, off unless
`--mode <name>`: `coordinate` / `route` / `broadcast` / `tasks`. A mode is run
policy, not a protocol concept: it implies the toolsets it rests on (`task`, and
`tasks_*` for `tasks`), contributes a paragraph to the system prompt, and — for
`tasks` — passes a `StopGuard` into the loop (`RunAgentOptions.stopGuard`),
consulted when the model stops calling tools. That guard is what makes "loop until
the plan is done" a fact rather than a request; a delegated child deliberately does
not inherit it, because a child is not the leader and cannot see the leader's list.

**Typed memory steps** (`src/steps.ts`) are the history a run leaves, in the shape
`spec` fixes (`Task`/`ActionStep`/`PlanStep`, one replayable read) and `memory`
persists. The runtime records an `ActionStep` for **every attempted call** — a gate
refusal or a pause is recorded as an attempt with the reason in its summary and no
`error`, because the tool never ran and the learned reliability signal must not see
a failure — which is why history reads "what was done" rather than "what telemetry
happened to capture". `--plan-interval <n>` (off unless set) adds a **planning
pass**: before step 1 and every `n` steps after it, the run's model is asked for a
short plan from the **recorded** state (the task list, the action steps, the
previous plan) rather than from the conversation, the plan is stored as a
`PlanStep`, and it is injected as a turn the model can act on. A pass that cannot
plan is reported (`warning: planning pass skipped (…)`) and the step proceeds
unplanned; a delegated child never plans. The loop seam is `steer`
(`RunAgentOptions.steer`, the pre-step mirror of `review`), and `/steps` renders
the merged history. A planning call is the run's **own** model call made _outside_
the loop, so the Adaptive MCP observation path never sees it — the CLI's run
summary is where it is accounted for (`plans=… plan_tokens=… plan_ms=…`, via
`PlanningPassOptions.onCall` → `PlanUsage`), with a `planning:` line on `/steps`
for the REPL (#73).

**The REPL is the same host** (`src/repl.ts`): it hands the loop its options
wholesale (`ReplOptions` extends the loop's `RunAgentOptions`), so run policy
applies interactively — `--mode tasks` holds a turn open until its list is done and
`--plan-interval` re-plans here too. A host that re-lists the options it knows
instead of forwarding them silently drops the next seam; that is exactly how
`steer`/`stopGuard` went missing here, working in a one-shot run and doing nothing
interactively.

**Context assembly** (`src/context.ts`) is one place where the system prompt is
chosen, ordered and counted. Each section carries its `id`, `kind`, `source`,
`priority` and `reason`; sections are ordered by priority (ties keep declaration
order) and empty ones are dropped. The run summary reports `context=<n>tok(est)` — an
_estimate_, labelled as one, because real usage only exists after the provider reports
`ChatUsage`. This exists so budgets, provenance and measurement have somewhere to
attach; selection, retrieval and retention are deliberately separate and not built yet
(ADR-005 in `adaptive-mcp`).

**Context budgets** are part of that assembly: `--context-budget <tokens>` caps the
whole prompt, `--context-budget-skills|tasks|resources` cap one kind, and the config
file takes a `contextBudget` object. Sections are removed **whole**, lowest priority
first, and the cap is measured on the joined text so it matches what is printed. A
section is never truncated: half a skill is worse than none, because the model cannot
tell it is reading a fragment. The summary says what happened
(`context_kinds=base:17,skills:60 context_budget=200 context_dropped=1`).

**The context catalog** (`src/context-catalog.ts`) is the observability half:
`--list-context` and the REPL's `/context` list every section that is in the prompt
(`loaded`) plus the skills, MCP resources and tools the host knows about
(`discovered`), with their source/level and estimated cost. Resource listing is a
round trip per server, so it only happens when the catalog is asked for — a one-shot
run never pays it. Per-item load tracking is recorded (next paragraph) rather than
inferred: the column shows how often the _host_ loaded an item, not when a model happened
to read it mid-run.

**Context-load telemetry** now exists: after assembly the host records every kept section
through `runtime.adaptive.memory.recordContext?.()` (best-effort — the store's methods are
optional), and `formatContextCatalog(items, { loads })` prints how often each item has been
loaded. That is the first half of ADR-005's P1 on the host side; selection still does not
read it, because the benchmark has not shown selection to be worth building (#75).

**Remote-server auth** (`src/mcp/oauth.ts`) is the client half of MCP authorization: path-based
protected-resource metadata (a PRM naming another origin is refused before anything is
authorized), RFC 8414/OpenID authorization-server metadata, dynamic registration or a
configured identity, PKCE S256 with an RFC 8707 `resource`, refresh on `401`, and scope
step-up on `403 insufficient_scope`. Three grants are explicit modes rather than one flow with
switches: `authorization_code` (a person), `client_credentials` (machine-to-machine, no
authorization request, refuses to start without a pre-registered identity), and `jwt_bearer`
(SEP-990: exchange an IdP ID token for an ID-JAG, RFC 8693, then present it; the IdP token
endpoint is discovered from the issuer's OIDC document when not configured). Client
authentication follows what the server advertises — `client_secret_basic`, `_post`,
`private_key_jwt` (ES256) or a CIMD URL client id. **Secrets and tokens are passed by env-var
name** (`clientSecretEnv`, `clientPrivateKeyEnv`, `idTokenEnv`), never in argv.

**Elicitation** (`src/elicitation.ts`) answers a server's `elicitation/create` request, and is
**off unless `--elicitation` is given**: a server should not ask a host that cannot answer.
`defaults` accepts with the schema's declared defaults (SEP-1034); `decline` refuses;
`prompt` renders the whole form, reads schema-typed answers (arrays as JSON), shows a review
where `edit <field>` re-opens one field and `submit? [Y/n]` sends, and declines rather than
sending a value the schema rejected twice. URL-mode requests show the link in prompt mode,
refuse a non-http(s) URL without displaying it, and — after a confirmation — wait briefly for
`notifications/elicitation/complete`, which corroborates the person's answer rather than gating
it. In the REPL the form borrows the REPL's readline; with no TTY, prompt mode declines.

**MCP resources** (`src/resources.ts`) are the first context source that is external to
the host: the servers list them, the prompt carries a one-line index (`name: uri`), and
`resources_read_resource` reads one on demand, with `offset`/`limit` for a partial read.
The read is confined to URIs the servers actually listed — a resource is untrusted
server content, so the catalog is the boundary — and it goes through
`AgentRuntime.execute`, taking the gate, telemetry and execution graph like any tool.

`AgentRuntime` is the bridge into Adaptive MCP. It wires `AdaptiveRuntime`
(telemetry → store → evaluation → derived view), `ThinClient` (approval gate +
retry + middleware), and `GraphTrackingMiddleware`, and exposes:

- `execute(call, spec)` — the only path a tool call should take (records telemetry,
  runs the gate, applies middleware, updates the view);
- `runAdaptation()` — `router.routeAll()` + `orchestrator.planAll()`;
- `evaluateWorkflows()` — cross-session/workflow learning;
- `toolsMetadata(mime?)` — the derived `tools-metadata` view;
- `suggestDecoding(tool, capabilities, { intent })` — advisory decoding profile.
- `decodingProvider(capabilities, { tool, intent })` — a `DecodingProvider` for
  `runAgent` that applies the strongest learned decoding profile to each step.
- `suggestModel(tool, { server })` — the `Router`'s learned model id for a tool.
- `modelProvider(catalog, { tool, server })` — a `ModelSelector` for `runAgent`
  that routes each step to the learned model (or the catalog default).
- `systemOneProvider(catalog, { model, backend, backends })` — a
  `DecisionProvider` for `runAgent` backed by a fast System One model. One cheap
  call decides model + tool intent + decoding from the learned metadata; it
  declines (falling back to `modelProvider`) when the backend fails or is not
  confident. Two backends are wired behind the same `DecisionBackend` seam: the
  local Ollama one (`/v1/systemone`, `tev1:0.8b` by default) and a remote
  OpenAI-compatible one (`OpenAiSystemOneBackend`, tier 1) that prompts any
  `/chat/completions` endpoint. The CLI selects a tier with
  `--system1-backend ollama|openai` (`$SYSTEM1_BACKEND`, default `ollama`; the
  `openai` tier needs `--system1-model`/`$SYSTEM1_MODEL` and fails fast as
  config/exit 3 without it); a **comma list** (`--system1-backend
ollama,openai`, or the same via `$SYSTEM1_BACKEND`) resolves to `backends` —
  the tiered chain below — with invalid selectors failing as usage/exit 2, and
  in a list `--system1-model` naming the `openai` element while the `ollama`
  element keeps its local default. Pass `backend` to inject one (or a test
  double), or `backends: [...]` to compose a tiered one
  (`TieredSystemOneBackend`): ordered
  by `tier` (local first), failover **on errors only** (low confidence declines
  in the advisor instead), one shared `timeoutMs` budget split across tiers so
  failover can never double latency, and **one fallback per decision call** (at
  most two backends — construction throws on more). `onFallback` reports a
  tier that failed and was retried; `onError` still means every tier failed.
  `lastDecisionSummary()` (REPL `/decision`) attributes the tier that answered,
  e.g. `backend openai:… (fell back from ollama:…)`. Every backend call is
  reported (`SystemOneAdvisor`'s `onCall`) and accumulated as `decisions=…
decision_tokens=… decision_ms=…` in the run summary, and `/decision` carries
  the same running total: a decision is the run's **own** model call made
  outside the tool loop, so no tool telemetry ever sees it (#73's twin — the
  planning pass is the other one). The opt-in live check is
  `pnpm test:system1` (`SYSTEM1_LIVE=1`, skipped when the backend is absent).
- `seedToolAnnotations(specs, { defaultRisk })` — seed static risk from standard
  MCP tool annotations (falling back to a local `defaultRisk` for servers that
  ship none) so the gate can prompt before learning. Server `initialize`
  instructions are read via `StdioToolset.instructions()` and surfaced to the
  model as clearly-labelled untrusted data.
- `applyServerMetadata(doc, {server})` / `serverPolicySummary()` — read and apply
  the server's `dev.adaptivemcp/tools-metadata` policy as a floor.
- `setRequestApproval(fn)` / `approvalReason(tool)` — human-in-the-loop approvals.
  **With no approver set, a `require_confirmation` tool is denied** (fail closed);
  auto-approval is an explicit opt-in (the CLI's `--yes`). A permissive default
  here once ran exactly the tools a policy had flagged for a human.
- `pauseOnApproval` option, plus `pendingSuspensions()`, `resumeSuspension(id, {
approve })`, `saveResumeState(messages)` and `resumeMessages(suspension)` —
  pause/resume. A paused call returns `executed: false` (blocked, not failed) and
  records **no** tool failure; the resume grant covers one call, and answering a
  suspension is idempotent.
- `queueMessage(text)` / `drainQueuedMessages()` — the message queue `review()`
  drains one step at a time. Delegation uses it so a background child reports its
  result without the parent polling.
- `store` option — build a runtime over an existing store instead of opening one.
  A delegated child uses it to share the parent's memory (same learned state and
  graph, different session); such a runtime does **not** close a store it was
  handed (`AdaptiveRuntime.close()` closes it unconditionally, so ownership is
  tracked here — see adaptivemcp/adaptive-mcp#51).
- `learnedContext()` / `costSummary()` / `graphView()` — feedback for the REPL.
- `decodingReport()` — per-group applied-decoding telemetry (`DecodingAnalyzer`).
- `metricDriftReport()` — recent-vs-lifetime drift per tool (`computeMetricDrift`).
- `learnedProcedure()` — a repeated tool sequence for this workflow (planning).
- `graphSignals()` / `review()` — graph-aware guardrails injected per step.
- `onExecuted` option — report observations to governing servers.
- `middleware` option — host middleware: output compression (headroom), and the
  opt-in `jobPollingMiddleware` (`--await-jobs`) that awaits a long-running
  tool's job handle via the server's `get_job_status`.

## Golden rules

1. **All tool execution goes through `AgentRuntime.execute`.** Never call a
   `Toolset` directly from the loop or CLI (that bypasses the gate, middleware,
   graph tracking, and telemetry).
2. **The model/seam stays provider-agnostic.** Adding a provider means adding a
   `ChatModel`; do not leak AI SDK types past `src/provider/ai-sdk.ts`.
3. **Keep the agent's own LLM calls owned by the agent.** This is what lets
   routing/decoding recommendations actually apply; never delegate the loop to a
   provider-hosted agent runner.
4. **Offline by default in tests.** Tests use `ScriptedModel` + `InMemoryToolset`;
   never require network or API keys.
5. **Local by default at runtime.** stdio is the default transport and spawns a local
   child. HTTP is client-side only (`HttpToolset`, a `--server` JSON object with a
   `url`), never a listener; if this repo ever serves MCP, bind `127.0.0.1` and require
   auth.

## Conventions

- ESM, `"type": "module"`, `.js` extensions in relative imports, TypeScript strict
  (`noUnusedLocals`/`noUnusedParameters`/`noUncheckedIndexedAccess`).
- Avoid `any`; prefer `unknown` and narrow. ESLint flat config, Prettier (same
  rules as `adaptive-mcp`: double quotes, 100 cols, trailing commas).
- **pnpm 11 gotcha:** `pnpm.overrides` / `pnpm.onlyBuiltDependencies` in
  `package.json` are ignored. Settings live in `pnpm-workspace.yaml`
  (`allowBuilds`, `overrides`).

## Current limitations / next

- Interactive streaming REPL (`src/repl.ts`) + one-shot CLI, both streaming. A
  full-screen TUI is deferred (`priority:low`; see `docs/architecture.md`
  "Full-screen TUI: deferred").
- Decoding and model routing are applied per step (`decodingProvider`,
  `modelProvider`); model selection needs enough per-tool signal
  (`--router-min-invocations`, default 10).
- A step's tool calls share one `agent_turn_<n>` execution-graph root
  (`AgentRuntime.runTurn`); deeper per-turn action nesting is future work.
- See `README.md` and `docs/architecture.md` for the full picture and roadmap.
- `docs/sdk-tiers.md` grades this host against the
  [MCP SDK tiering requirements](https://modelcontextprotocol.io/community/sdk-tiers) —
  we are not an SDK, so no tier is claimed. `P0`–`P3` labels exist and the client
  conformance job runs (advisory), so the remaining gaps stated there are `SECURITY.md`
  and a roadmap document.
- `docs/archetypes/` catalogues the components behind the five agent archetypes
  (tool, skills, sequential, human-in-the-loop, orchestrator) and where this host
  stands against them — the reference for prioritising new capability. Its gap
  backlog is the `Agent archetypes` milestone.
