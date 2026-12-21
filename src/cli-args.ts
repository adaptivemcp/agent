/**
 * CLI argument parsing and resolution — pure and side-effect-free so it can be
 * unit-tested offline (`src/cli-args.test.ts`). `src/cli.ts` owns process/IO: it
 * imports these, wires them into the runtime, and is exercised via the CLI.
 *
 * Keeping the parser out of `cli.ts` also matters because that entry point runs
 * `main()` at import time, which makes it un-importable from a test.
 */
import {
  OpenAiSystemOneBackend,
  localSystemOneBackend,
  type DecisionBackend,
} from "./decision/systemone.js";
import { ORCHESTRATION_MODES, isOrchestrationMode, type OrchestrationMode } from "./modes.js";
import type { ContextKind } from "./context.js";

/** A System One decision tier selectable via `--system1-backend`. */
export type System1Tier = "ollama" | "openai";

/**
 * Thrown when a tier selector (`--system1-backend`/`$SYSTEM1_BACKEND`) is
 * malformed: an unknown tier, a duplicate, or more than two tiers (the
 * structural one-fallback cap). `cli.ts` maps it to `ExitCode.Usage`.
 */
export class System1TierError extends Error {}

export interface CliArgs {
  prompt?: string;
  /** Catalog id to pin (disables adaptive model selection). */
  model?: string;
  /** Catalog file for extra/overridden integrations. */
  models?: string;
  /** Disable Ollama /api/tags auto-discovery. */
  noOllama: boolean;
  /** Enable the System One fast decision layer. */
  system1: boolean;
  /** System One model id (default: $SYSTEM1_MODEL, else tev1:0.8b). */
  system1Model?: string;
  /** System One decision backend tier(s): one tier, or a comma list for failover (default: ollama). */
  system1Backend?: System1Tier | System1Tier[];
  baseUrl?: string;
  apiKey?: string;
  servers: string[];
  /**
   * Skill directories to load (repeatable). Each holds `<name>/SKILL.md`; the
   * prompt carries the names and descriptions, and the body is read on demand.
   * `./skills` is added automatically when it exists.
   */
  skills: string[];
  /**
   * Skill directories whose skills are untrusted: not listed in the prompt and
   * not readable until vouched for by name or by a scan verdict.
   */
  skillsUntrusted: string[];
  /** Skill names to vouch for (records their hash in the trust file), then exit. */
  skillsTrust: string[];
  /**
   * Tool-name patterns (glob: `*`, `?`) whose tools are deferred: kept out of the model's cached
   * tool list until the model loads them with the built-in `tool_search` tool (`defer_loading`).
   * Empty means every tool is eagerly loaded, as before.
   */
  deferTools: string[];
  /** Print the discovered skills with their trust status, then exit. */
  skillsList: boolean;
  /** Local fallback risk for tools whose server ships no MCP annotations. */
  defaultRisk: "low" | "medium" | "high" | "none";
  /**
   * How to answer a server's elicitation request: apply the schema's defaults, decline, or
   * (unset) do not advertise the capability at all.
   */
  elicitation?: "defaults" | "decline" | "prompt";
  /** Poll long-running tool jobs (payloads carrying a job handle) to completion. */
  awaitJobs: boolean;
  db?: string;
  yaml?: string;
  maxSteps?: number;
  routerMinInvocations?: number;
  session?: string;
  history?: string;
  workflow?: string;
  compress: boolean;
  report: boolean;
  serverPolicy: boolean;
  listTools: boolean;
  /** Print the context catalog (what could be loaded, and what already is) and exit. */
  listContext: boolean;
  /** Estimated-token cap for the whole assembled prompt (unset = unbounded). */
  contextBudget?: number;
  /** Per-kind estimated-token caps, e.g. `{ skills: 200 }`. */
  contextBudgetPerKind: Partial<Record<ContextKind, number>>;
  interactive: boolean;
  noStream: boolean;
  autoApprove: boolean;
  context: boolean;
  verbose: boolean;
  help: boolean;
  /** Print the version and exit. */
  version: boolean;
  /** Config file (YAML or JSON) for repeatable runs; flags override it. */
  config?: string;
  /**
   * Expose delegation: a `task` tool that runs a sub-agent in its own session and
   * returns only its result. Off by default — it multiplies model work.
   */
  task: boolean;
  /**
   * Expose the shared task list: `tasks_*` tools that persist intended work, its
   * order and its outcome. Off by default; the list lives in the run's store, so
   * `--db` is what makes it outlive the run.
   */
  tasks: boolean;
  /**
   * Name the coordination pattern instead of leaving it to the model:
   * `coordinate` (delegate, then synthesise), `route` (one specialist answers),
   * `broadcast` (the same request to every member), or `tasks` (plan in the
   * shared list and finish it). A mode implies the tools it needs.
   */
  mode?: OrchestrationMode;
  /**
   * Re-plan before the first step and every N steps after it, from the recorded
   * state (`src/steps.ts`). Off unless set: a run that was not asked to plan does
   * not pay for one.
   */
  planInterval?: number;
  /**
   * Pause instead of denying when a tool needs confirmation in a non-interactive
   * run, so a human can answer it later (`--resume`). Needs `--db`; exits `5`.
   */
  pause: boolean;
  /** Continue a paused run: the id to answer (from `--suspensions`). */
  resume?: string;
  /** With `--resume`, refuse the paused call instead of approving it. */
  deny: boolean;
  /** List this session's paused runs and exit. */
  suspensions: boolean;
}

