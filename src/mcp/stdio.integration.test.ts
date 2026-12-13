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
