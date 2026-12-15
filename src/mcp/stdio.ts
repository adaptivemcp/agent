import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool, CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { TOOLS_METADATA_EXTENSION } from "@adaptivemcp/spec";
import type { ToolSpec } from "../types.js";
import { listAllResources, listAllTools } from "./pagination.js";
import { CompletionTracker } from "../elicitation.js";
import {
  elicitationClientCapability,
  wireElicitation,
  type ElicitationClientOptions,
} from "./elicitation-client.js";
import type { McpToolResult, ResourceToolset } from "./toolset.js";

export interface StdioToolsetOptions extends ElicitationClientOptions {
  /** Display name for this server (used for namespacing / telemetry). */
  serverName: string;
  command: string;
  args?: string[];
  /**
   * Extra environment variables for the server process, merged over the minimal inherited set
   * (the SDK's safe list: PATH, HOME, …). Anything the server needs beyond that must be named
   * here — the agent's own environment, which holds API keys and OAuth secrets, is not passed.
   */
  env?: Record<string, string>;
  cwd?: string;
}

/**
 * A real MCP client over stdio, built on the official SDK. One instance owns one
 * server connection and its lifecycle.
 */
export class StdioToolset implements ResourceToolset {
  private client: Client | undefined;
  /**
   * The connection attempt in flight. Without it, two concurrent first calls each ran
   * `new Client(...).connect(...)`: the second overwrote `this.client` and the first was never
   * closed — for stdio that means a second child process, orphaned.
   */
  private connecting: Promise<Client> | undefined;
  private readonly completions = new CompletionTracker();

  constructor(
    readonly serverName: string,
    private readonly options: StdioToolsetOptions,
  ) {}

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= this.open();
    try {
      return await this.connecting;
    } finally {
      // A failed handshake must be retryable; a successful one left `client` set.
      if (!this.client) this.connecting = undefined;
    }
  }

  private async open(): Promise<Client> {
    // Only the environment a server needs to run, not the agent's own: a stdio server is
    // untrusted code (SECURITY.md), and inheriting `process.env` handed it every API key, OAuth
    // secret and cloud credential the agent holds. `env` in the server spec is the explicit way
    // to pass anything else. The SDK's list is sudo-inspired (HOME, LOGNAME, PATH, SHELL, TERM,
    // USER; the Windows equivalents there).
    const env: Record<string, string> = { ...getDefaultEnvironment(), ...this.options.env };

    const transport = new StdioClientTransport({
      command: this.options.command,
      args: this.options.args ?? [],
      env,
      cwd: this.options.cwd,
    });
    const client = new Client(
      { name: "adaptivemcp-agent", version: "0.0.1" },
      {
        capabilities: {
          // Advertise support for the Adaptive MCP extension (clients may declare it
          // alongside servers; see the SEP-2133 draft).
          extensions: { [TOOLS_METADATA_EXTENSION]: {} },
          // Elicitation is also a stdio capability: Basalt's stdio bridge asks this way before
          // `make` applies writes. Opt-in, like the HTTP transport.
          ...elicitationClientCapability(this.options.elicitation),
        },
      },
    );
    wireElicitation(client, this.options, this.completions);
    await client.connect(transport);
    this.client = client;
    return client;
  }

  /**
   * The server's `initialize` instructions, if any. Untrusted text: a host MAY
   * surface it to the model, but must label it as server-provided data.
   */
  async instructions(): Promise<string | undefined> {
    const client = await this.connect();
    return client.getInstructions();
  }

  /** List the server's resources (used to discover the tools-metadata resource). */
  async listResources(): Promise<Array<{ uri: string; name?: string; mimeType?: string }>> {
    const client = await this.connect();
    const resources = await listAllResources(client);
    return resources.map((resource) => ({
      uri: resource.uri,
      name: resource.name,
      mimeType: resource.mimeType,
    }));
  }

  /** Read a text resource, or `undefined` if it is missing/blob-only. */
  async readResource(uri: string): Promise<string | undefined> {
    const client = await this.connect();
    const result = await client.readResource({ uri });
    for (const content of result.contents) {
      if ("text" in content && typeof content.text === "string") return content.text;
    }
    return undefined;
  }

  async listTools(): Promise<ToolSpec[]> {
    const client = await this.connect();
    const tools = await listAllTools(client);
    return tools.map((tool: Tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<
        string,
        unknown
      >,
      serverName: this.serverName,
      annotations: tool.annotations as Record<string, unknown> | undefined,
    }));
  }

  async callTool(name: string, input: unknown): Promise<McpToolResult> {
    const client = await this.connect();
    // `callTool` returns a union that includes task-augmented results without
    // `content`; this client does not use tasks, so narrow to the standard shape.
    const result = (await client.callTool({
      name,
      arguments: (input ?? {}) as Record<string, unknown>,
    })) as unknown as CallToolResult;
    const output = extractOutput(result);
    if (result.isError) {
      return {
        ok: false,
        output,
        error: typeof output === "string" ? output : "tool returned an error",
      };
    }
    return { ok: true, output };
  }

  async close(): Promise<void> {
    const pending = this.connecting;
    this.connecting = undefined;
    if (pending) {
      // A close during the handshake must still close the client it produced.
      try {
        await pending;
      } catch {
        // The handshake failed; there is nothing to close.
      }
    }
    await this.client?.close();
    this.client = undefined;
  }
}

/**
 * Prefer `structuredContent`; otherwise collect the text the result carries.
 *
 * Two shapes used to collapse to `undefined` and reach the model as an empty tool message that
 * still said `isError: false`: an **embedded resource** with `text` (the text was right there and
 * discarded) and a result made only of non-text parts (an image, audio, a blob), which was
 * indistinguishable from a call that genuinely returned nothing. A counted marker names the parts
 * so the model knows something came back that it cannot see; an empty `content` array is still
 * `undefined`, because that is a real empty result.
 */
export function extractOutput(result: CallToolResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const texts: string[] = [];
  const other = new Set<string>();
  for (const part of result.content ?? []) {
    if (part.type === "text") texts.push(part.text);
    else if (
      part.type === "resource" &&
      "text" in part.resource &&
      typeof part.resource.text === "string"
    ) {
      texts.push(part.resource.text);
    } else other.add(part.type);
  }
  if (texts.length === 1) return texts[0];
  if (texts.length > 1) return texts;
  if (other.size > 0) return `[non-text content: ${[...other].join(", ")}]`;
  return undefined;
}
