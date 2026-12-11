import { readFileSync } from "node:fs";
import type { ModelOption } from "@adaptivemcp/routing";
import { LOCAL_PROVIDER_DEFAULTS } from "../config.js";
import type { ChatModel } from "../types.js";
import { createChatModel, apiKeyCount, isAvailable } from "./factory.js";
import type { ModelCatalogFile, ModelIntegration } from "./types.js";

export type { ModelCatalogFile, ModelIntegration, ModelProviderKind } from "./types.js";

/**
 * Built-in integrations. Only the ones whose key is present (or that need none)
 * survive into a `ModelCatalog`, so a default install with just the local
 * `llama-server` yields one usable model and no failing entries. Every field is
 * overridable from a catalog file (`--models` / `$AGENT_MODELS`).
 */
export function builtinIntegrations(env: NodeJS.ProcessEnv = process.env): ModelIntegration[] {
  return [
    {
      id: "local",
      label: "Local llama.cpp",
      provider: "openai-compatible",
      baseURL: env.AI_BASE_URL ?? LOCAL_PROVIDER_DEFAULTS.baseURL,
      model: env.AI_MODEL ?? LOCAL_PROVIDER_DEFAULTS.model,
      apiKeyEnv: ["AI_API_KEY", LOCAL_PROVIDER_DEFAULTS.apiKeyEnv],
      costWeight: 1,
      latencyWeight: 1,
      pricing: { inputPerMTok: 0, outputPerMTok: 0 },
      default: true,
    },
    {
      id: "openai",
      label: "OpenAI (compatible)",
      provider: "openai-compatible",
      baseURL: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
      model: env.OPENAI_MODEL ?? "gpt-4o-mini",
      apiKeyEnv: "OPENAI_API_KEY",
      costWeight: 4,
      latencyWeight: 0.6,
      pricing: { inputPerMTok: 0.15, outputPerMTok: 0.6 },
    },
    {
      id: "anthropic",
      label: "Anthropic Claude",
      provider: "anthropic",
      model: env.ANTHROPIC_MODEL ?? "claude-3-5-haiku-latest",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      costWeight: 4,
      latencyWeight: 0.7,
      pricing: { inputPerMTok: 0.8, outputPerMTok: 4 },
    },
    {
      id: "google",
      label: "Google Gemini",
      provider: "google",
      model: env.GOOGLE_MODEL ?? "gemini-2.5-flash",
      apiKeyEnv: "GOOGLE_GENERATIVE_AI_API_KEY",
      costWeight: 3,
      latencyWeight: 0.8,
      pricing: { inputPerMTok: 0.1, outputPerMTok: 0.4 },
    },
  ];
}

/**
 * The agent's list of model integrations. Holds only *available* models (keys
 * present or none required), lazily builds a `ChatModel` per id, and exposes the
 * `ModelOption[]` Adaptive MCP's `Router` selects between.
 */
export class ModelCatalog {
  private readonly integrations: ModelIntegration[];
  private readonly cache = new Map<string, ChatModel>();
  private readonly env: NodeJS.ProcessEnv;
  readonly defaultId: string;

  constructor(
    integrations: ModelIntegration[],
    env: NodeJS.ProcessEnv = process.env,
    defaultId?: string,
  ) {
    this.env = env;
    this.integrations = integrations.filter((integration) => isAvailable(integration, env));
    if (this.integrations.length === 0) {
      throw new Error(
        "model catalog has no available models: set an API key (OPENAI_API_KEY, ANTHROPIC_API_KEY, " +
          "GOOGLE_GENERATIVE_AI_API_KEY) or LLAMA_API_KEY for the local server",
      );
    }
    const flagged = this.integrations.find((integration) => integration.default)?.id;
    this.defaultId = defaultId ?? flagged ?? this.integrations[0]!.id;
    if (!this.has(this.defaultId)) {
      throw new Error(`model catalog default "${this.defaultId}" is not an available model`);
    }
  }

  list(): ModelIntegration[] {
    return [...this.integrations];
  }

