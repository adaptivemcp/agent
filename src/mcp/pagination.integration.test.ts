import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  type ListResourcesRequest,
  type ListToolsRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { HttpToolset } from "./http.js";

/** A tool entry the low-level server can return. */
function tool(name: string): { name: string; inputSchema: { type: "object"; properties: {} } } {
  return { name, inputSchema: { type: "object", properties: {} } };
}

/** Two pages of tools and resources; `repeat` makes page two re-send its cursor. */
function paginatedServer(repeat: boolean): Server {
  const server = new Server(
    { name: "paginated", version: "0.0.0" },
    { capabilities: { tools: {}, resources: {} } },
  );
  const cursorOf = (request: ListToolsRequest | ListResourcesRequest): string | undefined =>
    (request.params as { cursor?: string } | undefined)?.cursor;

  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    if (!cursorOf(request)) return { tools: [tool("a"), tool("b")], nextCursor: "p2" };
    return { tools: [tool("c"), tool("d")], ...(repeat ? { nextCursor: "p2" } : {}) };
  });
  server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
    if (!cursorOf(request)) {
      return { resources: [{ uri: "file:///one", name: "one" }], nextCursor: "r2" };
    }
    return {
      resources: [{ uri: "file:///two", name: "two" }],
      ...(repeat ? { nextCursor: "r2" } : {}),
    };
  });
  return server;
}

describe("HttpToolset pagination", () => {
  let http: HttpServer | undefined;

  afterEach(async () => {
    await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
    http = undefined;
  });

  async function start(repeat: boolean): Promise<string> {
    http = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => {
        raw += chunk;
      });
      request.on("end", () => {
        let body: unknown;
        try {
          body = raw ? JSON.parse(raw) : undefined;
        } catch {
          body = undefined;
        }
        const server = paginatedServer(repeat);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        response.on("close", () => {
          void transport.close();
          void server.close();
        });
        void server.connect(transport).then(() => transport.handleRequest(request, response, body));
      });
    });
    await new Promise<void>((resolve) => http?.listen(0, "127.0.0.1", resolve));
    const { port } = http.address() as AddressInfo;
    return `http://127.0.0.1:${port}/mcp`;
  }

  it("follows nextCursor to the last page of tools and resources", async () => {
    // A single `listTools()`/`listResources()` returned page one only, so every later tool was
    // invisible to the model and a resource on a later page could never be read.
    const toolset = new HttpToolset("paginated", {
      serverName: "paginated",
      url: await start(false),
    });

    try {
      expect((await toolset.listTools()).map((spec) => spec.name)).toEqual(["a", "b", "c", "d"]);
      expect((await toolset.listResources()).map((resource) => resource.uri)).toEqual([
        "file:///one",
        "file:///two",
      ]);
    } finally {
      await toolset.close();
    }
  }, 30_000);

  it("stops at a cursor the server keeps repeating", async () => {
    // The guard is not cosmetic: a server that re-sends its cursor would otherwise page forever.
    const toolset = new HttpToolset("paginated", {
      serverName: "paginated",
      url: await start(true),
    });

    try {
      expect((await toolset.listTools()).map((spec) => spec.name)).toEqual(["a", "b", "c", "d"]);
      expect((await toolset.listResources()).map((resource) => resource.uri)).toEqual([
        "file:///one",
        "file:///two",
      ]);
    } finally {
      await toolset.close();
    }
  }, 30_000);
});
