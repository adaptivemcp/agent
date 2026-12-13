import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ElicitRequestSchema,
  ElicitationCompleteNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  CompletionTracker,
  createElicitationHandler,
  type ElicitationAsk,
  type ElicitationMode,
} from "../elicitation.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { TOOLS_METADATA_EXTENSION } from "@adaptivemcp/spec";
import type { ToolSpec } from "../types.js";
import { listAllResources, listAllTools } from "./pagination.js";
import { extractOutput } from "./stdio.js";
import type { McpToolResult, ResourceToolset, ToolCallContext } from "./toolset.js";

export interface HttpToolsetOptions {
  serverName: string;
  /** Streamable HTTP endpoint, e.g. `http://127.0.0.1:8765/mcp`. */
  url: string;
  /** Static headers sent with every request (e.g. a bearer token). */
  headers?: Record<string, string>;
  /**
   * A credential that can change mid-session. `header` is read per request; a `401`
   * triggers one `refresh()` and one retry, so a token that expired during a long run is
   * replaced without reconnecting the transport.
   */
  /**
   * How to answer a server's `elicitation/create` request. Opt-in: with no value the client
   * does not advertise the capability at all, so a server cannot ask a host that has no way
   * to answer. `defaults` accepts with the schema's own defaults (SEP-1034); `decline`
   * refuses explicitly.
   */
  elicitation?: ElicitationMode;
  /**
   * The prompt used in `elicitation: "prompt"` mode. Read at request time so a REPL can
   * install its own reader (and remove it) without rebuilding the toolset.
   */
  elicitationAsk?: () => ElicitationAsk | undefined;
  /** How long to wait for `notifications/elicitation/complete` after a URL confirmation. */
  elicitationCompleteTimeoutMs?: number;
  /** Where form/url/review lines go. Defaults to stderr; tests inject a collector. */
  elicitationNotify?: (line: string) => void;
  auth?: {
    header: () => string;
    refresh?: () => Promise<string>;
    /** Re-authorize with more scopes when the server demands a step-up. */
    escalate?: (scopes: string[]) => Promise<string>;
  };
}

/**
 * A real MCP client over Streamable HTTP, built on the official SDK. The mirror
 * of `StdioToolset` for remote/shared servers. Authentication is a transport
 * concern here: pass static headers, and/or run `OAuthMiddleware` — both
 * ultimately set the request `Authorization` header. Credentials resolved per
 * call are injected through a custom `fetch`, so a refreshed token is picked up
 * without reconnecting.
 */
export class HttpToolset implements ResourceToolset {
  private client: Client | undefined;
  /**
   * Credentials for the in-flight call, supplied by `callTool` and read at request
   * time (inside `fetch`), so a token refreshed by `OAuthMiddleware` applies
   * immediately. Scoped with `AsyncLocalStorage`, not an instance field: the field
   * let a credential outlive its call — a later `listTools` or a `callTool` with no
   * context sent the previous call's `Authorization` header, and two calls in flight
   * could read each other's.
   */
  private readonly callCredentials = new AsyncLocalStorage<Record<string, unknown> | undefined>();
  /**
   * The connection attempt in flight. Without it, two concurrent first calls each built a
   * transport and handshook: the second overwrote `this.client` and the first was leaked
   * (never closed, and a second MCP session on the server).
   */
  private connecting: Promise<Client> | undefined;
  private readonly completions = new CompletionTracker();

