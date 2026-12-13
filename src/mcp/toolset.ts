import type { ToolSpec } from "../types.js";

export interface McpToolResult {
  ok: boolean;
  output?: unknown;
  error?: string;
}

/**
 * Per-call context a toolset may use when executing. Today only `credentials`
 * is meaningful: an auth-injecting middleware (see `@adaptivemcp/thin-client`)
 * resolves a token in `beforeCall`, `ThinClient` hands it to the handler, and
 * the transport puts it on the wire. Omit it and the call is unauthenticated.
 */
export interface ToolCallContext {
  credentials?: Record<string, unknown>;
}

/**
 * The tool seam. A toolset exposes tools to the agent and executes calls.
 * Implemented by the stdio MCP client (`StdioToolset`), the Streamable HTTP
 * client (`HttpToolset`), and by an in-memory toolset used in tests and the
 * offline demo.
 */
export interface Toolset {
  readonly serverName: string;
  listTools(): Promise<ToolSpec[]>;
  callTool(name: string, input: unknown, context?: ToolCallContext): Promise<McpToolResult>;
  close(): Promise<void>;
}

/**
 * A toolset that additionally exposes MCP resources and the server's
 * `initialize` instructions (both transports do; the in-memory test toolset
 * does not). Consumers read a server's `tools-metadata` resource through this.
 */
export interface ResourceToolset extends Toolset {
  listResources(): Promise<Array<{ uri: string; name?: string; mimeType?: string }>>;
  readResource(uri: string): Promise<string | undefined>;
  instructions(): Promise<string | undefined>;
}

export interface InMemoryTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  handler: (input: unknown) => unknown | Promise<unknown>;
}

/** An in-process toolset: no transport, for tests and the offline demo. */
export class InMemoryToolset implements Toolset {
  constructor(
    readonly serverName: string,
    private readonly tools: InMemoryTool[],
  ) {}

  async listTools(): Promise<ToolSpec[]> {
    return this.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
      serverName: this.serverName,
      annotations: tool.annotations,
    }));
  }

  async callTool(name: string, input: unknown): Promise<McpToolResult> {
    const tool = this.tools.find((candidate) => candidate.name === name);
    if (!tool) return { ok: false, error: `unknown tool: ${name}` };
    try {
      return { ok: true, output: await tool.handler(input) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async close(): Promise<void> {
    // Nothing to release.
  }
}

/**
 * Combine several toolsets into one flat tool list. Tool names are namespaced as
 * `<server>_<tool>` when `namespaced` (default), mirroring how hosts expose multiple MCP
 * servers to a model.
 *
 * Sanitising can still map two tools onto one name — a dot and an underscore both become
 * `_`, and two server names can sanitise the same way — so a collision gets a deterministic
 * numeric suffix. Keeping only the last route (the old behaviour) left the first tool listed
 * under a name that called a *different* tool.
 *
 * `close()` settles every toolset before it rethrows the first failure, so a host that releases
 * resources when `close()` rejects is not leaving another server's connection open. A failure
 * after the first is not silently swallowed either — the first one is the one reported.
 */
export class AggregateToolset implements Toolset {
  readonly serverName = "aggregate";
  private route = new Map<string, { toolset: Toolset; originalName: string }>();

  constructor(
    private readonly toolsets: Toolset[],
    private readonly namespaced = true,
    /**
     * Called when one server cannot list its tools, instead of failing the whole run. Omitted,
     * the error propagates: a caller that needs every server (a test, a CLI with one server)
     * should hear about it, while a host with several can continue and say what it lost. Same
     * rule `listAllResources` documents for resources.
     */
    private readonly onListError?: (serverName: string, error: unknown) => void,
  ) {}

  async listTools(): Promise<ToolSpec[]> {
    const specs: ToolSpec[] = [];
    this.route.clear();
    for (const toolset of this.toolsets) {
      let listed: ToolSpec[];
      try {
        listed = await toolset.listTools();
      } catch (error) {
        if (!this.onListError) throw error;
        this.onListError(toolset.serverName, error);
        continue;
      }
      for (const spec of listed) {
        const base = this.namespaced
          ? `${sanitize(toolset.serverName)}_${sanitize(spec.name)}`
          : spec.name;
        // Every tool stays addressable: a suffix is cheaper than a name that silently reaches
        // the wrong server.
        let name = base;
        for (let suffix = 2; this.route.has(name); suffix += 1) name = `${base}_${suffix}`;
        this.route.set(name, { toolset, originalName: spec.name });
        specs.push({ ...spec, name, serverName: toolset.serverName });
      }
    }
    return specs;
  }

  async callTool(name: string, input: unknown, context?: ToolCallContext): Promise<McpToolResult> {
    const entry = this.route.get(name);
    if (!entry) return { ok: false, error: `unknown tool: ${name}` };
    return entry.toolset.callTool(entry.originalName, input, context);
  }

  async close(): Promise<void> {
    // Settle every toolset before reporting a failure. `Promise.all` invoked them all but rejected
    // on the first one, so a caller could not wait for the rest: at that moment the other close
    // was still running, and a host that released resources on rejection left them open. A later
    // failure is reported too (the first one), not swallowed.
    const results = await Promise.allSettled(this.toolsets.map((toolset) => toolset.close()));
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure) throw failure.reason;
  }
}

/** Model tool names must be simple identifiers; MCP names may contain `.`/`-`. */
export function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}