/**
 * Parse a tier selector: a single tier (`ollama`), or a comma list
 * (`ollama,openai`) that selects a failover chain. Whitespace around each
 * element is trimmed (an empty element is invalid, not skipped).
 *
 * @throws System1TierError when an element is not a known tier, the list
 * exceeds two tiers (the structural one-fallback cap of
 * `TieredSystemOneBackend`), or a tier repeats.
 */
export function parseTierList(raw: string, source: string): System1Tier[] {
  const tiers = raw.split(",").map((tier) => tier.trim());
  for (const tier of tiers) {
    if (tier !== "ollama" && tier !== "openai") {
      throw new System1TierError(`${source} expects ollama|openai, got "${raw}"`);
    }
  }
  if (tiers.length > 2) {
    throw new System1TierError(
      `${source} allows at most two tiers (one fallback per decision call), got ${tiers.length} in "${raw}"`,
    );
  }
  if (new Set(tiers).size !== tiers.length) {
    throw new System1TierError(`${source} lists a duplicate tier: "${raw}"`);
  }
  return tiers as System1Tier[];
}

const DEFAULT_ARGS: CliArgs = {
  servers: [],
  skills: [],
  skillsUntrusted: [],
  skillsTrust: [],
  deferTools: [],
  skillsList: false,
  listTools: false,
  listContext: false,
  contextBudgetPerKind: {},
  interactive: false,
  defaultRisk: "medium",
  awaitJobs: false,
  noStream: false,
  autoApprove: false,
  context: true,
  compress: false,
  report: false,
  serverPolicy: true,
  noOllama: false,
  system1: false,
  verbose: false,
  help: false,
  version: false,
  task: false,
  tasks: false,
  pause: false,
  deny: false,
  suspensions: false,
};

/**
 * Parse argv into only the options actually present, without applying the
 * defaults, so a config file can be merged underneath the flags (flags win).
 */
/**
 * A whole count from a flag or a config file, with a documented floor.
 *
 * `--router-min-invocations abc` used to become `NaN`, and the router's guard is
 * `if (record.stats.invocations < this.minInvocations) return;` — with `NaN` that comparison is
 * false, so the guard never fired and adaptive routing engaged with no evidence at all.
 * A negative threshold did the same; a fractional one is not a count.
 */
export function wholeCount(label: string, value: unknown, minimum: number): number {
  const text = typeof value === "string" ? value.trim() : "";
  const parsed = typeof value === "string" ? (text === "" ? Number.NaN : Number(text)) : value;
  if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < minimum) {
    throw new Error(
      `${label} expects a whole number >= ${minimum}, got "${value === undefined ? "" : String(value)}"`,
    );
  }
  return parsed;
}

