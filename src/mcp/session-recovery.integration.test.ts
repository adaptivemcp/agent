import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HttpToolset } from "./http.js";

/**
 * A minimal sessionful Streamable HTTP MCP server.
 *
 * `initialize` opens a session (`mcp-session-id`); `expire()` forgets the live one so the next
 * request with that id gets 404 — how a sessionful server (Basalt: 30-minute idle, eviction,
 * another replica) says "start over".
 */
async function startSessionServer(): Promise<{
  url: string;
  expire: () => void;
  expiresEveryCall: boolean;
  initialized: () => number;
  close: () => Promise<void>;
}> {
  const sessions = new Set<string>();
  let next = 0;
  let expireNext = false;
  const state = {
    url: "",
    expiresEveryCall: false,
    expire: () => {
      expireNext = true;
    },
  };

  const send = (
    response: import("node:http").ServerResponse,
    status: number,
    json: unknown,
    headers: Record<string, string> = {},
  ): void => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(json));
  };

  const http: HttpServer = createServer((request, response) => {
    if (request.method === "DELETE") {
      request.resume();
      response.writeHead(204);
      response.end();
      return;
    }
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = raw
        ? (JSON.parse(raw) as { id?: unknown; method?: string; params?: any })
        : undefined;
      if (!body) {
        response.writeHead(202);
        response.end();
        return;
      }
      if (body.method === "initialize") {
        const id = `s${++next}`;
        sessions.add(id);
        send(
          response,
          200,
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: body.params?.protocolVersion ?? "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "session-fixture", version: "0" },
            },
          },
          { "mcp-session-id": id },
        );
        return;
      }
      if (body.method?.startsWith("notifications/")) {
        response.writeHead(202);
        response.end();
        return;
      }
      const sid = request.headers["mcp-session-id"];
      const live = typeof sid === "string" && sessions.has(sid);
      if (!live || expireNext || (state.expiresEveryCall && body.method === "tools/call")) {
        if (live) sessions.delete(sid as string);
        expireNext = false;
        send(response, 404, {
          jsonrpc: "2.0",
          id: body.id ?? null,
          error: { code: -32001, message: "Session not found" },
        });
        return;
      }
      if (body.method === "tools/list") {
        send(response, 200, {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "echo",
                inputSchema: { type: "object", properties: { text: { type: "string" } } },
              },
            ],
          },
        });
        return;
      }
      if (body.method === "tools/call") {
        send(response, 200, {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [{ type: "text", text: `hi ${String(body.params?.arguments?.text)}` }],
          },
        });
        return;
      }
      send(response, 200, {
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: "nope" },
      });
    });
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  return Object.assign(state, {
    initialized: () => next,
    close: () => new Promise<void>((resolve) => http.close(() => resolve())),
  });
}

describe("HttpToolset session recovery", () => {
  let server: Awaited<ReturnType<typeof startSessionServer>> | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("re-initializes when the server has forgotten the session", async () => {
    // A sessionful server answers 404 for an expired/evicted session id; the MCP spec says the
    // client starts a new session. The SDK kept sending the old id, so every later call failed
    // with the same 404 until the process restarted.
    server = await startSessionServer();
    const toolset = new HttpToolset("sess", { serverName: "sess", url: server.url });

    try {
      expect((await toolset.listTools()).map((spec) => spec.name)).toEqual(["echo"]);
      expect(await toolset.callTool("echo", { text: "one" })).toMatchObject({
        ok: true,
        output: "hi one",
      });

      server.expire();
      expect(await toolset.callTool("echo", { text: "two" })).toMatchObject({
        ok: true,
        output: "hi two",
      });
      expect(server.initialized()).toBe(2);

      // The fresh session is used from then on, not another handshake per call.
      expect(await toolset.callTool("echo", { text: "three" })).toMatchObject({
        ok: true,
        output: "hi three",
      });
      expect(server.initialized()).toBe(2);
    } finally {
      await toolset.close();
    }
  }, 30_000);

  it("retries once, then reports the 404 instead of looping", async () => {
    server = await startSessionServer();
    server.expiresEveryCall = true;
    const toolset = new HttpToolset("sess", { serverName: "sess", url: server.url });

    try {
      const result = await toolset.callTool("echo", { text: "x" });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/HTTP 404/);
      // First handshake + the one the retry started.
      expect(server.initialized()).toBe(2);
    } finally {
      await toolset.close();
    }
  }, 30_000);

  it("recovers a listing that hits an expired session", async () => {
    server = await startSessionServer();
    const toolset = new HttpToolset("sess", { serverName: "sess", url: server.url });

    try {
      await toolset.listTools();
      server.expire();
      expect((await toolset.listTools()).map((spec) => spec.name)).toEqual(["echo"]);
      expect(server.initialized()).toBe(2);
    } finally {
      await toolset.close();
    }
  }, 30_000);
});
