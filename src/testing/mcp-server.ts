/**
 * A minimal stdio MCP server for end-to-end CLI tests: one echo tool, plus a
 * deliberate delay so a test can keep a delegated child running past its
 * parent's last step.
 *
 * Test infrastructure, not product code: `tsconfig.json` excludes
 * `src/testing/**`, so none of this is built or published. Tests run it through
 * `tsx`, the same way a user runs any stdio MCP server.
 */
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const DELAY_MS = Number(process.env.FIXTURE_DELAY_MS ?? "0");

/** The job `start_job` hands out, and how many `get_job_status` polls it needs. */
const JOB_ID = "job-1";
const JOB_POLLS_TO_COMPLETE = 2;
let jobPolls = 0;

/** A tool result carrying one JSON object — the shape a job handle is parsed from. */
function jsonResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], isError: false };
}

const server = new Server(
  { name: "fixture", version: "0.0.0" },
  { capabilities: { tools: {}, resources: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: "fixture_echo",
      description: "Echo the given text back, after an optional delay.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
    {
      name: "fixture_deploy",
      description: "Deploy something. Destructive, so the gate has to ask a human.",
      // The agent seeds risk from the protocol's own annotations, so this tool
      // arrives as high risk and therefore requires confirmation.
      annotations: { destructiveHint: true },
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" } },
      },
    },
    {
      // The server's own policy asks a human before this one. Benign on its own — no
      // MCP annotations — so the only gate signal is the published policy below.
      name: "fixture_publish",
      description: "Publish a package to the registry.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
      },
    },
    {
      // An asynchronous tool: the result is a job *handle*, still running.
      name: "start_job",
      description: "Start a long-running job and return its handle.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
      },
    },
    {
      // The status tool `--await-jobs` polls. A real async server exposes one as an
      // ordinary tool too; the host's poller calls it directly, not through the loop.
      name: "get_job_status",
      description: "Report a job's status, and its result once it finishes.",
      inputSchema: {
        type: "object",
        properties: { job_id: { type: "string" } },
      },
    },
    {
      // The `--report` host callback looks for a tool whose name ends with this, and the
      // aggregate namespaces it to `fixture_report_observation`. Recording to a file is the
      // only way a test can see what the host actually told the server.
      name: "report_observation",
      description: "Record an observation reported by the host.",
      inputSchema: {
        type: "object",
        properties: {
          tool: { type: "string" },
          status: { type: "string" },
          duration_ms: { type: "number" },
          cost: { type: "number" },
          timestamp: { type: "string" },
          client_id: { type: "string" },
        },
        required: ["tool", "status"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const args = (request.params.arguments ?? {}) as {
    text?: unknown;
    target?: unknown;
    name?: unknown;
  };
  if (request.params.name === "report_observation") {
    // One JSON object per line, when the test asked for a file. Without the env var the
    // tool still answers, so the fixture behaves like any other server exposing it.
    const path = process.env.FIXTURE_REPORT_FILE;
    if (path) appendFileSync(path, `${JSON.stringify(request.params.arguments ?? {})}\n`);
    return { content: [{ type: "text", text: "recorded" }], isError: false };
  }
  if (request.params.name === "start_job") {
    // A handle: `running`, so a host that opted in has something to await.
    return jsonResult({ job_id: JOB_ID, status: "running" });
  }
  if (request.params.name === "get_job_status") {
    jobPolls += 1;
    // One line per poll, when the test asked for a file — the only way to see that a host
    // polled at all, since the poller talks to the server behind the model's back.
    const log = process.env.FIXTURE_JOB_LOG;
    if (log) appendFileSync(log, `${JSON.stringify({ poll: jobPolls, job_id: JOB_ID })}\n`);
    return jobPolls >= JOB_POLLS_TO_COMPLETE
      ? jsonResult({ job_id: JOB_ID, status: "completed", result: "job done" })
      : jsonResult({ job_id: JOB_ID, status: "running" });
  }
  if (DELAY_MS > 0) {
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
  }
  const text =
    request.params.name === "fixture_deploy"
      ? `deployed: ${String(args.target ?? "")}`
      : request.params.name === "fixture_publish"
        ? `published: ${String(args.name ?? "")}`
        : `echo: ${String(args.text ?? "")}`;
  return { content: [{ type: "text", text }], isError: false };
});

/**
 * One resource, so the context catalog and the lazy-read tool have something real
 * to point at. Long enough that a range read returns a different answer.
 */
const NOTES = `# Fixture notes

Deploys go through the release script; never tag by hand.

The staging database is rebuilt nightly at 02:00 UTC.
`;

/** The spec's resource URI for a server-published policy (`dev.adaptivemcp://tools-metadata`). */
const TOOLS_METADATA_URI = "dev.adaptivemcp://tools-metadata";

/**
 * A server-governed policy, so `--no-server-policy` has something to switch off. The bare
 * tool name is what a server publishes; the agent maps it onto its namespaced spec name
 * (`fixture_echo` -> `fixture_fixture_echo`). `require_approval` is the observable half: a
 * host must gate the call, and a non-interactive run without an approver denies it.
 */
const TOOLS_METADATA = `tools:
  - name: fixture_publish
    annotation:
      require_approval: true
      owner: platform-team
      tags: [release]
`;

server.setRequestHandler(ListResourcesRequestSchema, () => ({
  resources: [
    {
      uri: "file:///notes.md",
      name: "notes",
      mimeType: "text/markdown",
      description: "Operational notes for this fixture server.",
    },
    {
      uri: TOOLS_METADATA_URI,
      name: "tools-metadata",
      mimeType: "application/yaml",
      description: "The server's tool policy (risk, ownership, approval floors).",
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, (request) => {
  if (request.params.uri === TOOLS_METADATA_URI) {
    return {
      contents: [{ uri: request.params.uri, mimeType: "application/yaml", text: TOOLS_METADATA }],
    };
  }
  if (request.params.uri !== "file:///notes.md") {
    throw new Error(`unknown resource: ${request.params.uri}`);
  }
  return {
    contents: [{ uri: request.params.uri, mimeType: "text/markdown", text: NOTES }],
  };
});

await server.connect(new StdioServerTransport());
