import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { HttpToolset, schemaDefaults } from "./http.js";

/**
 * Elicitation: a server asking the *client* for input mid-call.
 *
 * The host does not advertise the capability unless asked (`--elicitation`), because a
 * server should not ask a client that has no way to answer. When it is enabled the answer
 * is either the schema's declared defaults (SEP-1034) or an explicit decline — never an
 * invented value.
 */
function elicitingServer(
  onResult: (result: unknown) => void,
  shape: "flat" | "array" | "url" = "flat",
): McpServer {
  const server = new McpServer({ name: "elicitation-test", version: "0.0.0" });
  server.registerTool(
    "ask",
    { description: "Ask the client for input", inputSchema: {} },
    async (_args, extra) => {
      if (shape === "url") {
        // Confirm shortly after the request is in flight, so the client's bounded wait
        // receives it rather than finding it buffered (both paths are unit-tested).
        setTimeout(() => {
          void extra.sendNotification({
            method: "notifications/elicitation/complete",
            params: { elicitationId: "el-url-1" },
          });
        }, 100);
        const urlResult = await server.server.elicitInput(
          {
            mode: "url",
            message: "Authorize this device",
            url: "https://auth.example.com/device?code=ABCD",
            elicitationId: "el-url-1",
          },
          { relatedRequestId: extra.requestId },
        );
        onResult(urlResult);
        return { content: [{ type: "text" as const, text: "asked for url" }] };
      }
      const result = await server.server.elicitInput(
        {
          message: "Please confirm",
          // The SDK's form schema type is shallow; nested objects/arrays are still valid JSON
          // Schema and are what a real server sends.
          requestedSchema: (shape === "array"
            ? {
                type: "object",
                properties: {
                  // The spec's form schema is flat with primitive arrays; the SDK enforces
                  // that on its own server, which is why this uses an array field and not a
                  // nested object.
                  tags: { type: "array", items: { type: "string", enum: ["a", "b", "c"] } },
                },
                required: [],
              }
            : {
                type: "object",
                properties: {
                  name: { type: "string", default: "John Doe" },
                  age: { type: "integer", default: 30 },
                  newsletter: { type: "boolean", default: true },
                  noDefault: { type: "string" },
                },
                required: [],
              }) as never,
        },
        { relatedRequestId: extra.requestId },
      );
      onResult(result);
      return { content: [{ type: "text" as const, text: "asked" }] };
    },
  );
  return server;
}

async function start(
  onResult: (result: unknown) => void,
  shape: "flat" | "array" | "url" = "flat",
): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  // One server and one transport for the whole test: elicitation depends on session state
  // (the server records the client's capabilities at `initialize`), so a fresh instance per
  // request would answer `Client does not support form elicitation`.
  const mcp = elicitingServer(onResult, shape);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    // SSE rather than plain JSON: a completion notification has to reach the client while
    // its elicitation request is still open.
    enableJsonResponse: false,
  });
  await mcp.connect(transport);
  const http = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = undefined;
      }
      void transport.handleRequest(request, response, body);
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    server: http,
    close: async () => {
      await transport.close();
      await mcp.close();
    },
  };
}

