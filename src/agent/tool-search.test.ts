import { describe, expect, it } from "vitest";
import {
  deferTools,
  deferredNames,
  discoveredFromMessages,
  modelToolView,
  runToolSearch,
  TOOL_SEARCH_TOOL,
} from "./tool-search.js";
import type { ChatMessage, ToolSpec } from "../types.js";

function spec(name: string, description: string, extra: Partial<ToolSpec> = {}): ToolSpec {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    ...extra,
  };
}

const EAGER = spec("list_projects", "List every project");
const EXECUTE = spec("strata_execute_action", "Execute an action on a downstream MCP server", {
  deferLoading: true,
});
const DISCOVER = spec("strata_discover_actions", "Discover available actions on servers", {
  deferLoading: true,
});

describe("deferred tool view", () => {
  it("passes an all-eager tool list through untouched and offers no search tool", () => {
    const view = modelToolView([EAGER], new Set());
    expect(view.visible).toEqual([EAGER]);
    expect(view.searchable).toEqual([]);
  });

  it("keeps deferred tools out of the model list and appends discovered ones after the search tool", () => {
    const before = modelToolView([EAGER, EXECUTE, DISCOVER], new Set());
    expect(before.visible.map((tool) => tool.name)).toEqual(["list_projects", TOOL_SEARCH_TOOL]);
    expect(before.searchable.map((tool) => tool.name)).toEqual([
      "strata_execute_action",
      "strata_discover_actions",
    ]);

    const after = modelToolView([EAGER, EXECUTE, DISCOVER], new Set(["strata_discover_actions"]));
    expect(after.visible.map((tool) => tool.name)).toEqual([
      "list_projects",
      TOOL_SEARCH_TOOL,
      "strata_discover_actions",
    ]);
    // Loading a second tool appends: the earlier prefix does not move.
    const both = modelToolView(
      [EAGER, EXECUTE, DISCOVER],
      new Set(["strata_discover_actions", "strata_execute_action"]),
    );
    expect(both.visible.map((tool) => tool.name)).toEqual([
      "list_projects",
      TOOL_SEARCH_TOOL,
      "strata_discover_actions",
      "strata_execute_action",
    ]);
  });

  it("disables deferral when a server tool already owns the tool_search name", () => {
    const serverSearch = spec(TOOL_SEARCH_TOOL, "A server tool that happens to be called this");
    const view = modelToolView([serverSearch, EXECUTE], new Set());
    expect(view.visible.map((tool) => tool.name)).toEqual([
      TOOL_SEARCH_TOOL,
      "strata_execute_action",
    ]);
    expect(view.searchable).toEqual([]);
  });
});

describe("tool search", () => {
  it("scores name matches above description matches and returns full definitions", () => {
    const discovered = new Set<string>();
    const result = runToolSearch(
      { query: "execute action" },
      [EAGER, DISCOVER, EXECUTE],
      discovered,
    );

    expect(result.ok).toBe(true);
    expect(result.matched).toEqual(["strata_execute_action"]);
    expect(discovered.has("strata_execute_action")).toBe(true);
    const tools = (result.output as { tools: Array<{ name: string; inputSchema: unknown }> }).tools;
    expect(tools[0]?.name).toBe("strata_execute_action");
    expect(tools[0]?.inputSchema).toEqual(EXECUTE.inputSchema);
  });

  it("caps the matches at five and reports no match honestly", () => {
    const many = Array.from({ length: 8 }, (_, i) =>
      spec(`server_fetch_${i}`, `Fetch item ${i}`, { deferLoading: true }),
    );
    const discovered = new Set<string>();
    expect(runToolSearch({ query: "fetch" }, many, discovered).matched).toHaveLength(5);

    const none = runToolSearch({ query: "unrelated" }, many, new Set<string>());
    expect(none.ok).toBe(true);
    expect(none.matched).toEqual([]);
  });

  it("refuses a missing or empty query", () => {
    expect(runToolSearch({}, [EXECUTE], new Set()).ok).toBe(false);
    expect(runToolSearch({ query: "  " }, [EXECUTE], new Set()).ok).toBe(false);
  });
});

describe("discovery across a resumed conversation", () => {
  it("rebuilds the discovered set from a previous tool_search call and its result", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "run the action" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "search-1", name: TOOL_SEARCH_TOOL, input: { query: "execute" } }],
      },
      {
        role: "tool",
        toolCallId: "search-1",
        name: TOOL_SEARCH_TOOL,
        content: JSON.stringify({
          tools: [{ name: "strata_execute_action" }, { name: "not_a_tool" }],
        }),
      },
    ];
    expect([...discoveredFromMessages(messages, deferredNames([EAGER, EXECUTE]))]).toEqual([
      "strata_execute_action",
    ]);
  });

  it("ignores a failed search result and results of other tools", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "s", name: TOOL_SEARCH_TOOL, input: { query: "x" } },
          { id: "o", name: "list_projects", input: {} },
        ],
      },
      {
        role: "tool",
        toolCallId: "s",
        name: TOOL_SEARCH_TOOL,
        content: JSON.stringify({ tools: [{ name: "strata_execute_action" }] }),
        isError: true,
      },
      {
        role: "tool",
        toolCallId: "o",
        name: "list_projects",
        content: JSON.stringify({ tools: [{ name: "strata_execute_action" }] }),
      },
    ];
    expect(discoveredFromMessages(messages, deferredNames([EXECUTE])).size).toBe(0);
  });
});

describe("defer-tools patterns", () => {
  it("marks matching names deferred and leaves the rest eager", () => {
    const tools = [EAGER, spec("basalt_basalt_plan", "Plan"), spec("basalt_basalt_make", "Make")];
    const marked = deferTools(tools, ["basalt_*"]);
    expect(marked.map((tool) => [tool.name, tool.deferLoading === true])).toEqual([
      ["list_projects", false],
      ["basalt_basalt_plan", true],
      ["basalt_basalt_make", true],
    ]);
    // `?` is one character; everything else is literal.
    expect(deferTools(tools, ["list_projec?s"]).map((tool) => tool.deferLoading === true)).toEqual([
      true,
      false,
      false,
    ]);
    expect(deferTools(tools, []).some((tool) => tool.deferLoading)).toBe(false);
  });
});