  has(id: string): boolean {
    return this.integrations.some((integration) => integration.id === id);
  }

  /** The `ChatModel` for an id (built once), or `undefined` if unknown/absent. */
  get(id: string): ChatModel | undefined {
    if (!this.has(id)) return undefined;
    let model = this.cache.get(id);
    if (!model) {
      const integration = this.integrations.find((candidate) => candidate.id === id)!;
      model = createChatModel(integration, this.env);
      this.cache.set(id, model);
    }
    return model;
  }

  defaultModel(): ChatModel {
    return this.get(this.defaultId)!;
  }

  /** Candidate models for `Router`, in catalog order. */
  routingOptions(): ModelOption[] {
    return this.integrations.map((integration) => ({
      id: integration.id,
      costWeight: integration.costWeight ?? 1,
      latencyWeight: integration.latencyWeight ?? 1,
    }));
  }

  /** Human-readable list for the REPL's `/models` command. */
  describe(): string {
    return this.integrations
      .map((integration) => {
        const marker = integration.id === this.defaultId ? " (default)" : "";
        const label = integration.label ? ` ${integration.label}` : "";
        const keys = apiKeyCount(integration, this.env);
        const pool = keys > 1 ? ` (${keys} keys pooled)` : "";
        return `  ${integration.id}${marker} — ${integration.provider}/${integration.model}${label}${pool}`;
      })
      .join("\n");
  }
}

/**
 * Load the catalog: built-in integrations, plus any discovered integrations
 * (e.g. Ollama models), merged with an optional catalog file (`--models <path>`
 * or `$AGENT_MODELS`). File entries with a known `id` override the matching
 * built-in field-by-field; new ids are appended last.
 */
/** The message half of a caught error, so the sentence never reads "Error: …". */
function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read and shape-check a catalog file before it is merged.
 *
 * `JSON.parse(readFileSync(...))` used to reach the user as-is: a missing file printed
 * `error: ENOENT: no such file or directory, open 'nope'`, and invalid JSON printed V8's
 * `SyntaxError` text. Neither names the flag that caused it or what the file should be, which
 * is the same reason the agent config loader wraps its own read. The shape check stops at what
 * would otherwise become a `TypeError` deeper in (`"models": "x"` is not iterable; an entry
 * without an `id` cannot be merged or overridden).
 */
function readCatalogFile(file: string): ModelCatalogFile {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`could not read the model catalog "${file}": ${reason(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`the model catalog "${file}" is not valid JSON: ${reason(error)}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`the model catalog "${file}" must be a JSON object with a "models" array`);
  }
  const document = parsed as ModelCatalogFile;
  if (document.models !== undefined && !Array.isArray(document.models)) {
    throw new Error(`the model catalog "${file}" must have a "models" array`);
  }
  for (const [index, entry] of (document.models ?? []).entries()) {
    if (typeof entry !== "object" || entry === null || typeof entry.id !== "string" || !entry.id) {
      throw new Error(`the model catalog "${file}": entry ${index} needs a non-empty string "id"`);
    }
  }
  return document;
}

export function loadCatalog(
  options: { file?: string; env?: NodeJS.ProcessEnv; discovered?: ModelIntegration[] } = {},
): ModelCatalog {
  const env = options.env ?? process.env;
  const integrations = builtinIntegrations(env);
  for (const discovered of options.discovered ?? []) {
    if (!integrations.some((integration) => integration.id === discovered.id)) {
      integrations.push(discovered);
    }
  }
  const file = options.file ?? env.AGENT_MODELS;
  let defaultId: string | undefined;

  if (file) {
    const parsed = readCatalogFile(file);
    for (const entry of parsed.models ?? []) {
      const index = integrations.findIndex((integration) => integration.id === entry.id);
      if (index >= 0) integrations[index] = { ...integrations[index], ...entry };
      else integrations.push(entry);
    }
    defaultId = parsed.default;
  }

  return new ModelCatalog(integrations, env, defaultId);
}
