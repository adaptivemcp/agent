/**
 * Deferred tool loading (`defer_loading: true`).
 *
 * A tool with `deferLoading` is left out of the model request's tool list — the cached prefix —
 * until the model discovers it with the built-in `tool_search` tool. The search result carries the
 * matched definitions inline in the conversation, and the matched tools are appended to the tool
 * list from the next step on, so a step that discovers nothing sends the identical prefix and
 * reuses its cache.
 *
 * This is the harness-side half of the pattern Anthropic's tool search (`defer_loading` on tool
 * definitions) and OpenAI's tool search describe. It works through ordinary function calling, so
 * it also covers OpenAI-compatible local servers that have no hosted tool search of their own.
 */
import type { ChatMessage, ToolExecutionResult, ToolSpec } from "../types.js";

/** The built-in tool name the model calls to discover deferred tools. */
export const TOOL_SEARCH_TOOL = "tool_search";

/** Matches the five-tool cap the AI SDK's own tool search applies. */
const MAX_MATCHES = 5;

/** The built-in search tool, offered only when at least one requested tool is deferred. */
export function toolSearchSpec(): ToolSpec {
  return {
    name: TOOL_SEARCH_TOOL,
    description:
      "Search for tools by keywords in their names and descriptions. Returns up to five matching " +
      "tools with their argument schemas; matched tools become callable on the next step. Call " +
      "this before using a tool that is not in your tool list.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          description: "Keywords describing what you need to do.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  };
}

/** Lower-case word tokens, splitting camelCase the way the AI SDK's tool search does. */
function tokenize(text: string): string[] {
  return (
    text
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/** The deferred specs of a requested tool list. */
export function deferredTools(tools: readonly ToolSpec[]): ToolSpec[] {
  return tools.filter((spec) => spec.deferLoading === true);
}

/** Names of deferred tools in a list, for transcript-based resume. */
export function deferredNames(tools: readonly ToolSpec[]): Set<string> {
  return new Set(deferredTools(tools).map((spec) => spec.name));
}

export interface ToolView {
  /** Tools the model sees on this step, in order: eager, `tool_search`, then discovered. */
  visible: ToolSpec[];
  /** The deferred tools a search may return (empty when deferral is not in effect). */
  searchable: ToolSpec[];
}

/**
 * What the model sees for a step.
 *
 * Deferred tools are hidden until discovered. The built-in search tool sits right after the eager
 * tools and discovered tools are appended after it in discovery order, so the prefix never moves
 * — only grows at the end — and an unchanged step sends the same list.
 *
 * A server tool that itself claims the `tool_search` name disables deferral for the run rather
 * than shadowing the server's tool.
 */
export function modelToolView(
  tools: readonly ToolSpec[],
  discovered: ReadonlySet<string>,
): ToolView {
  const searchable = deferredTools(tools);
  if (searchable.length === 0) return { visible: [...tools], searchable: [] };
  if (tools.some((spec) => spec.name === TOOL_SEARCH_TOOL)) {
    return { visible: [...tools], searchable: [] };
  }
  const eager = tools.filter((spec) => spec.deferLoading !== true);
  const byName = new Map(searchable.map((spec) => [spec.name, spec]));
  const loaded: ToolSpec[] = [];
  for (const name of discovered) {
    const spec = byName.get(name);
    if (spec) loaded.push(spec);
  }
  return { visible: [...eager, toolSearchSpec(), ...loaded], searchable };
}

/**
 * Run one `tool_search` call against the deferred specs: token overlap over the name (weight 2)
 * and the description (weight 1), highest score first, up to five. Matched tools are added to
 * `discovered`, so the next step's tool list carries them. The result includes each tool's full
 * definition, not just its name, so the definitions travel in the conversation after the cached
 * prefix.
 */
export function runToolSearch(
  input: unknown,
  candidates: readonly ToolSpec[],
  discovered: Set<string>,
): ToolExecutionResult & { matched: string[] } {
  const query = (input as { query?: unknown } | null)?.query;
  if (typeof query !== "string" || query.trim() === "") {
    return { ok: false, error: "query is required", matched: [] };
  }
  const terms = [...new Set(tokenize(query))];
  const matches = candidates
    .map((spec) => {
      const nameTerms = tokenize(spec.name);
      const descriptionTerms = tokenize(spec.description ?? "");
      const score = terms.reduce(
        (total, term) =>
          total + (nameTerms.includes(term) ? 2 : 0) + (descriptionTerms.includes(term) ? 1 : 0),
        0,
      );
      return { spec, score };
    })
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_MATCHES)
    .map((candidate) => candidate.spec);

  for (const spec of matches) discovered.add(spec.name);
  return {
    ok: true,
    output: {
      tools: matches.map((spec) => ({
        name: spec.name,
        description: spec.description,
        inputSchema: spec.inputSchema,
      })),
    },
    matched: matches.map((spec) => spec.name),
  };
}

/**
 * Deferred tools the transcript already discovered.
 *
 * A resumed conversation carries the earlier `tool_search` call and its result as messages; parsing
 * those restores the loaded set without persisting harness state, so a tool discovered before a
 * pause stays callable after the resume.
 */
export function discoveredFromMessages(
  messages: readonly ChatMessage[],
  deferred: ReadonlySet<string>,
): Set<string> {
  const found = new Set<string>();
  const searchCalls = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) {
        if (call.name === TOOL_SEARCH_TOOL) searchCalls.add(call.id);
      }
    }
    if (
      message.role === "tool" &&
      message.toolCallId !== undefined &&
      searchCalls.has(message.toolCallId) &&
      message.isError !== true
    ) {
      try {
        const parsed = JSON.parse(message.content) as { tools?: Array<{ name?: unknown }> };
        for (const entry of parsed.tools ?? []) {
          if (typeof entry.name === "string" && deferred.has(entry.name)) found.add(entry.name);
        }
      } catch {
        // An unreadable result discovers nothing; the model can search again.
      }
    }
  }
  return found;
}

/** `*` any run of characters, `?` one character; everything else is literal. */
function patternMatcher(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

/**
 * Mark the tools whose names match any of the operator's patterns as deferred. Patterns match the
 * name the model sees (`strata_execute_action`, `basalt_*`), so they follow the same namespacing
 * the model does.
 */
export function deferTools(tools: readonly ToolSpec[], patterns: readonly string[]): ToolSpec[] {
  if (patterns.length === 0) return [...tools];
  const matchers = patterns.map(patternMatcher);
  return tools.map((spec) =>
    matchers.some((matcher) => matcher.test(spec.name)) ? { ...spec, deferLoading: true } : spec,
  );
}