  constructor(
    readonly serverName: string,
    private readonly options: HttpToolsetOptions,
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
    const transport = new StreamableHTTPClientTransport(new URL(this.options.url), {
      requestInit: this.options.headers ? { headers: this.options.headers } : undefined,
      fetch: async (input, init) => this.authorizedFetch(input, init),
    });
    const client = new Client(
      { name: "adaptivemcp-agent", version: "0.0.1" },
      {
        capabilities: {
          extensions: { [TOOLS_METADATA_EXTENSION]: {} },
          ...(this.options.elicitation
            ? {
                elicitation: {
                  form: { applyDefaults: this.options.elicitation === "defaults" },
                  // URL-mode is only worth advertising when a person can act on the link;
                  // a headless host would accept nothing but decline.
                  ...(this.options.elicitation === "prompt" ? { url: {} } : {}),
                },
              }
            : {}),
        },
      },
    );
    if (this.options.elicitation) {
      const mode = this.options.elicitation;
      // A url-mode flow finishes out of band; the server says so with this notification.
      client.setNotificationHandler(ElicitationCompleteNotificationSchema, (notification) => {
        const id = notification.params.elicitationId;
        if (typeof id === "string") this.completions.markComplete(id);
      });
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        const params = request.params as {
          mode?: string;
          message?: string;
          requestedSchema?: unknown;
          url?: string;
          elicitationId?: string;
        };
        // The ask function is resolved per request: the REPL installs one while it owns the
        // terminal and removes it afterwards.
        const handler = createElicitationHandler(
          mode,
          this.options.elicitationAsk?.(),
          this.options.elicitationNotify ?? ((line) => console.error(line)),
          {
            waitForCompletion: (id, timeoutMs) => this.completions.waitFor(id, timeoutMs),
            ...(this.options.elicitationCompleteTimeoutMs
              ? { timeoutMs: this.options.elicitationCompleteTimeoutMs }
              : {}),
          },
        );
        return handler(params);
      });
    }
    await client.connect(transport);
    this.client = client;
    return client;
  }

  /**
   * Send one request, then retry once with a refreshed token if the server answers 401.
   *
   * Retrying inside `fetch` keeps the MCP SDK's connection state intact — a re-`connect`
   * would lose the session id, and a 401 on `initialize` has no session to recover.
   * `input` is cloned per attempt because a `Request` body can only be consumed once.
   */
  private async authorizedFetch(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    const send = (refreshed?: string): Promise<Response> => {
      const target = input instanceof Request ? input.clone() : input;
      // Read the live credential per request: after a refresh, `header()` already returns
      // the new value, so only the retry needs the explicit override.
      const authorization = refreshed ?? this.options.auth?.header();
      return fetch(target, withAuthorization(init, this.callCredentials.getStore(), authorization));
    };
    const response = await send();
    const auth = this.options.auth;
    if (!auth) return response;

    // A 403 that names required scopes is a step-up, not a refusal: re-authorize with the
    // scopes it asks for and retry once. This is the only way a token minted with a
    // narrower grant can reach a protected operation mid-session.
    // The body is drained only once a retry is certain. Draining first and then failing meant
    // this function returned a response whose body had already been cancelled, so the transport
    // could not read the server's own error: a 401 with `{"error":"invalid_token"}` surfaced as
    // "Error POSTing to endpoint: null" instead of the reason.
    if (response.status === 403 && auth.escalate) {
      const scopes = insufficientScopes(response.headers.get("www-authenticate") ?? "");
      if (scopes.length > 0) {
        let escalated: string;
        try {
          escalated = await auth.escalate(scopes);
        } catch {
          return response;
        }
        await response.body?.cancel().catch(() => {});
        return send(escalated);
      }
    }

    if (response.status !== 401 || !auth.refresh) return response;
    let authorization: string;
    try {
      authorization = await auth.refresh();
    } catch {
      return response;
    }
    // Refreshed: the connection can be reused for the retry.
    await response.body?.cancel().catch(() => {});
    return send(authorization);
  }

  async instructions(): Promise<string | undefined> {
    return (await this.connect()).getInstructions();
  }

  async listResources(): Promise<Array<{ uri: string; name?: string; mimeType?: string }>> {
    const resources = await listAllResources(await this.connect());
    return resources.map((resource) => ({
      uri: resource.uri,
      name: resource.name,
      mimeType: resource.mimeType,
    }));
  }

  async readResource(uri: string): Promise<string | undefined> {
    const result = await (await this.connect()).readResource({ uri });
    for (const content of result.contents) {
      if ("text" in content && typeof content.text === "string") return content.text;
    }
    return undefined;
  }

  async listTools(): Promise<ToolSpec[]> {
    const tools = await listAllTools(await this.connect());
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

  async callTool(name: string, input: unknown, context?: ToolCallContext): Promise<McpToolResult> {
    // One store per call, including the handshake `connect()` may perform: the credential must
    // not outlive the call (a later `listTools` would send it) or be read by another call in
    // flight. `run` is what carries it into the SDK's `fetch`.
    return this.callCredentials.run(context?.credentials, async () => {
      try {
        const result = (await (
          await this.connect()
        ).callTool({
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
      } catch (error) {
        // Transport/HTTP failures are a failed tool result, not a throw: the
        // execution loop does not catch, and auth middleware keys off the status
        // (e.g. a 401) to refresh the token for the next attempt.
        return { ok: false, error: httpErrorMessage(error) };
      }
    });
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
 * Pre-fill an elicitation response from the schema's `default` values (SEP-1034).
 *
 * Only declared defaults are included — the client never invents a value, and a field with
 * no default stays omitted so the user (or the server) is still the authority on it.
 */
export function schemaDefaults(schema: unknown): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  const properties = (schema as { properties?: Record<string, { default?: unknown }> } | undefined)
    ?.properties;
  if (!properties) return content;
  for (const [name, field] of Object.entries(properties)) {
    if (field && typeof field === "object" && "default" in field) content[name] = field.default;
  }
  return content;
}

/** `Bearer error="insufficient_scope", scope="a b"` → `["a", "b"]`. */
function insufficientScopes(header: string): string[] {
  if (!/error="?insufficient_scope"?/i.test(header)) return [];
  const scope = /scope="([^"]*)"/i.exec(header)?.[1] ?? "";
  return scope.split(/\s+/).filter(Boolean);
}

/**
 * Overlay the resolved credentials, or an explicit refreshed header, on a request init.
 * Precedence: refreshed header > per-call credentials > static headers.
 */
function withAuthorization(
  init: RequestInit | undefined,
  credentials?: Record<string, unknown>,
  refreshed?: string,
): RequestInit {
  const authorization =
    refreshed ??
    (typeof credentials?.authorization === "string" ? credentials.authorization : undefined);
  if (!authorization) return init ?? {};
  const headers = new Headers(init?.headers);
  headers.set("Authorization", authorization);
  return { ...init, headers };
}

/**
 * A human-readable error that keeps the HTTP status. The SDK's
 * `StreamableHTTPError` puts the status on `.code`, not in `.message`, and the
 * OAuth middleware recognises a 401 by looking for that number.
 */
function httpErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "number" && code >= 400) return `HTTP ${code}: ${message}`;
  return message;
}