describe("elicitation", () => {
  let running: Awaited<ReturnType<typeof start>> | undefined;

  afterEach(async () => {
    if (!running) return;
    const active = running;
    running = undefined;
    await active.close();
    await new Promise<void>((resolve) => active.server.close(() => resolve()));
  });

  it("accepts with the schema's declared defaults and invents nothing", async () => {
    let received: { action?: string; content?: Record<string, unknown> } | undefined;
    const server = await start((result) => {
      received = result as typeof received;
    });
    running = server;
    const toolset = new HttpToolset("remote", {
      serverName: "remote",
      url: server.url,
      elicitation: "defaults",
    });

    try {
      const result = await toolset.callTool("ask", {});
      expect(result.ok, JSON.stringify(result)).toBe(true);
    } finally {
      await toolset.close();
    }

    expect(received?.action).toBe("accept");
    expect(received?.content).toEqual({ name: "John Doe", age: 30, newsletter: true });
    // A field with no declared default is omitted, not guessed.
    expect(received?.content).not.toHaveProperty("noDefault");
  }, 30_000);

  it("prompts and sends the answers the person typed", async () => {
    let received: { action?: string; content?: Record<string, unknown> } | undefined;
    const server = await start((result) => {
      received = result as typeof received;
    });
    running = server;
    const answers = ["Ada", "41", "no", "a note"];
    const toolset = new HttpToolset("remote", {
      serverName: "remote",
      url: server.url,
      elicitation: "prompt",
      elicitationAsk: () => async () => answers.shift() ?? "",
    });

    try {
      const result = await toolset.callTool("ask", {});
      expect(result.ok, JSON.stringify(result)).toBe(true);
    } finally {
      await toolset.close();
    }

    expect(received?.action).toBe("accept");
    expect(received?.content).toEqual({
      name: "Ada",
      age: 41,
      newsletter: false,
      noDefault: "a note",
    });
  }, 30_000);

  it("round-trips an array answer as parsed JSON, not a raw string", async () => {
    let received: { action?: string; content?: Record<string, unknown> } | undefined;
    const server = await start((result) => {
      received = result as typeof received;
    }, "array");
    running = server;
    const answers = ['["a","b"]'];
    const toolset = new HttpToolset("remote", {
      serverName: "remote",
      url: server.url,
      elicitation: "prompt",
      elicitationAsk: () => async () => answers.shift() ?? "",
    });

    try {
      const result = await toolset.callTool("ask", {});
      expect(result.ok, JSON.stringify(result)).toBe(true);
    } finally {
      await toolset.close();
    }

    expect(received?.action).toBe("accept");
    expect(received?.content).toEqual({ tags: ["a", "b"] });
  }, 30_000);

  it("re-edits a single field from the review and sends the corrected value", async () => {
    let received: { action?: string; content?: Record<string, unknown> } | undefined;
    const server = await start((result) => {
      received = result as typeof received;
    });
    running = server;
    // name, age, newsletter, noDefault, then: edit name, corrected name, submit.
    const answers = ["Ada", "41", "no", "a note", "edit name", "Grace", "y"];
    const toolset = new HttpToolset("remote", {
      serverName: "remote",
      url: server.url,
      elicitation: "prompt",
      elicitationAsk: () => async () => answers.shift() ?? "",
    });

    try {
      const result = await toolset.callTool("ask", {});
      expect(result.ok, JSON.stringify(result)).toBe(true);
    } finally {
      await toolset.close();
    }

    expect(received?.content).toEqual({
      name: "Grace",
      age: 41,
      newsletter: false,
      noDefault: "a note",
    });
  }, 30_000);

  it("accepts a url request and records the server's completion notification", async () => {
    let received: { action?: string } | undefined;
    const server = await start((result) => {
      received = result as typeof received;
    }, "url");
    running = server;
    const asked: string[] = [];
    const notes: string[] = [];
    const toolset = new HttpToolset("remote", {
      serverName: "remote",
      url: server.url,
      elicitation: "prompt",
      elicitationCompleteTimeoutMs: 2000,
      elicitationAsk: () => async (question) => {
        asked.push(question);
        return "y";
      },
      elicitationNotify: (line) => notes.push(line),
    });

    let result: Awaited<ReturnType<typeof toolset.callTool>> | undefined;
    try {
      result = await toolset.callTool("ask", {});
      expect(result.ok, JSON.stringify(result)).toBe(true);
    } finally {
      await toolset.close();
    }

    expect(received?.action).toBe("accept");
    expect(asked.at(-1)).toContain("completed the flow");
    // The server's notification arrived and was matched, rather than the wait timing out.
    expect(notes.join("\n")).toContain("completion confirmed by the server");
  }, 30_000);

  it("declines explicitly instead of accepting", async () => {
    let received: { action?: string } | undefined;
    const server = await start((result) => {
      received = result as typeof received;
    });
    running = server;
    const toolset = new HttpToolset("remote", {
      serverName: "remote",
      url: server.url,
      elicitation: "decline",
    });

    try {
      const result = await toolset.callTool("ask", {});
      expect(result.ok, JSON.stringify(result)).toBe(true);
    } finally {
      await toolset.close();
    }

    expect(received?.action).toBe("decline");
  }, 30_000);

  it("extracts only declared defaults from a schema", () => {
    expect(
      schemaDefaults({
        type: "object",
        properties: {
          a: { type: "string", default: "x" },
          b: { type: "integer", default: 0 },
          c: { type: "string" },
          d: { type: "string", default: null },
        },
      }),
    ).toEqual({ a: "x", b: 0, d: null });
    expect(schemaDefaults(undefined)).toEqual({});
  });
});
