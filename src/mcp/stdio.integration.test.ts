import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { StdioToolset } from "./stdio.js";

const fixture = fileURLToPath(new URL("./stdio-fixture.mjs", import.meta.url));

/** A log file the fixture appends its pid to when it starts. */
function startLog(): { path: string; starts: () => number } {
  const path = join(mkdtempSync(join(tmpdir(), "stdio-toolset-")), "starts.log");
  return {
    path,
    starts: () => {
      try {
        const text = readFileSync(path, "utf8").trim();
        return text ? text.split("\n").length : 0;
      } catch {
        return 0;
      }
    },
  };
}

describe("StdioToolset connection", () => {
  it("spawns the server once for two concurrent first calls", async () => {
    // `connect()` cached only a finished client, so two concurrent first calls each built a
    // client: the second overwrote the first, which was never closed. For stdio that is a second
    // child process, orphaned.
    const log = startLog();
    const toolset = new StdioToolset("fixture", {
      serverName: "fixture",
      command: process.execPath,
      args: [fixture],
      env: { START_LOG: log.path },
    });

    try {
      const [first, second] = await Promise.all([toolset.listTools(), toolset.listTools()]);
      expect(first.map((spec) => spec.name)).toContain("echo");
      expect(second.map((spec) => spec.name)).toContain("echo");
      expect(log.starts()).toBe(1);
    } finally {
      await toolset.close();
    }
  }, 30_000);

  it("does not pass the agent's own environment to the server", async () => {
    // A stdio server is untrusted code. Inheriting `process.env` handed it every API key and OAuth
    // secret the agent held; only the SDK's safe list (PATH, HOME, …) is inherited now.
    const log = startLog();
    const envLog = join(log.path, "..", "env.log");
    const previous = process.env.SECRET_TEST;
    process.env.SECRET_TEST = "agent-secret";
    const toolset = new StdioToolset("fixture", {
      serverName: "fixture",
      command: process.execPath,
      args: [fixture],
      env: { ENV_LOG: envLog },
    });

    try {
      await toolset.listTools();
      expect(readFileSync(envLog, "utf8").trim()).toBe("absent");
    } finally {
      await toolset.close();
      if (previous === undefined) delete process.env.SECRET_TEST;
      else process.env.SECRET_TEST = previous;
    }

    // An explicit `env` entry still passes: that is the supported way to give a server a variable.
    const explicitLog = join(log.path, "..", "explicit.log");
    const explicit = new StdioToolset("fixture", {
      serverName: "fixture",
      command: process.execPath,
      args: [fixture],
      env: { ENV_LOG: explicitLog, SECRET_TEST: "explicit" },
    });
    try {
      await explicit.listTools();
      expect(readFileSync(explicitLog, "utf8").trim()).toBe("explicit");
    } finally {
      await explicit.close();
    }
  }, 30_000);

  it("answers a server's elicitation request over stdio when the mode is configured", async () => {
    // Basalt's stdio bridge asks before `make` applies writes. Only the HTTP toolset wired
    // elicitation, so a stdio server's request failed and the write was refused.
    const toolset = new StdioToolset("fixture", {
      serverName: "fixture",
      command: process.execPath,
      args: [fixture],
      elicitation: "defaults",
    });

    try {
      const result = await toolset.callTool("ask", { text: "write 2 files?" });
      expect(result.ok).toBe(true);
      expect(JSON.parse(String(result.output))).toEqual({
        action: "accept",
        content: { confirm: true },
      });
    } finally {
      await toolset.close();
    }
  }, 30_000);

  it("does not advertise elicitation unless it is configured", async () => {
    const toolset = new StdioToolset("fixture", {
      serverName: "fixture",
      command: process.execPath,
      args: [fixture],
    });

    try {
      const result = await toolset.callTool("ask", { text: "?" });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/elicitation/i);
    } finally {
      await toolset.close();
    }
  }, 30_000);

  it("reconnects after close, rather than reusing the closed client", async () => {
    const log = startLog();
    const toolset = new StdioToolset("fixture", {
      serverName: "fixture",
      command: process.execPath,
      args: [fixture],
      env: { START_LOG: log.path },
    });

    try {
      await toolset.listTools();
      await toolset.close();
      await toolset.listTools();
      expect(log.starts()).toBe(2);
    } finally {
      await toolset.close();
    }
  }, 30_000);
});