/**
 * A step budget: a whole number of at least one.
 *
 * Zero is the reason this exists. `for (step = 0; step < maxSteps; step++)` with `0` (or a
 * negative, or `NaN` from `--max-steps abc`) runs no model call at all and returns an empty
 * answer — a run that looks like it worked and did nothing. The flag and the config file both
 * go through this, so the two cannot disagree about what a step budget is.
 */
export function stepBudget(label: string, value: unknown): number {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `${label} expects a positive whole number of steps, got "${value === undefined ? "" : String(value)}"`,
    );
  }
  return parsed;
}

/** A token budget from a flag: a positive whole number, or a usage error. */
function budgetTokens(flag: string, value: string | undefined): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} expects a positive whole number of tokens, got "${value ?? ""}"`);
  }
  return parsed;
}

export function parseFlags(argv: string[]): Partial<CliArgs> {
  const args: Partial<CliArgs> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`missing value for ${flag}`);
      i += 1;
      return value;
    };
    switch (flag) {
      case "--prompt":
        args.prompt = next();
        break;
      case "--model":
        args.model = next();
        break;
      case "--models":
        args.models = next();
        break;
      case "--config":
      case "-c":
        args.config = next();
        break;
      case "--no-ollama":
        args.noOllama = true;
        break;
      case "--await-jobs":
        args.awaitJobs = true;
        break;
      case "--system1":
        args.system1 = true;
        break;
      case "--system1-model":
        args.system1Model = next();
        break;
      case "--system1-backend": {
        const tiers = parseTierList(next(), "--system1-backend");
        // Single value stays a string (#21 contract); a comma list becomes an array.
        args.system1Backend = tiers.length === 1 ? tiers[0]! : tiers;
        break;
      }
      case "--base-url":
        args.baseUrl = next();
        break;
      case "--api-key":
        args.apiKey = next();
        break;
      case "--server":
        (args.servers ??= []).push(next());
        break;
      case "--skills":
        (args.skills ??= []).push(next());
        break;
      case "--skills-untrusted":
        (args.skillsUntrusted ??= []).push(next());
        break;
      case "--skills-trust":
        (args.skillsTrust ??= []).push(next());
        break;
      case "--defer-tools":
        (args.deferTools ??= []).push(next());
        break;
      case "--skills-list":
        args.skillsList = true;
        break;
      case "--default-risk": {
        const value = next();
        if (value !== "low" && value !== "medium" && value !== "high" && value !== "none") {
          throw new Error(`--default-risk expects low|medium|high|none, got "${value}"`);
        }
        args.defaultRisk = value;
        break;
      }
      case "--elicitation": {
        const value = next();
        if (value !== "defaults" && value !== "decline" && value !== "prompt") {
          throw new Error(`--elicitation expects defaults|decline|prompt, got "${value}"`);
        }
        args.elicitation = value;
        break;
      }
      case "--db":
        args.db = next();
        break;
      case "--yaml":
        args.yaml = next();
        break;
      case "--max-steps":
        args.maxSteps = stepBudget("--max-steps", next());
        break;
      case "--router-min-invocations":
        args.routerMinInvocations = wholeCount("--router-min-invocations", next(), 0);
        break;
      case "--session":
        args.session = next();
        break;
      case "--history":
        args.history = next();
        break;
      case "--workflow":
        args.workflow = next();
        break;
      case "--compress":
        args.compress = true;
        break;
      case "--report":
        args.report = true;
        break;
      case "--no-server-policy":
        args.serverPolicy = false;
        break;
      case "--list-tools":
        args.listTools = true;
        break;
      case "--list-context":
        args.listContext = true;
        break;
      case "--context-budget":
        args.contextBudget = budgetTokens("--context-budget", next());
        break;
      case "--context-budget-skills":
      case "--context-budget-tasks":
      case "--context-budget-resources": {
        const kind = flag.slice("--context-budget-".length);
        (args.contextBudgetPerKind ??= {})[kind as ContextKind] = budgetTokens(flag, next());
        break;
      }
      case "--interactive":
      case "-i":
        args.interactive = true;
        break;
      case "--no-stream":
        args.noStream = true;
        break;
      case "--yes":
      case "-y":
        args.autoApprove = true;
        break;
      case "--no-context":
        args.context = false;
        break;
      case "--verbose":
      case "-v":
        args.verbose = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--version":
      case "-V":
        args.version = true;
        break;
      case "--task":
        args.task = true;
        break;
      case "--tasks":
        args.tasks = true;
        break;
      case "--mode": {
        const value = next();
        if (!isOrchestrationMode(value)) {
          throw new Error(`--mode expects ${ORCHESTRATION_MODES.join("|")}, got "${value}"`);
        }
        args.mode = value;
        break;
      }
      case "--plan-interval": {
        const raw = next();
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1) {
          throw new Error(`--plan-interval expects a whole number of steps >= 1, got "${raw}"`);
        }
        args.planInterval = value;
        break;
      }
      case "--pause":
        args.pause = true;
        break;
      case "--resume":
        args.resume = next();
        break;
      case "--deny":
        args.deny = true;
        break;
      case "--suspensions":
        args.suspensions = true;
        break;
      default:
        // A bare word is the positional prompt shorthand; anything else that
        // looks like an option is a typo — fail loudly rather than silently
        // ignoring it (a dropped `--prompt` used to start the REPL instead).
        if (flag === undefined) break;
        if (flag.startsWith("-")) throw new Error(`unknown option "${flag}"`);
        if (args.prompt === undefined) args.prompt = flag;
        break;
    }
  }
  return args;
}

/**
 * Merge the configuration layers: built-in defaults, then a config file, then
 * the flags (flags win). Pure, so the caller loads the config file itself.
 */
export function resolveArgs(flags: Partial<CliArgs>, config: Partial<CliArgs> = {}): CliArgs {
  return { ...DEFAULT_ARGS, ...config, ...flags };
}

/** Parse argv and apply the defaults (the historical, config-free API). */
export function parseArgs(argv: string[]): CliArgs {
  return resolveArgs(parseFlags(argv));
}

/**
 * Normalize the tier selector into a validated tier list.
 *
 * Precedence: `--system1-backend` > `$SYSTEM1_BACKEND` > `ollama`. The env
 * value is validated eagerly (even when the flag wins) — a garbage
 * `$SYSTEM1_BACKEND` is a config bug worth surfacing either way, matching the
 * single-tier semantics of #21.
 */
function normalizeSystem1Tiers(
  args: Pick<CliArgs, "system1Backend">,
  env: NodeJS.ProcessEnv,
): System1Tier[] {
  const envValue = env.SYSTEM1_BACKEND || undefined;
  const envTiers = envValue !== undefined ? parseTierList(envValue, "$SYSTEM1_BACKEND") : undefined;
  const flag = args.system1Backend;
  if (flag !== undefined) {
    // Re-validate through the same parser so programmatic callers (including
    // an empty array) fail fast with the same messages as parsed input.
    return parseTierList(Array.isArray(flag) ? flag.join(",") : flag, "--system1-backend");
  }
  return envTiers ?? ["ollama"];
}

/** The `openai` element: model from `--system1-model` else `$SYSTEM1_MODEL`, no guessed default. */
function openAiBackendFor(
  args: Pick<CliArgs, "system1Model">,
  env: NodeJS.ProcessEnv,
  fetchImpl?: typeof fetch,
): OpenAiSystemOneBackend {
  const model = args.system1Model || env.SYSTEM1_MODEL || undefined;
  if (model === undefined) {
    throw new Error(
      "--system1-backend openai needs a decision model: pass --system1-model <id> or set $SYSTEM1_MODEL",
    );
  }
  return new OpenAiSystemOneBackend({ model, env, fetchImpl });
}

/**
 * The selection `AgentRuntime.systemOneProvider` consumes: either one
 * `backend` (a single tier — `undefined` defers to the provider's local Ollama
 * default) or `backends` (a two-tier failover chain from a comma list).
 */
export interface System1Selection {
  backend?: DecisionBackend;
  backends?: DecisionBackend[];
}

/**
 * Resolve the System One selection for `--system1-backend` / `$SYSTEM1_BACKEND`.
 *
 * Selection precedence: `--system1-backend` > `$SYSTEM1_BACKEND` > `ollama`;
 * either source may be a single tier or a comma list (`ollama,openai`) that
 * maps to `systemOneProvider({ backends })` — a `TieredSystemOneBackend` with
 * **one fallback per decision call** (the cap `parseTierList` enforces by
 * rejecting more than two tiers).
 *
 * Model semantics:
 * - Single tier: unchanged from #19/#21 — `ollama` defers to the provider's
 *   local default (`--system1-model`/`$SYSTEM1_MODEL`/`tev1:0.8b`); `openai`
 *   requires `--system1-model` or `$SYSTEM1_MODEL` (fail-fast, exit 3).
 * - In a tier list the `ollama` element keeps its local default chain
 *   (`$SYSTEM1_MODEL` else `tev1:0.8b`) — the flag is not applied to it,
 *   because one flag cannot name two models and the remote element has no
 *   usable default; so `--system1-backend ollama,openai --system1-model
 *   gpt-4o-mini` runs the local default locally and `gpt-4o-mini` remotely.
 *
 * @throws {System1TierError} on an invalid/duplicate/oversized tier selector
 * (callers map it to `ExitCode.Usage`).
 * @throws Error when the `openai` element has no configured model (callers map
 * it to `ExitCode.Config`).
 * @param fetchImpl Injectable fetch, for tests (both elements' wire shapes can
 * then be asserted offline).
 */
export function resolveSystem1(
  args: Pick<CliArgs, "system1Backend" | "system1Model">,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): System1Selection {
  const tiers = normalizeSystem1Tiers(args, env);
  if (tiers.length === 1) {
    const tier = tiers[0]!;
    return { backend: tier === "ollama" ? undefined : openAiBackendFor(args, env, fetchImpl) };
  }
  return {
    backends: tiers.map((tier) =>
      tier === "ollama"
        ? localSystemOneBackend({ env, fetchImpl })
        : openAiBackendFor(args, env, fetchImpl),
    ),
  };
}

/**
 * Single-tier selection kept from #21: `undefined` = the provider's local
 * Ollama default, an instance = the `openai` tier. Prefer {@link resolveSystem1},
 * which also handles tier lists.
 *
 * Selection precedence, connection defaults, and the missing-model fail-fast
 * are delegated there (single-tier behavior is unchanged).
 *
 * @throws {System1TierError} when the configuration resolves a tier list.
 * @param fetchImpl Injectable fetch, for tests (the remote tier's wire shape
 * can then be asserted offline).
 */
export function system1BackendFor(
  args: Pick<CliArgs, "system1Backend" | "system1Model">,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): DecisionBackend | undefined {
  const tiers = normalizeSystem1Tiers(args, env);
  if (tiers.length !== 1) {
    throw new System1TierError(
      `system1BackendFor() resolves a single tier; use resolveSystem1() for "${tiers.join(",")}"`,
    );
  }
  const tier = tiers[0]!;
  return tier === "ollama" ? undefined : openAiBackendFor(args, env, fetchImpl);
}

export const HELP_TEXT = `adaptivemcp-agent

