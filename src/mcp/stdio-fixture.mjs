/**
 * A minimal stdio MCP server for `stdio.integration.test.ts`.
 *
 * It appends its pid to `START_LOG` (when set) so the test can count how many
 * child processes a toolset spawned. Run it with `node`, never bundled.
 */
import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const log = process.env.START_LOG;
if (log) appendFileSync(log, `${process.pid}\n`);

// For the environment-leak test: what this child can see of the parent's `SECRET_TEST`.
const envLog = process.env.ENV_LOG;
if (envLog) appendFileSync(envLog, `${process.env.SECRET_TEST ?? "absent"}\n`);

const server = new McpServer({ name: "stdio-fixture", version: "0.0.0" });
server.registerTool(
  "echo",
  { description: "Echo text", inputSchema: { text: z.string() } },
  async ({ text }) => ({ content: [{ type: "text", text }] }),
);
await server.connect(new StdioServerTransport());