Usage:
  adaptivemcp-agent [--prompt "..."] [--server "name=command args"] [options]

  With no --prompt, starts an interactive REPL (streaming, multi-turn).
  Adaptive MCP picks the model per tool from the model catalog unless --model
  pins one.

Options:
  --server <name=command args>  MCP server over stdio (repeatable)
                                (default: the sibling adaptive-mcp example server)
  --skills <dir>                Skills directory: <name>/SKILL.md per skill (repeatable).
                                ./skills and $XDG_CONFIG_HOME/agent/skills are searched
                                too, a project skill winning over a user one. Only names
                                and descriptions enter the prompt; bodies load on demand
  --skills-untrusted <dir>      Treat the skills under <dir> as untrusted: not listed in
                                the prompt and not readable, until vouched for (repeatable)
  --skills-trust <name>         Vouch for a skill by recording its content hash in
                                $XDG_CONFIG_HOME/agent/skills.trust.json, then exit
  --skills-list                 Print the discovered skills, their level, hash and trust
                                status, then exit (needs no MCP server)
  --defer-tools <pattern>       Defer tools whose names match (glob: * and ?; repeatable). A
                                deferred tool stays out of the model's tool list until the model
                                loads it with the built-in tool_search tool, so the cached prefix
                                is not rebuilt as tools load; an unset pattern loads every tool
  --prompt <text>               One-shot prompt instead of the interactive REPL
  -i, --interactive             Force the interactive REPL
  --model <id>                  Pin one catalog model (disables adaptive selection)
  --models <file>               Catalog file of model integrations (JSON)
  -c, --config <file>           Config file (YAML or JSON); flags override it
  --no-ollama                   Don't auto-discover models from a local Ollama
  --system1                     Enable the System One fast decision layer (Ollama or OpenAI)
  --system1-model <id>          System One model (default: $SYSTEM1_MODEL, tev1:0.8b)
  --system1-backend <tier>      Decision tier(s): ollama|openai; a comma list (ollama,openai)
                                enables failover with one fallback per decision call
                                (default: $SYSTEM1_BACKEND, ollama)
  --elicitation <mode>          Answer server elicitation requests: defaults (apply the
                                schema's declared defaults), decline, or prompt (ask in the
                                terminal); unset means the capability is not advertised
  --default-risk <level>        Risk for tools whose server sends no MCP annotations
                                (low|medium|high|none; default medium)
  --await-jobs                  Poll long-running tool jobs (job handles) to completion
  --task                        Expose delegation: a "task" tool that runs a sub-agent in
                                its own session and returns only its result
  --tasks                       Keep a shared task list (tasks_* tools) in the run's store;
                                add --db to keep it across runs
  --mode <name>                 Name the coordination pattern (implies the tools it
                                needs): coordinate|route|broadcast|tasks
  --plan-interval <n>           Plan before the first step, and re-plan every n
                                steps, from the recorded state; off unless set
  --base-url <url>              Override the local integration's base URL
  --api-key <key>               Override the local integration's API key
  --no-stream                   Disable token streaming
  -y, --yes                     Auto-approve require_confirmation tools (no prompt)
  --pause                       In a non-interactive run, pause (don't deny) a tool
                                that needs confirmation; resume it later (needs --db)
  --resume <id>                 Continue a paused run, approving the call it stopped on
  --deny                        With --resume, refuse that call instead of approving it
  --suspensions                 List this session's paused runs and exit (needs --db)
  --no-context                  Don't inject learned tool context into the prompt
  -v, --verbose                 Show decoding, graph, and view after a one-shot run
  --db <path>                   SQLite store path (default: in-memory)
  --yaml <path>                 Write the derived tools-metadata view here
  --max-steps <n>               Max agent steps per turn (default: 8, minimum 1)
  --router-min-invocations <n>  Invocations before the router trusts stats (default: 10)
  --session <id>                Stable session id (accumulate graph/stats across runs)
  --history <file>              Persist/restore the conversation (JSON)
  --workflow <id>               Workflow id for cross-session graph/pattern learning
  --compress                    Compress large tool output via the headroom MCP server
  --report                      Report observations to servers exposing report_observation
  --no-server-policy            Don't read/apply the server's tools-metadata policy
  --list-tools                  List discovered tools and exit
  --list-context                List context items (loaded and discoverable) and exit
  --context-budget <tokens>     Cap the estimated size of the assembled prompt
  --context-budget-skills <tokens>  Cap one section kind (also -tasks, -resources)
  -h, --help                    Show this help
  -V, --version                 Print the version and exit
`;

export function printHelp(): void {
  console.log(HELP_TEXT);
}
