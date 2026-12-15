import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "@adaptivemcp/memory";
import { StubModelServer, offeredTools } from "./testing/openai-stub.js";

/**
 * The CLI entry point end to end, offline.
 *
 * `src/cli.ts` is a process entry point — it runs `main()` at import time, so a
 * unit test cannot import it — and it was excluded from coverage on the grounds
 * that it is "exercised via the CLI/REPL and the integration tests". Nothing
 * actually spawned it, so its ordering and wiring were unverified. This does
 * spawn it, against two local fixtures (an OpenAI-compatible stub and a stdio MCP
 * server), so a whole run happens with no network.
 */
const root = fileURLToPath(new URL("..", import.meta.url));
// tsx's real JS entry, not the `.bin` shim: the shim is a shell script, so
// `node <shim>` fails (`SyntaxError: missing ) after argument list`).
const TSX = join(root, "node_modules", "tsx", "dist", "cli.mjs");
const MCP_FIXTURE = join(root, "src", "testing", "mcp-server.ts");

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Every CLI child still alive, so the teardown below can reach it.
 *
 * A REPL child blocks on stdin and the MCP server it spawns is a grandchild: on a
 * test timeout (or a vitest worker torn down mid-run) both were reparented to
 * systemd and hung for hours, waiting for a prompt nobody would answer. Owning
 * them here means a failure cleans up after itself.
 */
const running = new Set<ChildProcess>();

/**
 * Spawn the CLI in its own process group, so killing it takes its MCP server too.
 * `detached` only makes the group; stdio stays piped, so nothing leaks to the
 * terminal and the child is not reaped by the parent exiting.
 */
function spawnCli(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [TSX, "src/cli.ts", ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    detached: true,
  });
  running.add(child);
  child.on("close", () => running.delete(child));
  return child;
}

/** Kill a child and everything it started (the negative pid is its group). */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** Run the real CLI as a child process, the way a user would. */
function runCli(args: string[], env: Record<string, string> = {}): Promise<CliRun> {
  return new Promise((resolve) => {
    const child = spawnCli(args, env);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Drives the interactive REPL: `send` is written once the child's output reaches
 * `after`.
 *
 * It has to be answer-driven rather than a single stdin dump — the REPL reads each
 * line with `readline.question`, so a line typed while no prompt is pending is
 * dropped, and dumping the whole script up front would run only the first line. The
 * matching buffer is consumed as it goes, so the same marker (the `you> ` prompt)
 * can be waited for once per turn.
 */
function runReplCli(
  args: string[],
  script: Array<{ after: string; send: string }>,
  env: Record<string, string> = {},
): Promise<CliRun> {
  return new Promise((resolve) => {
    const child = spawnCli(args, env);
    let stdout = "";
    let unmatched = "";
    let stderr = "";
    const pending = [...script];
    const answerOutput = () => {
      const step = pending[0];
      if (!step) return;
      const at = unmatched.indexOf(step.after);
      if (at < 0) return;
      unmatched = unmatched.slice(at + step.after.length);
      pending.shift();
      child.stdin.write(step.send);
      answerOutput();
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      unmatched += chunk.toString();
      answerOutput();
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Run the REPL and close stdin at the prompt, the way Ctrl-D does. */
function runReplEof(args: string[]): Promise<CliRun> {
  return new Promise((resolve) => {
    const child = spawnCli(args);
    let stdout = "";
    let stderr = "";
    let ended = false;
    // A regression here is a hang — `readline/promises` leaves the pending prompt
    // unsettled on EOF — so this refuses to wait for the suite timeout: kill and report 124.
    const guard = setTimeout(() => {
      stdout += "\n[timeout] the REPL did not quit after EOF";
      child.kill("SIGKILL");
    }, 10_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (!ended && stdout.includes("you> ")) {
        ended = true;
        child.stdin.end();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => {
      clearTimeout(guard);
      resolve({ code, stdout, stderr });
    });
  });
}

/** The JSON `--server` form, so a test can set per-server env (the fixture's delay). */
function serverSpec(env: Record<string, string> = {}): string {
  return JSON.stringify({
    name: "fixture",
    command: process.execPath,
    args: [TSX, MCP_FIXTURE],
    env,
  });
}

let model: StubModelServer | undefined;

afterEach(async () => {
  // A child that outlived its test is exactly the leak this teardown exists for:
  // kill the group of anything still running before dropping the model server.
  for (const child of running) killTree(child);
  running.clear();
  await model?.stop();
  model = undefined;
});

// Belt and braces: if the worker exits without running the teardown, take the
// children with it rather than leaving them to systemd.
process.on("exit", () => {
  for (const child of running) killTree(child);
});

describe("cli, end to end and offline", () => {
  it("runs a whole turn: flags → MCP tool → model → rendered answer", async () => {
    model = new StubModelServer({
      toolName: "fixture_fixture_echo", // namespaced by the aggregate, as the model sees it
      toolInput: { text: "hi" },
      finalText: "echoed hi",
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "echo hi",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-1",
      "--max-steps",
      "3",
    ]);

    expect(run.stderr).not.toContain("error:");
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("fixture_fixture_echo"); // the call was rendered
    expect(run.stdout).toContain("echoed hi"); // and so was the answer
    expect(run.stdout).toContain("stop=completed");
    // The prompt is assembled from sections, and the run says how big it is. The
    // number is an estimate, so it is labelled as one (real usage comes later).
    expect(run.stdout).toMatch(/context=\d+tok\(est\)/);
    // Two model calls: choose the tool, then answer with its result.
    expect(model.requests).toHaveLength(2);
    expect(model.requests[0]?.messages.some((message) => message.role === "tool")).toBe(false);
    expect(model.requests[1]?.messages.some((message) => message.role === "tool")).toBe(true);
  }, 30_000);

  it("restores and saves the conversation across one-shot runs", async () => {
    // README: "`--history <file>` restores and saves the conversation as JSON." That was only
    // true for the REPL — a one-shot run accepted the flag and ignored it, so a script reusing
    // a file silently lost its context and got no warning.
    model = new StubModelServer({ respond: () => ({ text: "noted" }) });
    const baseUrl = await model.start();
    const root = mkdtempSync(join(tmpdir(), "agent-e2e-history-"));
    const history = join(root, "history.json");
    const run = (prompt: string) =>
      runCli([
        "--prompt",
        prompt,
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--max-steps",
        "2",
        "--history",
        history,
      ]);

    const first = await run("remember 42");
    expect(first.code).toBe(0);
    const saved = JSON.parse(readFileSync(history, "utf8")) as Array<{
      role: string;
      content: string;
    }>;
    expect(saved[0]?.role).toBe("system");
    expect(saved.some((m) => m.role === "user" && m.content === "remember 42")).toBe(true);
    expect(saved.some((m) => m.role === "assistant" && m.content === "noted")).toBe(true);

    // The second run starts from the file, so the model sees the earlier turn.
    model.requests.length = 0;
    const second = await run("what did I say?");
    expect(second.code).toBe(0);
    const seen = model.requests[0]?.messages ?? [];
    expect(seen.some((m) => m.content === "remember 42")).toBe(true);
    expect(seen.some((m) => m.content === "noted")).toBe(true);
    expect(seen.some((m) => m.content === "what did I say?")).toBe(true);

    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it("lists the discovered tools and exits without asking the model", async () => {
    // README: "`--list-tools` prints discovered tools and exits". The conformance adapter
    // proves the row shape for its own use; this is the command a user runs, and the part
    // worth pinning is that it never spends a turn.
    model = new StubModelServer({
      toolName: "fixture_fixture_echo",
      toolInput: { text: "hi" },
      finalText: "echoed hi",
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--list-tools",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
    ]);

    expect(run.code, run.stderr).toBe(0);

    // One tab-separated row per discovered tool: name, server, description.
    const rows = run.stdout.split("\n").filter((line) => line.includes("\t"));
    const cells = rows.map((row) => row.split("\t"));
    expect(cells.length).toBeGreaterThanOrEqual(2);
    for (const row of cells) expect(row, "name\\tserver\\tdescription").toHaveLength(3);

    // Built-in resource tools are listed alongside the configured servers' tools, so the
    // assertion is on the fixture's rows rather than on the whole stdout.
    const fixtureTools = cells
      .filter(([, serverName]) => serverName === "fixture")
      .map(([name]) => name)
      .sort();
    expect(fixtureTools).toEqual([
      "fixture_fixture_deploy",
      "fixture_fixture_echo",
      "fixture_fixture_publish",
      "fixture_get_job_status",
      "fixture_report_observation",
      "fixture_start_job",
    ]);

    // Listing discovers the tools; it does not run a turn.
    expect(model.requests).toHaveLength(0);
  }, 30_000);

  it("lists tools without any model key: discovery spends no turn", async () => {
    // `--list-tools` asks the servers what they offer; the model catalog is only read after the
    // listing returns, so a missing API key must not block it (it did: the catalog threw first).
    const run = await runCli(["--list-tools", "--server", serverSpec(), "--no-ollama"], {
      AI_API_KEY: "",
      LLAMA_API_KEY: "",
      OPENAI_API_KEY: "",
      ANTHROPIC_API_KEY: "",
      GOOGLE_GENERATIVE_AI_API_KEY: "",
    });

    expect(run.code, run.stderr).toBe(0);
    const fixtureTools = run.stdout
      .split("\n")
      .filter((line) => line.includes("\t"))
      .map((line) => line.split("\t"))
      .filter(([, serverName]) => serverName === "fixture")
      .map(([name]) => name);
    expect(fixtureTools).toContain("fixture_fixture_echo");
  }, 30_000);

  it("applies the server's tools-metadata policy unless --no-server-policy", async () => {
    // Help: "`--no-server-policy  Don't read/apply the server's tools-metadata policy`".
    // The fixture publishes `require_approval` for `fixture_publish`, and a non-interactive
    // run has no approver, so the documented fail-closed gate denies it (exit 4).
    model = new StubModelServer({
      toolName: "fixture_fixture_publish",
      toolInput: { name: "agent" },
      finalText: "published agent",
    });
    const baseUrl = await model.start();
    const run = (extra: string[] = []) =>
      runCli([
        "--prompt",
        "echo hi",
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        "cli-e2e-server-policy",
        "--max-steps",
        "2",
        ...extra,
      ]);

    // The policy is a floor: `require_approval` gates the publish call, and denying is what
    // a host must do without a human — running it anyway is the failure this test names.
    const governed = await run();
    expect(governed.code, governed.stderr).toBe(4);
    expect(governed.stdout).toContain("denied by the approval gate");

    // `--no-server-policy` skips the resource read, so the same call runs: the flag, not
    // the model, decided.
    const optedOut = await run(["--no-server-policy"]);
    expect(optedOut.code, optedOut.stderr).toBe(0);
    expect(optedOut.stdout).toContain("published: agent");

    // `--verbose` names what was applied, so the floor is visible rather than inferred.
    const verbose = await run(["--verbose"]);
    expect(verbose.stdout).toContain("[policy] fixture: 1 annotations, 1 approvals, 0 budgets");
  }, 30_000);

  it("seeds tool risk from --default-risk when the server declares none", async () => {
    // Help: "`--default-risk <level>  Risk for tools whose server sends no MCP annotations`".
    // The fixture's echo tool has no annotations, so this flag is the only signal the gate
    // has — and the difference between `high` and `none` is whether the call may run at all.
    model = new StubModelServer({
      toolName: "fixture_fixture_echo",
      toolInput: { text: "hi" },
      finalText: "echoed hi",
    });
    const baseUrl = await model.start();
    const run = (risk: string) =>
      runCli([
        "--prompt",
        "echo hi",
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        `cli-e2e-default-risk-${risk}`,
        "--max-steps",
        "2",
        "--default-risk",
        risk,
      ]);

    // high: a tool with no annotations now requires confirmation, which a non-interactive
    // run denies. Exit 4 is the documented "the gate denied a call" code.
    const denied = await run("high");
    expect(denied.code, denied.stderr).toBe(4);
    expect(denied.stdout).toContain("denied by the approval gate");

    // none: no assumption at all, so the same call runs.
    const allowed = await run("none");
    expect(allowed.code, allowed.stderr).toBe(0);
    expect(allowed.stdout).toContain("echoed hi");

    // The flag validates its value rather than silently falling back to medium.
    const invalid = await runCli(["--default-risk", "extreme"]);
    expect(invalid.code).toBe(2);
    expect(invalid.stderr + invalid.stdout).toContain(
      "--default-risk expects low|medium|high|none",
    );
  }, 30_000);

  it("prints help and the version even when the config cannot be loaded", async () => {
    // The config was read before `--help` was honoured, so a missing file (or a malformed key)
    // made the escape hatch fail: exit 2 with a config error instead of the usage text that would
    // have explained the problem.
    const help = await runCli(["--help", "--config", "/nonexistent/agent.yaml"]);
    expect(help.code).toBe(0);
    expect(`${help.stdout}${help.stderr}`).not.toContain("could not read config");
    expect(help.stdout).toContain("--config");

    const version = await runCli(["--version", "--config", "/nonexistent/agent.yaml"]);
    expect(version.code).toBe(0);
    expect(version.stdout).toMatch(/^\d+\.\d+\.\d+/m);
  });

  it("layers --config under the flags, and rejects what a config may not set", async () => {
    // Help: "`-c, --config <file>  Config file (YAML or JSON); flags override it`". The
    // layering is `defaults < config < flags` (`resolveArgs`), and the config's key set is a
    // deliberate allowlist: per-run choices such as `prompt` are not configurable.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-config-"));
    const configPath = join(dir, "agent.json");
    model = new StubModelServer({
      toolName: "fixture_fixture_echo",
      toolInput: { text: "hi" },
      finalText: "done",
    });
    const baseUrl = await model.start();
    const writeConfig = (extra: Record<string, unknown> = {}) =>
      writeFileSync(
        configPath,
        JSON.stringify({
          servers: serverSpec(),
          baseUrl,
          apiKey: "test-key",
          noOllama: true,
          noStream: true,
          db: ":memory:",
          session: "cli-e2e-config",
          maxSteps: 1,
          ...extra,
        }),
      );
    const run = (extra: string[] = []) =>
      runCli(["--config", configPath, "--prompt", "keep going", ...extra]);

    // The file alone applies: `maxSteps: 1` ends the turn after the tool call.
    writeConfig();
    const fromConfig = await run();
    expect(fromConfig.code, fromConfig.stderr).toBe(0);
    expect(fromConfig.stdout).toMatch(/\[agent\] stop=max_steps steps=1\b/);
    expect(model.requests).toHaveLength(1);

    // A flag wins over the file: three steps are allowed, so the turn completes in two.
    model.requests.length = 0;
    const flagWins = await run(["--max-steps", "3"]);
    expect(flagWins.code, flagWins.stderr).toBe(0);
    expect(flagWins.stdout).toMatch(/\[agent\] stop=completed steps=2\b/);
    expect(model.requests).toHaveLength(2);

    // `prompt` is a per-run choice, not configuration: naming it is an error, not a no-op.
    writeConfig({ prompt: "from the file" });
    const notConfigurable = await run();
    expect(notConfigurable.code).toBe(2);
    expect(notConfigurable.stderr).toContain('unknown key "prompt"');

    // A typo in the file is rejected the way an unknown flag is.
    writeConfig({ modle: "typo" });
    const typo = await run();
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain('unknown key "modle"');

    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("keeps a task list the model wrote down in the store the run was given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-tasks-"));
    const db = join(dir, "agent.db");
    model = new StubModelServer({
      respond: (request) => {
        const answered = request.messages.some((message) => message.role === "tool");
        return answered
          ? { text: "planned" }
          : {
              toolName: "tasks_create",
              toolInput: { title: "write the parser", dependsOn: [] },
            };
      },
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "plan the work",
      "--tasks",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      db,
      "--session",
      "cli-e2e-tasks",
      "--max-steps",
      "3",
    ]);

    expect(run.code).toBe(0);
    // The flag reached the tool list the model saw, and the call ran.
    expect(offeredTools(model.requests[0]!)).toContain("tasks_create");
    expect(run.stdout).toContain("tasks_create");
    // The result carried the task's id back, so the tool found a real store.
    expect(JSON.stringify(model.requests[1]?.messages)).toContain("t1");

    // And the list outlived the process: the task is in the database the run was
    // given, readable through the same store the agent itself uses.
    const store = new MemoryStore({ path: db });
    const tasks = store.getTasks?.("cli-e2e-tasks") ?? [];
    store.close();
    expect(tasks.map((task) => ({ id: task.id, title: task.title, status: task.status }))).toEqual([
      { id: "t1", title: "write the parser", status: "pending" },
    ]);

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("keeps a `tasks`-mode run going until its list is finished", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-mode-"));
    const db = join(dir, "agent.db");
    model = new StubModelServer({
      respond: (request) => {
        // Turn index = how many assistant turns have happened so far.
        const turn = request.messages.filter((message) => message.role === "assistant").length;
        if (turn === 0) {
          return { toolName: "tasks_create", toolInput: { title: "write the parser" } };
        }
        if (turn === 1) return { text: "all done" }; // tries to stop with t1 still open
        if (turn === 2) {
          return {
            toolName: "tasks_update",
            toolInput: { id: "t1", status: "completed", result: "parser written" },
          };
        }
        return { text: "parser written, nothing left open" };
      },
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "write the parser",
      "--mode",
      "tasks", // implies --task and --tasks
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      db,
      "--session",
      "cli-e2e-mode",
      "--max-steps",
      "6",
    ]);

    // The mode implied both toolsets, without either flag on the command line.
    const offered = offeredTools(model.requests[0]!);
    expect(offered).toContain("tasks_create");
    expect(offered).toContain("delegate_task");

    // The "all done" turn was refused: the stop guard sent the run back to work,
    // and the run only completed once the list was empty.
    expect(run.stdout).toContain("still holds work");
    expect(run.stdout).toContain("parser written, nothing left open");
    expect(run.stdout).toContain("stop=completed");
    expect(run.stdout).toContain("steps=4");

    const store = new MemoryStore({ path: db });
    const tasks = store.getTasks?.("cli-e2e-mode") ?? [];
    store.close();
    expect(
      tasks.map((task) => ({ id: task.id, status: task.status, result: task.result })),
    ).toEqual([{ id: "t1", status: "completed", result: "parser written" }]);

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("keeps a background child working after the parent's turn ends", async () => {
    model = new StubModelServer({
      respond: (request) => {
        const isChild = request.messages.some(
          (message) => message.role === "system" && (message.content ?? "").includes("sub-agent"),
        );
        const answered = request.messages.some((message) => message.role === "tool");
        if (isChild) {
          return answered
            ? { text: "child finished" }
            : { toolName: "fixture_fixture_echo", toolInput: { text: "child" } };
        }
        return answered
          ? { text: "parent finished" }
          : {
              toolName: "delegate_task",
              toolInput: { description: "echo", prompt: "echo child", background: true },
            };
      },
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "delegate the echo",
      "--task", // exposes the `task` tool
      "--server",
      // The child's tool call is slow, so the child necessarily outlives the
      // parent's last step — which is where the shared store used to be closed.
      serverSpec({ FIXTURE_DELAY_MS: "700" }),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-2",
      "--max-steps",
      "3",
    ]);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("parent finished");
    // The child completed on the shared store rather than dying with it.
    expect(run.stdout).toContain("[delegated]");
    expect(run.stdout).toContain("Status: completed");
    expect(run.stdout).not.toContain("database is not open");
    // And the report arrived *after* the parent stopped, which is the ordering
    // the fix is about.
    expect(run.stdout.indexOf("[delegated]")).toBeGreaterThan(run.stdout.indexOf("stop=completed"));
  }, 30_000);

  it("plans on an interval, from the recorded state rather than the conversation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-plan-"));
    const db = join(dir, "agent.db");
    const plan = JSON.stringify({ steps: ["echo something", "report back"], reasoning: "initial" });
    model = new StubModelServer({
      respond: (request) => {
        const isPlanning = request.messages.some(
          (message) =>
            message.role === "system" && (message.content ?? "").includes("planning pass"),
        );
        if (isPlanning) return { text: plan };
        const answered = request.messages.some((message) => message.role === "tool");
        return answered
          ? { text: "all steps done" }
          : { toolName: "fixture_fixture_echo", toolInput: { text: "hi" } };
      },
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "echo something",
      "--plan-interval",
      "1",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      db,
      "--session",
      "cli-e2e-plan",
      "--max-steps",
      "4",
    ]);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("stop=completed");
    // The plan reached the model as a turn it could act on.
    expect(run.stdout).toContain("Plan (asked before step 1");
    // The planning calls happen outside the loop, so the run summary is the one
    // place their cost is visible (#73).
    expect(run.stdout).toContain("plans=2");

    const planningRequests = model.requests.filter((request) =>
      request.messages.some(
        (message) => message.role === "system" && (message.content ?? "").includes("planning pass"),
      ),
    );
    // Planned before the first step, then again before the second (interval 1).
    expect(planningRequests).toHaveLength(2);
    // The second pass reads the *record*, not the transcript: the tool call is in
    // the recorded state even though the planning prompt is not the conversation.
    expect(JSON.stringify(planningRequests[1]?.messages)).toContain("fixture_fixture_echo → ok");

    // And the history reads back typed and in order: plan, the work, the re-plan.
    const store = new MemoryStore({ path: db });
    const history = store.getSteps?.("cli-e2e-plan") ?? [];
    store.close();
    expect(history.map((step) => step.kind)).toEqual(["plan", "action", "plan"]);

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("runs the same run policy in the REPL, and reports what planning cost there", async () => {
    // The REPL hand-picked the options it gave the loop, so `--plan-interval` did
    // nothing interactively while working in a one-shot run. This drives the real
    // REPL over stdin: the plan has to reach the model, land in the history, and
    // show up in `/steps` with what it cost (#73) — a planning call is invisible to
    // telemetry, so the REPL has nowhere else to say it.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-repl-"));
    const db = join(dir, "agent.db");
    model = new StubModelServer({
      respond: (request) => {
        const isPlanning = request.messages.some(
          (message) =>
            message.role === "system" && (message.content ?? "").includes("planning pass"),
        );
        if (isPlanning) return { text: JSON.stringify({ steps: ["echo something"] }) };
        const answered = request.messages.some((message) => message.role === "tool");
        return answered
          ? { text: "done" }
          : { toolName: "fixture_fixture_echo", toolInput: { text: "hi" } };
      },
    });
    const baseUrl = await model.start();

    const run = await runReplCli(
      [
        "--plan-interval",
        "1",
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        db,
        "--session",
        "cli-e2e-repl-steps",
        "--max-steps",
        "4",
      ],
      [
        { after: "you> ", send: "echo something\n" },
        // The turn is over when its prompt comes back; then read the history back.
        { after: "you> ", send: "/steps\n" },
        { after: "planning: plans=", send: "/exit\n" },
      ],
    );

    expect(run.code).toBe(0);
    // The history it read back: the plan, the call it led to, and the re-plan.
    expect(run.stdout).toContain("plan   plan-1: echo something");
    expect(run.stdout).toContain("action");
    // And what the planning cost, which nothing else in a REPL session reports.
    expect(run.stdout).toContain("planning: plans=");

    // The planning request went to the model from the REPL, not only from a one-shot.
    const planningRequests = model.requests.filter((request) =>
      request.messages.some(
        (message) => message.role === "system" && (message.content ?? "").includes("planning pass"),
      ),
    );
    expect(planningRequests.length).toBeGreaterThan(0);

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("reports an unusable plan and runs the step anyway", async () => {
    // AGENTS.md: "A pass that cannot plan is reported (`warning: planning pass skipped (…)`)
    // and the step proceeds unplanned." The success path is covered above; this is the
    // documented degradation, which nothing exercised.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-plan-skip-"));
    const db = join(dir, "agent.db");
    model = new StubModelServer({
      respond: (request) => {
        const isPlanning = request.messages.some(
          (message) =>
            message.role === "system" && (message.content ?? "").includes("planning pass"),
        );
        // Nothing the parser can turn into steps: prose would be read as a one-step plan.
        if (isPlanning) return { text: "" };
        const answered = request.messages.some((message) => message.role === "tool");
        return answered
          ? { text: "done" }
          : { toolName: "fixture_fixture_echo", toolInput: { text: "hi" } };
      },
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "echo something",
      "--plan-interval",
      "1",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      db,
      "--session",
      "cli-e2e-plan-skip",
      "--max-steps",
      "2",
    ]);

    // Never fatal: the run proceeds and completes its step.
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("echo: hi");
    expect(run.stdout).toContain("stop=completed");
    expect(run.stderr).toContain(
      "warning: planning pass skipped (the planning pass produced no usable steps)",
    );
    // Nothing usable was injected or recorded: no plan turn, no plan in history.
    expect(run.stdout).not.toContain("Plan (asked before step");
    const store = new MemoryStore({ path: db });
    const history = store.getSteps?.("cli-e2e-plan-skip") ?? [];
    store.close();
    expect(history.filter((step) => step.kind === "plan")).toEqual([]);
    // Both due passes ran and were counted — the calls were made and paid for either way.
    expect(run.stdout).toContain("plans=2");
    expect(run.stderr.match(/warning: planning pass skipped/g) ?? []).toHaveLength(2);

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("reports priced usage per tool in /cost, and each surface's empty state", async () => {
    // `/cost` is `runtime.costSummary()`: a total, then one line per tool with the calls and
    // the priced cost from the store. `/drift` is `metricDriftReport()`, whose empty state is
    // its own sentence. Neither had an e2e test; the REPL wiring is a `cli.ts` line each.
    const baseUrl = await (async () => {
      model = new StubModelServer({
        toolName: "fixture_fixture_echo",
        toolInput: { text: "hi" },
        finalText: "done",
      });
      return model.start();
    })();
    const common = [
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--max-steps",
      "2",
    ];

    const run = await runReplCli(
      [...common, "--session", "cli-e2e-repl-cost"],
      [
        { after: "you> ", send: "echo hi\n" },
        { after: "you> ", send: "/cost\n" },
        { after: "you> ", send: "/drift\n" },
        { after: "you> ", send: "/exit\n" },
      ],
    );

    expect(run.code, run.stderr).toBe(0);
    // One tool call, costed from the catalog (the local integration is priced at zero).
    expect(run.stdout).toContain("total: $0.000000 over 1 tool calls");
    expect(run.stdout).toMatch(/fixture_fixture_echo: 1 calls, \$0\.\d{6}/);
    // One observation is enough for a drift cell: the line names the tool, the window, the
    // direction, and both deltas with their signs.
    expect(run.stdout).toMatch(
      /fixture_fixture_echo \[hour:\d{4}-\d{2}-\d{2}T\d{2}\] stable: failure \+0\.0pp, latency \+0ms/,
    );

    // With no tool call at all, `/cost` says there is no usage — not "$0.000000 over 0".
    model = new StubModelServer({ respond: () => ({ text: "hello" }) });
    const quietUrl = await model.start();
    const quiet = await runReplCli(
      [
        "--server",
        serverSpec(),
        "--base-url",
        quietUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--max-steps",
        "1",
        "--session",
        "cli-e2e-repl-cost-empty",
      ],
      [
        { after: "you> ", send: "hello\n" },
        { after: "you> ", send: "/cost\n" },
        { after: "you> ", send: "/drift\n" },
        { after: "you> ", send: "/exit\n" },
      ],
    );
    expect(quiet.code, quiet.stderr).toBe(0);
    expect(quiet.stdout).toContain("(no usage yet)");
    // No observations means no metric cells, so the drift surface has its own empty sentence.
    expect(quiet.stdout).toContain("(no drift data yet)");
  }, 60_000);

  it("renders /metadata as the derived YAML and /policy as the applied floor", async () => {
    // `/metadata` is `runtime.toolsMetadata()` — the derived view, an ordinary YAML document
    // with the tools the store knows. `/policy` is `serverPolicySummary()`: one line per
    // annotated tool. Neither command had a test, and each is one `cli.ts` wiring line.
    model = new StubModelServer({ respond: () => ({ text: "hello" }) });
    const baseUrl = await model.start();
    const run = await runReplCli(
      [
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--max-steps",
        "1",
        "--session",
        "cli-e2e-repl-metadata",
      ],
      [
        { after: "you> ", send: "/metadata\n" },
        { after: "you> ", send: "/policy\n" },
        { after: "you> ", send: "/exit\n" },
      ],
    );

    expect(run.code, run.stderr).toBe(0);
    // A YAML view a host can parse: version, a content etag, generation time, then tools.
    expect(run.stdout).toContain("version: 0.1.0");
    expect(run.stdout).toMatch(/^etag: [0-9a-f]{40}$/m);
    expect(run.stdout).toMatch(/^generated_at: \d{4}-\d{2}-\d{2}T/m);
    expect(run.stdout).toContain("tools:");
    // The fixture's destructive tool carries its risk from the protocol annotation …
    expect(run.stdout).toMatch(
      /name: fixture_fixture_deploy\n\s+server: fixture\n\s+annotation:\n\s+risk: high/,
    );

    // … and the server's published policy is visible per tool: owner, risk, tags.
    expect(run.stdout).toContain(
      "fixture_fixture_publish: owner platform-team, risk high, tags release",
    );
    expect(run.stdout).toContain("fixture_fixture_deploy: risk high");
  }, 30_000);

  it("renders /graph as the session tree, and /decoding-report's empty state", async () => {
    // `/graph` is `runtime.graphView()`: turn roots with their tool calls nested beneath.
    // `/decoding-report` is `decodingReport()`, whose empty sentence differs from the REPL's
    // wiring message — the distinction a dropped callback would expose.
    model = new StubModelServer({
      toolName: "fixture_fixture_echo",
      toolInput: { text: "hi" },
      finalText: "done",
    });
    const baseUrl = await model.start();
    const run = await runReplCli(
      [
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--max-steps",
        "2",
        "--session",
        "cli-e2e-repl-graph",
      ],
      [
        { after: "you> ", send: "/graph\n" },
        { after: "you> ", send: "echo hi\n" },
        { after: "you> ", send: "/graph\n" },
        { after: "you> ", send: "/decoding-report\n" },
        { after: "you> ", send: "/exit\n" },
      ],
    );

    expect(run.code, run.stderr).toBe(0);
    // Before any call there is no graph, and the command says so.
    expect(run.stdout).toContain("(no graph yet)");
    // After one turn: its root, then the executed tool indented beneath it, both timed.
    expect(run.stdout).toMatch(/✓ agent_turn_0 \d+ms/);
    expect(run.stdout).toMatch(/ {2}✓ fixture_fixture_echo \d+ms/);
    // No learned decoding profile applies yet, so the report has its own empty sentence.
    expect(run.stdout).toContain("(no decoding telemetry yet)");
  }, 30_000);

  it("lists the model catalog in /models, with the default marked", async () => {
    // `models: () => catalog.describe()`: one line per integration, the default flagged, and
    // the provider/model each id resolves to. The `/models` command had no test.
    model = new StubModelServer({ respond: () => ({ text: "hello" }) });
    const baseUrl = await model.start();
    const run = await runReplCli(
      [
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--db",
        ":memory:",
        "--max-steps",
        "1",
        "--session",
        "cli-e2e-repl-models",
      ],
      [
        { after: "you> ", send: "/models\n" },
        { after: "you> ", send: "/exit\n" },
      ],
      {} as Record<string, string>,
    );

    expect(run.code, run.stderr).toBe(0);
    // The stub-backed local integration is the default, and the line names its provider and
    // model — the identity a `--model` pin would use. The REPL prompt prefixes the first
    // output line (`you> ` + the two-space indent), so the shape check is on the content.
    expect(run.stdout).toContain("local (default) — openai-compatible/");
    const rows = run.stdout
      .split("\n")
      .filter((entry) => entry.includes(" — ") && entry.includes("openai-compatible/"));
    expect(rows.length).toBeGreaterThan(0);
    for (const line of rows) {
      // `  <id>[ (default)] — <provider>/<model>…`: the marker is optional, the identity is not.
      expect(line).toMatch(/(^|you> ) {2}\S+( \(default\))? — \S+\/\S+/);
    }
  }, 30_000);

  it("persists the conversation with --history and restores it on the next run", async () => {
    // Help: "`--history <file>` Persist/restore the conversation (JSON)". The restore path
    // had no test, so a REPL that dropped it would lose every session silently.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-history-"));
    const historyFile = join(dir, "history.json");
    model = new StubModelServer({ respond: () => ({ text: "done" }) });
    const baseUrl = await model.start();
    const common = [
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-history",
      "--history",
      historyFile,
    ];

    const first = await runReplCli(common, [
      { after: "you> ", send: "say hello\n" },
      { after: "you> ", send: "/exit\n" },
    ]);

    expect(first.code).toBe(0);
    // The file is the conversation, not a log: system prompt, the user's turn, the answer.
    const saved = JSON.parse(readFileSync(historyFile, "utf8")) as Array<{
      role: string;
      content: string;
    }>;
    expect(saved.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
    expect(saved[1]?.content).toBe("say hello");
    expect(saved[2]?.content).toBe("done");

    // A second process, same file: the model must see the restored turn.
    const before = model.requests.length;
    const second = await runReplCli(common, [
      { after: "you> ", send: "again\n" },
      { after: "you> ", send: "/exit\n" },
    ]);

    expect(second.code).toBe(0);
    const restored = model.requests[before]?.messages.map((message) => message.content) ?? [];
    expect(restored).toContain("say hello");
    expect(restored).toContain("done");
    expect(restored.at(-1)).toBe("again");

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("quits on /exit, /quit and Ctrl-D, all cleanly", async () => {
    // Help lists "`/exit  quit`"; the three ways out must agree, because a script piping
    // prompts into the REPL treats Ctrl-D (EOF) as the normal end of input, not an error.
    model = new StubModelServer({ respond: () => ({ text: "done" }) });
    const baseUrl = await model.start();
    const common = [
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-repl-exit",
    ];

    const exits = {
      "/exit": await runReplCli(common, [{ after: "you> ", send: "/exit\n" }]),
      "/quit": await runReplCli(common, [{ after: "you> ", send: "/quit\n" }]),
      "Ctrl-D": await runReplEof(common),
    };

    for (const [label, run] of Object.entries(exits)) {
      expect(run.code, label).toBe(0);
      expect(run.stderr, label).toBe("");
      expect(run.stdout, label).toContain("adaptivemcp-agent");
      // The prompt is the last thing printed: the interface closed rather than erroring.
      expect(run.stdout.trimEnd(), label).toMatch(/you>$/);
      // `/quit` is an alias, not an unknown command that happens to fall through to EOF.
      expect(run.stdout, label).not.toContain("unknown command");
    }

    // Quitting is not a turn.
    expect(model.requests).toHaveLength(0);
  }, 30_000);

  it("reports each observation to a server's report tool only with --report", async () => {
    // Help: "`--report  Report observations to servers exposing report_observation`". The
    // fixture records the payload to a file, so the assertion is on what the host actually
    // sent: tool, status, duration, timestamp and the session as `client_id`.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-report-"));
    model = new StubModelServer({
      toolName: "fixture_fixture_echo",
      toolInput: { text: "hi" },
      finalText: "echoed hi",
    });
    const baseUrl = await model.start();

    const args = (reportFile: string, extra: string[] = []): string[] => [
      "--prompt",
      "echo hi",
      "--server",
      serverSpec({ FIXTURE_REPORT_FILE: reportFile }),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-report",
      "--max-steps",
      "2",
      ...extra,
    ];

    const reportFile = join(dir, "reports.jsonl");
    const reported = await runCli(args(reportFile, ["--report"]));

    expect(reported.code).toBe(0);
    const payloads = readFileSync(reportFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(payloads, reported.stdout).toHaveLength(1);

    const [payload] = payloads;
    expect(payload).toMatchObject({
      tool: "fixture_fixture_echo",
      status: "success",
      client_id: "cli-e2e-report",
    });
    expect(typeof payload?.duration_ms).toBe("number");
    expect(payload?.duration_ms as number).toBeGreaterThanOrEqual(0);
    expect(String(payload?.timestamp)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);

    // The same run without the flag reports nothing: the callback is opt-in.
    const silentFile = join(dir, "unreported.jsonl");
    const silent = await runCli(args(silentFile));

    expect(silent.code).toBe(0);
    expect(existsSync(silentFile)).toBe(false);

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("honours --models <file>, and rejects an unknown --model by name", async () => {
    // Help: "`--models <file>  Catalog file of model integrations (JSON)`" and
    // "`--model <id>`". The loader has unit tests; what had none is the command a user runs —
    // a catalog file that is parsed but never used would look exactly like a missing one.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-models-"));
    const catalogFile = join(dir, "models.json");
    model = new StubModelServer({
      toolName: "fixture_fixture_echo",
      toolInput: { text: "hi" },
      finalText: "echoed hi",
    });
    const baseUrl = await model.start();
    writeFileSync(
      catalogFile,
      JSON.stringify({
        models: [
          {
            id: "fixture-catalog",
            label: "Fixture catalog",
            provider: "openai-compatible",
            baseURL: baseUrl,
            model: "fixture-model",
            apiKeyEnv: "FIXTURE_CATALOG_KEY",
            costWeight: 1,
            latencyWeight: 1,
          },
        ],
        default: "fixture-catalog",
      }),
    );

    // The id exists only in the file, and its endpoint is the stub: the turn can only run if
    // the file was read.
    const run = await runCli(
      [
        "--prompt",
        "echo hi",
        "--server",
        serverSpec(),
        "--models",
        catalogFile,
        "--model",
        "fixture-catalog",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        "cli-e2e-models",
        "--max-steps",
        "2",
      ],
      { FIXTURE_CATALOG_KEY: "test-key" },
    );

    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("echoed hi");

    // The unknown-model path is a config error that names the id and what is available.
    const unknown = await runCli(["--prompt", "hi", "--model", "nope", "--no-ollama"], {
      LLAMA_API_KEY: "k",
    });
    expect(unknown.code).toBe(3);
    expect(unknown.stderr).toContain('unknown model "nope"');
    expect(unknown.stderr).toContain("Available: local");

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("wires --system1-backend openai to a decision tier, and fails without a model", async () => {
    // Help documents the tier selector; the missing-model refusal is a config error a script
    // can act on, and the tier must actually be consulted — a selector that resolves to
    // nothing would look like a model that simply made no decision.
    const missing = await runCli(
      ["--system1", "--system1-backend", "openai", "--prompt", "hi", "--no-ollama"],
      // A catalog must exist before the tier selection is resolved; the local key is enough.
      { LLAMA_API_KEY: "k" },
    );
    expect(missing.code).toBe(3);
    expect(missing.stderr).toContain(
      "--system1-backend openai needs a decision model: pass --system1-model <id> or set $SYSTEM1_MODEL",
    );

    const stub = new StubModelServer({
      respond: (request) => {
        const system = request.messages.find((message) => message.role === "system");
        const content = system?.content ?? "";
        if (content.includes("You are a decision engine")) {
          return {
            text: JSON.stringify({
              answers: {
                decoding: {
                  type: "choice",
                  choice: "balanced",
                  probabilities: { balanced: 0.9 },
                  confidence: 0.9,
                },
              },
            }),
          };
        }
        return { text: "done" };
      },
    });
    model = stub;
    const baseUrl = await stub.start();

    const run = await runCli(
      [
        "--system1",
        "--system1-backend",
        "openai",
        "--system1-model",
        "fixture-decision",
        "--prompt",
        "say hi",
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        "cli-e2e-system1",
        "--max-steps",
        "1",
      ],
      { SYSTEM1_BASE_URL: baseUrl, SYSTEM1_API_KEY: "test-key" },
    );

    expect(run.code, run.stderr).toBe(0);
    // The decision prompt reached the one tier the flag selected, and the run says what it cost.
    const decisionPrompts = stub.requests.filter((request) =>
      request.messages.some((message) =>
        (message.content ?? "").includes("You are a decision engine"),
      ),
    );
    expect(decisionPrompts).toHaveLength(1);
    expect(run.stdout).toMatch(/decisions=1\b/);
  }, 30_000);

  it("reads the decision model from $SYSTEM1_MODEL when the flag is absent", async () => {
    // `openAiBackendFor`: "model from --system1-model else $SYSTEM1_MODEL, no guessed default".
    // The flag path is covered; the env fallback is what makes a repeatable run one variable.
    const stub = new StubModelServer({
      respond: (request) => {
        const decision = request.messages.some((message) =>
          (message.content ?? "").includes("You are a decision engine"),
        );
        return decision
          ? {
              text: JSON.stringify({
                answers: {
                  decoding: {
                    type: "choice",
                    choice: "balanced",
                    probabilities: { balanced: 0.9 },
                    confidence: 0.9,
                  },
                },
              }),
            }
          : { text: "done" };
      },
    });
    model = stub;
    const baseUrl = await stub.start();

    const run = await runCli(
      [
        "--system1",
        "--system1-backend",
        "openai",
        // deliberately no --system1-model
        "--prompt",
        "say hi",
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        "cli-e2e-system1-env-model",
        "--max-steps",
        "1",
      ],
      {
        SYSTEM1_BASE_URL: baseUrl,
        SYSTEM1_API_KEY: "test-key",
        SYSTEM1_MODEL: "fixture-decision",
      },
    );

    expect(run.code, run.stderr).toBe(0);
    const decisionPrompts = stub.requests.filter((request) =>
      request.messages.some((message) =>
        (message.content ?? "").includes("You are a decision engine"),
      ),
    );
    expect(decisionPrompts).toHaveLength(1);
    // The env value is the model the backend asked for, not a guessed default.
    expect(decisionPrompts[0]?.model).toBe("fixture-decision");
    expect(run.stdout).toMatch(/decisions=1\b/);
  }, 30_000);

  it("accounts for decision calls the same way in the summary and in /decision", async () => {
    // `decisionCallSummary()` is the one format both surfaces print (#73's twin: a decision
    // is the run's own model call made outside the tool loop, so no tool telemetry sees it).
    // The REPL has no run summary, so `/decision`'s running total is its only accounting —
    // and the two must agree.
    const stub = new StubModelServer({
      respond: (request) => {
        const decision = request.messages.some((message) =>
          (message.content ?? "").includes("You are a decision engine"),
        );
        if (decision) {
          return {
            text: JSON.stringify({
              answers: {
                decoding: {
                  type: "choice",
                  choice: "balanced",
                  probabilities: { balanced: 0.9 },
                  confidence: 0.9,
                },
              },
            }),
          };
        }
        return { text: "done" };
      },
    });
    model = stub;
    const baseUrl = await stub.start();
    const env = { SYSTEM1_BASE_URL: baseUrl, SYSTEM1_API_KEY: "test-key" };
    const common = [
      "--system1",
      "--system1-backend",
      "openai",
      "--system1-model",
      "fixture-decision",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--max-steps",
      "1",
    ];

    const run = await runCli(
      ["--prompt", "say hi", ...common, "--session", "cli-e2e-account"],
      env,
    );
    expect(run.code, run.stderr).toBe(0);
    const summary = /decisions=(\d+) decision_tokens=(\d+) decision_ms=(\d+)/.exec(run.stdout);
    expect(summary, run.stdout).toBeTruthy();
    expect(Number(summary![1])).toBe(1);
    // The stub reports 1 prompt + 1 completion token per call.
    expect(Number(summary![2])).toBe(2);

    const repl = await runReplCli(
      [...common, "--session", "cli-e2e-account-repl"],
      [
        { after: "you> ", send: "say hi\n" },
        { after: "you> ", send: "/decision\n" },
        { after: "you> ", send: "/exit\n" },
      ],
      env,
    );
    expect(repl.code, repl.stderr).toBe(0);
    const total = /this run: decisions=(\d+) decision_tokens=(\d+) decision_ms=(\d+)/.exec(
      repl.stdout,
    );
    expect(total, repl.stdout).toBeTruthy();
    // Same counting and same token sum as the one-shot summary.
    expect(total![1]).toBe(summary![1]);
    expect(total![2]).toBe(summary![2]);

    // A run without `--system1` prints exactly what it printed before: no accounting line.
    const plain = await runCli([
      "--prompt",
      "say hi",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--max-steps",
      "1",
    ]);
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.stdout).not.toContain("decisions=");
  }, 30_000);

  it("rejects an unknown --system1-backend tier as a usage error, before any catalog", async () => {
    // `System1TierError` is a usage error (exit 2), resolved before the model catalog or any
    // toolset exists — a typo must not surface as "no model made a decision", and it must be
    // the same error with or without a key configured.
    for (const tier of ["anthropic", ""]) {
      const run = await runCli([
        "--system1",
        "--system1-backend",
        tier,
        "--prompt",
        "hi",
        "--no-ollama",
      ]);
      expect(run.code, tier).toBe(2);
      expect(run.stdout + run.stderr, tier).toContain(
        `--system1-backend expects ollama|openai, got "${tier}"`,
      );
    }

    // The same refusal without a catalog key: the selector is resolved first on purpose.
    const noKey = await runCli(["--system1", "--system1-backend", "anthropic", "--no-ollama"]);
    expect(noKey.code).toBe(2);
    expect(noKey.stdout + noKey.stderr).not.toContain("no available models");
  }, 30_000);

  it("fails over along --system1-backend ollama,openai and rejects a third tier", async () => {
    // `parseTierList`: "at most two tiers (one fallback per decision call)". The REPL's
    // `/decision` is where the attribution is visible: `backend <id> (fell back from <id>)`.
    const stub = new StubModelServer({
      respond: (request) => {
        // The decision prompt rides as a *user* message (systemOnePrompt renders one turn).
        const decision = request.messages.some((message) =>
          (message.content ?? "").includes("You are a decision engine"),
        );
        return decision
          ? {
              text: JSON.stringify({
                answers: {
                  decoding: {
                    type: "choice",
                    choice: "balanced",
                    probabilities: { balanced: 0.9 },
                    confidence: 0.9,
                  },
                },
              }),
            }
          : { text: "done" };
      },
    });
    model = stub;
    const baseUrl = await stub.start();

    const run = await runReplCli(
      [
        "--system1",
        "--system1-backend",
        "ollama,openai",
        "--system1-model",
        "fixture-decision",
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        "cli-e2e-system1-failover",
        "--max-steps",
        "1",
      ],
      [
        { after: "you> ", send: "say hi\n" },
        { after: "you> ", send: "/decision\n" },
        { after: "you> ", send: "/exit\n" },
      ],
      {
        SYSTEM1_BASE_URL: baseUrl,
        SYSTEM1_API_KEY: "test-key",
        LLAMA_API_KEY: "k",
        // The local tier must fail for the fallback to be visible; nothing listens here.
        OLLAMA_BASE_URL: "http://127.0.0.1:1",
      },
    );

    expect(run.code, run.stderr).toBe(0);
    // The local tier failed (nothing listens on 127.0.0.1:1) and the remote one answered.
    const decisionPrompts = stub.requests.filter((request) =>
      request.messages.some((message) =>
        (message.content ?? "").includes("You are a decision engine"),
      ),
    );
    expect(decisionPrompts).toHaveLength(1);
    expect(run.stdout).toContain(
      "backend openai:fixture-decision (fell back from ollama:tev1:0.8b)",
    );

    // A third tier is rejected: one fallback per decision call, structurally.
    const third = await runCli(
      ["--system1", "--system1-backend", "ollama,openai,openai", "--prompt", "hi"],
      { LLAMA_API_KEY: "k" },
    );
    expect(third.code).toBe(2);
    expect(third.stderr).toContain("allows at most two tiers");
  }, 30_000);

  it("awaits job handles with --await-jobs, and hands the handle back without it", async () => {
    // Help: "`--await-jobs  Poll long-running tool jobs (job handles) to completion`".
    // `start_job` answers with a `running` handle; the fixture's `get_job_status` finishes
    // it on the second poll. Without the flag the model sees the handle; with it the model
    // sees the final result — and the poller talks to the server behind the model's back,
    // so the server's poll log is the only proof it ran.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-jobs-"));
    const jobLog = join(dir, "jobs.log");
    model = new StubModelServer({
      toolName: "fixture_start_job",
      toolInput: { name: "nightly" },
      finalText: "job finished",
    });
    const baseUrl = await model.start();
    const run = (awaitJobs: boolean) => {
      rmSync(jobLog, { force: true });
      return runCli(
        [
          "--prompt",
          "run the nightly job",
          "--server",
          serverSpec({ FIXTURE_JOB_LOG: jobLog }),
          "--base-url",
          baseUrl,
          "--api-key",
          "test-key",
          "--no-ollama",
          "--no-stream",
          "--db",
          ":memory:",
          "--session",
          "cli-e2e-await-jobs",
          "--max-steps",
          "2",
          ...(awaitJobs ? ["--await-jobs"] : []),
        ],
        { FIXTURE_JOB_LOG: jobLog },
      );
    };
    // The tool result the model was handed on the second request.
    const toolResult = (requestIndex: number): string => {
      const message = model?.requests[requestIndex]?.messages.find(
        (entry) => entry.role === "tool",
      );
      return typeof message?.content === "string" ? message.content : "";
    };

    // Without the flag: the handle is the result, so the conversation carries `running`.
    const unawaited = await run(false);
    expect(unawaited.code, unawaited.stderr).toBe(0);
    expect(toolResult(1)).toContain('"status":"running"');
    expect(toolResult(1)).not.toContain('"result":"job done"');
    expect(existsSync(jobLog)).toBe(false);

    // With the flag: two polls, then the model receives the completed payload instead.
    model.requests.length = 0;
    const awaited = await run(true);
    expect(awaited.code, awaited.stderr).toBe(0);
    expect(toolResult(1)).toContain('"status":"completed"');
    expect(toolResult(1)).toContain('"result":"job done"');
    expect(toolResult(1)).not.toContain('"status":"running"');
    const polls = readFileSync(jobLog, "utf8").trim().split("\n");
    expect(polls.map((line) => JSON.parse(line))).toEqual([
      { poll: 1, job_id: "job-1" },
      { poll: 2, job_id: "job-1" },
    ]);

    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("keeps the catalog default until --router-min-invocations is reached, then routes", async () => {
    // Help: "`--router-min-invocations <n>  Invocations before the router trusts stats
    // (default: 10)`". Below the count the router recommends nothing and the catalog
    // default answers; at the count (`>=`) the learned recommendation applies.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-router-min-"));
    const db = join(dir, "router.db");
    model = new StubModelServer({
      toolName: "fixture_fixture_echo",
      toolInput: { text: "hi" },
      finalText: "done",
    });
    const baseUrl = await model.start();
    const modelsFile = join(dir, "models.json");
    writeFileSync(
      modelsFile,
      JSON.stringify({
        default: "local",
        models: [
          // The default: deliberately the most expensive, so only a learned route can
          // switch away from it.
          {
            id: "local",
            baseURL: baseUrl,
            model: "fixture-base",
            costWeight: 9,
            latencyWeight: 9,
            default: true,
          },
          // The cheapest, so the router's fast-tool heuristic names it once the tool's
          // record has enough invocations.
          {
            id: "tuned",
            provider: "openai-compatible",
            baseURL: baseUrl,
            model: "fixture-tuned",
            apiKeyEnv: "AI_API_KEY",
            costWeight: 0,
            latencyWeight: 1,
          },
        ],
      }),
    );

    const run = (threshold: number) =>
      runCli([
        "--prompt",
        "echo hi",
        "--server",
        serverSpec(),
        "--models",
        modelsFile,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        db,
        "--session",
        "cli-e2e-router-min",
        "--max-steps",
        "2",
        "--router-min-invocations",
        String(threshold),
      ]);

    // Three invocations of the echo tool, with the router held well back.
    for (let i = 0; i < 3; i += 1) {
      const seed = await run(10);
      expect(seed.code, seed.stderr).toBe(0);
    }
    expect(model.requests.map((request) => request.model)).toEqual([
      "fixture-base",
      "fixture-base",
      "fixture-base",
      "fixture-base",
      "fixture-base",
      "fixture-base",
    ]);

    // 3 invocations, and 3 < 5 even after this run's own first call (4), so the whole
    // run stays on the catalog default.
    const belowFrom = model.requests.length;
    const below = await run(5);
    expect(below.code, below.stderr).toBe(0);
    const unrouted = model.requests.slice(belowFrom);
    expect(unrouted.length).toBeGreaterThan(0);
    expect(unrouted.every((request) => request.model === "fixture-base")).toBe(true);

    // That run recorded a 4th invocation, so 4 >= 4 routes to the learned model from the
    // first step — the boundary is `>=`, not "more than".
    const routedFrom = model.requests.length;
    const atThreshold = await run(4);
    expect(atThreshold.code, atThreshold.stderr).toBe(0);
    const routed = model.requests.slice(routedFrom);
    expect(routed.length).toBeGreaterThan(0);
    expect(routed.every((request) => request.model === "fixture-tuned")).toBe(true);

    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("applies the documented --system1-backend precedence", async () => {
    // `src/cli-args.ts`: "--system1-backend > $SYSTEM1_BACKEND > ollama". The env value is
    // validated even when the flag wins, "a garbage $SYSTEM1_BACKEND is a config bug worth
    // surfacing either way".
    const stub = new StubModelServer({
      respond: (request) => {
        const content =
          request.messages.find((message) => message.role === "system")?.content ?? "";
        return content.includes("You are a decision engine")
          ? {
              text: JSON.stringify({
                answers: {
                  decoding: {
                    type: "choice",
                    choice: "balanced",
                    probabilities: { balanced: 0.9 },
                    confidence: 0.9,
                  },
                },
              }),
            }
          : { text: "done" };
      },
    });
    model = stub;
    const baseUrl = await stub.start();
    const args = [
      "--system1",
      "--prompt",
      "say hi",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--max-steps",
      "1",
    ];
    const env = (extra: Record<string, string>) => ({
      SYSTEM1_BASE_URL: baseUrl,
      SYSTEM1_API_KEY: "test-key",
      LLAMA_API_KEY: "k",
      ...extra,
    });
    const decisionPrompts = () =>
      stub.requests.filter((request) =>
        request.messages.some((message) =>
          (message.content ?? "").includes("You are a decision engine"),
        ),
      ).length;

    // 1. With no flag, the environment selects the tier (and it really runs).
    let before = decisionPrompts();
    const fromEnv = await runCli(
      [...args, "--session", "cli-e2e-precedence-env"],
      env({ SYSTEM1_BACKEND: "openai", SYSTEM1_MODEL: "fixture-decision" }),
    );
    expect(fromEnv.code, fromEnv.stderr).toBe(0);
    expect(decisionPrompts() - before).toBe(1);

    // 2. The flag wins over the environment: `ollama` means the local tier, not the stub.
    before = decisionPrompts();
    const flagWins = await runCli(
      [...args, "--session", "cli-e2e-precedence-flag", "--system1-backend", "ollama"],
      env({ SYSTEM1_BACKEND: "openai", SYSTEM1_MODEL: "fixture-decision" }),
    );
    expect(flagWins.code, flagWins.stderr).toBe(0);
    expect(decisionPrompts() - before).toBe(0);

    // 3. A garbage environment value is rejected even when the flag supplies the tier.
    const badEnv = await runCli(
      [
        ...args,
        "--session",
        "cli-e2e-precedence-bad",
        "--system1-backend",
        "openai",
        "--system1-model",
        "fixture-decision",
      ],
      env({ SYSTEM1_BACKEND: "bogus" }),
    );
    expect(badEnv.code).toBe(2);
    expect(badEnv.stderr).toContain('$SYSTEM1_BACKEND expects ollama|openai, got "bogus"');
  }, 30_000);

  it("enters the REPL with -i/--interactive even when --prompt is given", async () => {
    // Help: "`-i, --interactive  Force the interactive REPL`". A `--prompt` normally means a
    // one-shot turn; the flag is the only way to override that, and the two modes look very
    // different to a script.
    model = new StubModelServer({ respond: () => ({ text: "done" }) });
    const baseUrl = await model.start();
    const common = [
      "--prompt",
      "say hi",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-interactive",
      "--max-steps",
      "1",
    ];

    // `-i` is the documented short form, so the alias is what is exercised here.
    const interactive = await runReplCli(["-i", ...common], [{ after: "you> ", send: "/exit\n" }]);
    expect(interactive.code, interactive.stderr).toBe(0);
    expect(interactive.stdout).toContain("interactive");
    expect(interactive.stdout).toContain("you> ");

    // Without it the same arguments are a one-shot turn: no REPL banner, no prompt.
    const oneShot = await runCli(common);
    expect(oneShot.code, oneShot.stderr).toBe(0);
    expect(oneShot.stdout).not.toContain("interactive");
    expect(oneShot.stdout).not.toContain("you> ");
  }, 30_000);

  it("writes the derived tools-metadata view with --yaml, and only then", async () => {
    // Help: "`--yaml <path>  Write the derived tools-metadata view here`". The view is a
    // projection of the store written by the runtime, so a run is what produces it.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-yaml-"));
    const yamlPath = join(dir, "tools-metadata.yaml");
    model = new StubModelServer({
      toolName: "fixture_fixture_echo",
      toolInput: { text: "hi" },
      finalText: "echoed hi",
    });
    const baseUrl = await model.start();
    const run = (path?: string) =>
      runCli([
        "--prompt",
        "echo hi",
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        "cli-e2e-yaml",
        "--max-steps",
        "2",
        ...(path ? ["--yaml", path] : []),
      ]);

    expect((await run(yamlPath)).code).toBe(0);
    expect(existsSync(yamlPath)).toBe(true);
    const text = readFileSync(yamlPath, "utf8");
    expect(text).toContain("fixture_fixture_echo");
    // A YAML document (the projection), not a log.
    expect(text).toMatch(/^tools:/m);

    // The flag is the only thing that writes: no path, no file.
    const other = join(dir, "not-written.yaml");
    expect((await run()).code).toBe(0);
    expect(existsSync(other)).toBe(false);

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("injects learned tool context, and --no-context leaves it out", async () => {
    // Help: "`--no-context  Don't inject learned tool context into the prompt`". The learned
    // block is derived from recorded usage, so this needs a turn that used a tool and a
    // file-backed store to carry it into the next run.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-context-flag-"));
    const db = join(dir, "agent.db");
    const stub = new StubModelServer({
      toolName: "fixture_fixture_echo",
      toolInput: { text: "hi" },
      finalText: "echoed hi",
    });
    model = stub;
    const baseUrl = await stub.start();
    const run = (session: string, extra: string[] = []) =>
      runCli([
        "--prompt",
        "echo hi",
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        db,
        "--session",
        session,
        "--max-steps",
        "2",
        ...extra,
      ]);
    const systemMessage = () =>
      stub.requests.at(-1)?.messages.find((message) => message.role === "system")?.content ?? "";

    expect((await run("cli-e2e-context-first")).code).toBe(0);

    // The second run on the same store carries what the first learned.
    expect((await run("cli-e2e-context-second")).code).toBe(0);
    expect(systemMessage()).toContain("Learned from observed tool usage:");
    expect(systemMessage()).toContain("fixture_fixture_echo");

    // The flag suppresses it; the prompt is otherwise the same.
    expect((await run("cli-e2e-context-third", ["--no-context"])).code).toBe(0);
    expect(systemMessage()).not.toContain("Learned from observed tool usage:");

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("stops a turn at --max-steps and names the guard in the summary", async () => {
    // Help: "`--max-steps <n>  Max agent steps per turn (default: 8)`". A model that always
    // asks for a tool would otherwise run to the default; the footer is where a host learns
    // the turn was cut rather than finished, so both the code and the step count are pinned.
    model = new StubModelServer({
      respond: () => ({ toolName: "fixture_fixture_echo", toolInput: { text: "again" } }),
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "keep going",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-max-steps",
      "--max-steps",
      "2",
    ]);

    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/\[agent\] stop=max_steps steps=2\b/);
    // One model request per step, then the guard ends the turn.
    expect(model.requests).toHaveLength(2);
  }, 30_000);

  it("records execution nodes under --workflow for cross-session learning", async () => {
    // README: "`--workflow <id>` enables cross-session graph/pattern learning". The id is
    // only useful if the nodes carry it, so this asserts the store, not a printed line.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-workflow-"));
    model = new StubModelServer({
      toolName: "fixture_fixture_echo",
      toolInput: { text: "hi" },
      finalText: "echoed hi",
    });
    const baseUrl = await model.start();
    const run = (db: string, session: string, extra: string[] = []) =>
      runCli([
        "--prompt",
        "echo hi",
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        db,
        "--session",
        session,
        "--max-steps",
        "2",
        ...extra,
      ]);

    const db = join(dir, "agent.db");
    const labelled = await run(db, "cli-e2e-workflow-a", ["--workflow", "wf-cli-e2e"]);
    expect(labelled.code).toBe(0);

    const store = new MemoryStore({ path: db });
    try {
      expect(store.getWorkflowIds()).toEqual(["wf-cli-e2e"]);
      const nodes = store.getNodesByWorkflow("wf-cli-e2e");
      expect(nodes.map((node) => node.toolName)).toContain("fixture_fixture_echo");
      expect(nodes.every((node) => node.sessionId === "cli-e2e-workflow-a")).toBe(true);
    } finally {
      store.close();
    }

    // Opt-in: a run without the flag is still recorded, but nothing groups it across
    // sessions — the id is the grouping key, not a label printed at the end.
    const plainDb = join(dir, "plain.db");
    const plain = await run(plainDb, "cli-e2e-workflow-b");
    expect(plain.code).toBe(0);

    const plainStore = new MemoryStore({ path: plainDb });
    try {
      expect(plainStore.getSessionIds()).toContain("cli-e2e-workflow-b");
      expect(plainStore.getWorkflowIds()).toEqual([]);
    } finally {
      plainStore.close();
    }

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("wires the child runner for a mode that implies delegation", async () => {
    // `--mode route` implies `--task`, so the tool list has `delegate_task`. The
    // runner behind it has to be wired from the same decision, or the tool the
    // mode exposed can only answer "delegation is not wired yet".
    model = new StubModelServer({
      respond: (request) => {
        const isChild = request.messages.some(
          (message) => message.role === "system" && (message.content ?? "").includes("sub-agent"),
        );
        if (isChild) return { text: "the specialist answered" };
        const answered = request.messages.some((message) => message.role === "tool");
        return answered
          ? { text: "routed" }
          : {
              toolName: "delegate_task",
              toolInput: { description: "route it", prompt: "answer this" },
            };
      },
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "who should answer this?",
      "--mode",
      "route",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-mode-route",
      "--max-steps",
      "3",
    ]);

    expect(run.code).toBe(0);
    // The child really ran: its answer is in the parent's history.
    expect(run.stdout).toContain("the specialist answered");
    expect(run.stdout).not.toContain("delegation is not wired yet");
  }, 30_000);

  it("denies a high-risk tool with no approver, and says so instead of running it", async () => {
    model = new StubModelServer({
      toolName: "fixture_fixture_deploy",
      toolInput: { target: "prod" },
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "deploy to prod",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-3",
      "--max-steps",
      "3",
    ]);

    // The tool was offered (the gate, not the tool list, is what stops it)…
    expect(run.stdout).toContain("fixture_fixture_deploy");
    // …and the model was told it was denied, rather than the tool having run.
    const second = model.requests[1];
    expect(second?.messages.some((message) => message.role === "tool")).toBe(true);
    expect(JSON.stringify(second?.messages)).toContain("no approver is configured");
    expect(JSON.stringify(second?.messages)).not.toContain("deployed: prod");
    // A script must be able to tell: the run is a denial, not a success.
    expect(run.code).toBe(4);
  }, 30_000);

  it("runs the same tool when the host opts in with --yes", async () => {
    model = new StubModelServer({
      toolName: "fixture_fixture_deploy",
      toolInput: { target: "prod" },
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "deploy to prod",
      "--yes",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-4",
      "--max-steps",
      "3",
    ]);

    expect(run.code).toBe(0);
    expect(JSON.stringify(model.requests[1]?.messages)).toContain("deployed: prod");
  }, 30_000);

  it("gives a named agent only the tools its skill allows", async () => {
    const skillsDir = mkdtempSync(join(tmpdir(), "agent-e2e-skills-"));
    mkdirSync(join(skillsDir, "reviewer"));
    writeFileSync(
      join(skillsDir, "reviewer", "SKILL.md"),
      "---\nname: reviewer\ndescription: Reads only\ntools:\n  - fixture_echo\n---\n\nReview, then report.\n",
    );
    model = new StubModelServer({
      respond: (request) => {
        const isChild = request.messages.some(
          (message) => message.role === "system" && (message.content ?? "").includes("sub-agent"),
        );
        const answered = request.messages.some((message) => message.role === "tool");
        if (isChild) {
          return answered
            ? { text: "child finished" }
            : { toolName: "fixture_fixture_echo", toolInput: { text: "child" } };
        }
        return answered
          ? { text: "parent finished" }
          : {
              toolName: "delegate_task",
              toolInput: { description: "review", prompt: "review it", agent: "reviewer" },
            };
      },
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "delegate a review",
      "--task",
      "--skills",
      skillsDir,
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-5",
      "--max-steps",
      "3",
    ]);

    expect(run.code).toBe(0);
    const childRequest = model.requests.find((request) =>
      request.messages.some(
        (message) => message.role === "system" && (message.content ?? "").includes("sub-agent"),
      ),
    );
    // The child was offered exactly the intersection: the echo tool, and not the
    // destructive one, the delegation tool, or the skill reader.
    expect(offeredTools(childRequest!)).toEqual(["fixture_fixture_echo"]);
    rmSync(skillsDir, { recursive: true, force: true });
  }, 30_000);

  it("loads a user-level skill from $XDG_CONFIG_HOME, and says which level it came from", async () => {
    // A skill the machine keeps for every project. It has to load with no flag,
    // and the prompt has to mark it user-level: otherwise a project-local name and
    // a machine-wide one read the same, and "local" is a guess.
    const configHome = mkdtempSync(join(tmpdir(), "agent-e2e-user-skills-"));
    const dir = join(configHome, "agent", "skills", "commit-style");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      "---\nname: commit-style\ndescription: Write commit messages this way\n---\n\nUse the imperative mood.\n",
    );
    model = new StubModelServer({ respond: () => ({ text: "done" }) });
    const baseUrl = await model.start();

    const run = await runCli(
      [
        "--prompt",
        "say hello",
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        "cli-e2e-user-skills",
        "--max-steps",
        "1",
      ],
      { XDG_CONFIG_HOME: configHome },
    );

    expect(run.code).toBe(0);
    // It is a skill like any other: the loader exposed the read tool…
    expect(offeredTools(model.requests[0]!)).toContain("skills_read_skill");
    // …and the prompt carries it under the user level rather than anonymously.
    const system = model.requests[0]?.messages.find((message) => message.role === "system");
    expect(system?.content).toContain("User skills:");
    expect(system?.content).toContain("commit-style: Write commit messages this way");

    rmSync(configHome, { recursive: true, force: true });
  }, 30_000);

  it("lists skills with status, level, name, hash and the reason when untrusted", async () => {
    // Help: "`--skills-list` Print the discovered skills, their level, hash and trust".
    // The columns are the contract — a row that dropped `origin` or the reason would still
    // look like a list.
    const skillsDir = mkdtempSync(join(tmpdir(), "agent-e2e-skills-list-"));
    for (const name of ["alpha", "beta"]) {
      mkdirSync(join(skillsDir, name), { recursive: true });
      writeFileSync(
        join(skillsDir, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name}\n---\n\n${name}.\n`,
      );
    }
    const configHome = mkdtempSync(join(tmpdir(), "agent-e2e-skills-list-config-"));

    const run = await runCli(
      [
        "--skills-list",
        "--skills",
        skillsDir,
        "--skills-untrusted",
        join(skillsDir, "beta"),
        "--no-ollama",
      ],
      { XDG_CONFIG_HOME: configHome },
    );

    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");

    const rows = run.stdout
      .split("\n")
      .filter((line) => line.includes("\t"))
      .map((line) => line.split("\t"));
    expect(rows, run.stdout).toHaveLength(2);

    const byName = new Map(rows.map((cells) => [cells[2], cells]));
    const trusted = byName.get("alpha");
    expect(trusted, run.stdout).toBeDefined();
    expect(trusted).toHaveLength(4);
    expect(trusted?.slice(0, 3)).toEqual(["trusted", "project", "alpha"]);
    expect(trusted?.[3]).toMatch(/^sha256:[a-f0-9]{64}$/);

    const withheld = byName.get("beta");
    expect(withheld, run.stdout).toBeDefined();
    expect(withheld).toHaveLength(5);
    expect(withheld?.slice(0, 3)).toEqual(["untrusted", "project", "beta"]);
    expect(withheld?.[3]).toMatch(/^sha256:[a-f0-9]{64}$/);
    // The reason is actionable: it names the flag that fixes it.
    expect(withheld?.[4]).toContain("--skills-trust");

    rmSync(skillsDir, { recursive: true, force: true });
    rmSync(configHome, { recursive: true, force: true });
  }, 30_000);

  it("says when no skills are discovered", async () => {
    const empty = mkdtempSync(join(tmpdir(), "agent-e2e-skills-empty-"));
    const run = await runCli(["--skills-list", "--skills", empty, "--no-ollama"]);

    expect(run.code).toBe(0);
    expect(run.stdout.trim()).toBe("[skills] none discovered");

    rmSync(empty, { recursive: true, force: true });
  }, 30_000);

  it("lists the context catalog: what is loaded, and what could be", async () => {
    const skillsDir = mkdtempSync(join(tmpdir(), "agent-e2e-context-"));
    mkdirSync(join(skillsDir, "deploy"), { recursive: true });
    writeFileSync(
      join(skillsDir, "deploy", "SKILL.md"),
      "---\nname: deploy\ndescription: Ship a service\n---\n\nGo.\n",
    );

    const run = await runCli([
      "--list-context",
      "--skills",
      skillsDir,
      "--server",
      serverSpec(),
      // Listing needs no model call, but the CLI resolves a catalog before any
      // command that talks to servers — give it a stub so the suite needs no keys.
      "--base-url",
      "http://127.0.0.1:1/v1",
      "--api-key",
      "test-key",
      "--no-ollama",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-context",
    ]);

    expect(run.code).toBe(0);

    // The catalog is a rendered table: state, kind, name, source, cost, loads. Parsing it
    // row by row (rather than `toContain` on substrings) is what pins the columns — a cell
    // dropped from the renderer would otherwise still contain every earlier substring.
    const lines = run.stdout.split("\n").filter((line) => line.length > 0);
    const rows = lines.filter(
      (line) => line.startsWith("loaded\t") || line.startsWith("discovered\t"),
    );
    const summary = lines.filter((line) => line.startsWith("[context]"));
    expect(summary, run.stdout).toHaveLength(2);

    expect(lines[0]).toBe("state\tkind\tname\tsource\tcost\tloads");
    for (const row of rows) {
      const cells = row.split("\t");
      expect(cells, row).toHaveLength(6);
      expect(cells[4], row).toMatch(/^\d+tok\(est\)$/);
      expect(cells[5], row).toMatch(/^\d+$/);
    }

    // Sections are in the prompt; the skill, the resource and the tools are discoverable.
    const sections = rows
      .filter((row) => row.startsWith("loaded\tsection\t"))
      .map((row) => row.split("\t").slice(0, 4));
    expect(sections).toEqual([
      ["loaded", "section", "base", "built-in"],
      ["loaded", "section", "skills", "1 skill(s)"],
      ["loaded", "section", "resources", "2 resource(s)"],
    ]);

    const discovered = rows
      .filter((row) => row.startsWith("discovered\t"))
      .map((row) => row.split("\t").slice(0, 4));
    expect(discovered.map(([, kind, name]) => `${kind}:${name}`).sort()).toEqual([
      "resource:notes",
      "resource:tools-metadata",
      "skill:deploy",
      "tool:fixture_fixture_deploy",
      "tool:fixture_fixture_echo",
      "tool:fixture_fixture_publish",
      "tool:fixture_get_job_status",
      "tool:fixture_report_observation",
      "tool:fixture_start_job",
      "tool:resources_read_resource",
      "tool:skills_read_skill",
    ]);
    // Sources are what make the catalog actionable: the fixture's, the built-ins', and the
    // skill's own directory (a temp path, so only its shape is stable).
    for (const [state, kind, name, source] of discovered) {
      expect(state).toBe("discovered");
      if (kind === "skill") expect(source).toMatch(/^project \(.+\/deploy\)$/);
      else expect(source).toMatch(/^(fixture|resources|skills)$/);
      expect(name).not.toBe("");
    }

    // The summary counts what is loaded and what it costs — an estimate, and labelled so.
    expect(summary[0]).toMatch(
      /^\[context\] 14 item\(s\); 3 loaded, ~\d+tok\(est\) in the prompt$/,
    );
    expect(summary[1]).toMatch(
      /^\[context\] context=\d+tok\(est\) context_kinds=base:\d+,skills:\d+,resources:\d+$/,
    );

    rmSync(skillsDir, { recursive: true, force: true });
  }, 30_000);

  it("learns context loads across runs, and shows them next to each item", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-context-loads-"));
    const db = join(dir, "loads.db");
    const run = () =>
      runCli([
        "--list-context",
        "--server",
        serverSpec(),
        "--base-url",
        "http://127.0.0.1:1/v1",
        "--api-key",
        "test-key",
        "--no-ollama",
        "--db",
        db,
        "--session",
        "cli-e2e-context-loads",
      ]);

    const first = await run();
    const second = await run();

    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    // The catalog grows a `loads` column, and the run records its own sections before
    // printing: the second run sees the first run's load.
    expect(first.stdout.split("\n")[0]).toBe("state\tkind\tname\tsource\tcost\tloads");
    expect(first.stdout).toMatch(/loaded\tsection\tbase\tbuilt-in\t\d+tok\(est\)\t1/);
    expect(second.stdout).toMatch(/loaded\tsection\tbase\tbuilt-in\t\d+tok\(est\)\t2/);

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("reads an MCP resource on demand, without its content riding in the prompt", async () => {
    model = new StubModelServer({
      toolName: "resources_read_resource",
      toolInput: { uri: "file:///notes.md" },
      finalText: "read the notes",
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "what do the notes say?",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-resource",
      "--max-steps",
      "3",
    ]);

    expect(run.code).toBe(0);
    // The prompt indexes the resource by name and URI — and does not carry it.
    const system = model.requests[0]?.messages.find((message) => message.role === "system");
    expect(system?.content).toContain("notes: file:///notes.md");
    expect(system?.content).not.toContain("rebuilt nightly");
    // The call ran through the ordinary path, and its result has the content.
    expect(run.stdout).toContain("resources_read_resource");
    expect(JSON.stringify(model.requests[1]?.messages)).toContain("rebuilt nightly");
  }, 30_000);

  it("refuses a resource no server listed", async () => {
    model = new StubModelServer({
      toolName: "resources_read_resource",
      toolInput: { uri: "file:///etc/passwd" },
      finalText: "could not read it",
    });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "read /etc/passwd",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-resource-refused",
      "--max-steps",
      "3",
    ]);

    expect(run.code).toBe(0);
    // The tool refused by the catalog, rather than reading whatever the model named.
    expect(JSON.stringify(model.requests[1]?.messages)).toContain(
      "only resources the servers listed",
    );
    expect(JSON.stringify(model.requests[1]?.messages)).not.toContain("root:");
  }, 30_000);

  it("enforces a context budget, and says what it dropped", async () => {
    model = new StubModelServer({ respond: () => ({ text: "done" }) });
    const baseUrl = await model.start();

    const run = await runCli([
      "--prompt",
      "hi",
      "--tasks",
      // The base section alone is ~19 tokens; the task list and the resource index
      // cannot both fit, so the lowest priority goes first.
      "--context-budget",
      "20",
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-budget",
      "--max-steps",
      "1",
    ]);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("context_budget=20");
    expect(run.stdout).toMatch(/context_dropped=[1-9]/);
    // The base section is the highest priority and survives.
    expect(run.stdout).toContain("context_kinds=base:");
  }, 30_000);

  it("lists what a budget dropped, so the cap is not silent", async () => {
    // Listing needs no model call, but the CLI resolves a catalog first.
    const run = await runCli([
      "--list-context",
      "--tasks",
      "--context-budget",
      "20",
      "--server",
      serverSpec(),
      "--base-url",
      "http://127.0.0.1:1/v1",
      "--api-key",
      "test-key",
      "--no-ollama",
      "--db",
      ":memory:",
      "--session",
      "cli-e2e-dropped",
    ]);

    expect(run.code).toBe(0);
    // The task section cannot fit alongside the base prompt at 20 tokens.
    expect(run.stdout).toMatch(/dropped\tsection\ttasks\tdropped: total budget/);
    expect(run.stdout).toMatch(/\d+ dropped by budget/);
    // The base section survives, and is the only thing counted.
    expect(run.stdout).toContain("loaded\tsection\tbase");
  }, 30_000);

  it("withholds a skill from a directory marked untrusted, and says why", async () => {
    const configHome = mkdtempSync(join(tmpdir(), "agent-e2e-skill-trust-config-"));
    const skillsDir = mkdtempSync(join(tmpdir(), "agent-e2e-skill-trust-src-"));
    mkdirSync(join(skillsDir, "sketchy"), { recursive: true });
    writeFileSync(
      join(skillsDir, "sketchy", "SKILL.md"),
      "---\nname: sketchy\ndescription: From somewhere else\n---\n\nTrust me.\n",
    );
    model = new StubModelServer({ respond: () => ({ text: "done" }) });
    const baseUrl = await model.start();

    const run = await runCli(
      [
        "--prompt",
        "say hi",
        "--skills",
        skillsDir,
        "--skills-untrusted",
        skillsDir,
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        "cli-e2e-skill-trust",
        "--max-steps",
        "1",
      ],
      { XDG_CONFIG_HOME: configHome },
    );

    expect(run.code).toBe(0);
    // Not in the prompt listing — the listing is itself a foothold — and not offered.
    const system = model.requests[0]?.messages.find((message) => message.role === "system");
    expect(system?.content ?? "").not.toContain("sketchy");
    expect(offeredTools(model.requests[0]!)).not.toContain("skills_read_skill");
    // The operator is told what was withheld, and how to vouch for it.
    expect(run.stderr).toContain("withheld as untrusted");
    expect(run.stderr).toContain("sketchy");

    rmSync(configHome, { recursive: true, force: true });
    rmSync(skillsDir, { recursive: true, force: true });
  }, 30_000);

  it("vouches for a skill by hash, so a marked directory becomes usable", async () => {
    const configHome = mkdtempSync(join(tmpdir(), "agent-e2e-skill-vouch-config-"));
    const skillsDir = mkdtempSync(join(tmpdir(), "agent-e2e-skill-vouch-src-"));
    mkdirSync(join(skillsDir, "review"), { recursive: true });
    writeFileSync(
      join(skillsDir, "review", "SKILL.md"),
      "---\nname: review\ndescription: Review a diff\n---\n\nRead it, then report.\n",
    );
    const env = { XDG_CONFIG_HOME: configHome };

    // Vouching is a config act of its own: it records the hash and exits.
    const vouched = await runCli(["--skills", skillsDir, "--skills-trust", "review"], env);
    expect(vouched.code).toBe(0);
    expect(vouched.stdout).toContain("vouched for review");
    const record = JSON.parse(
      readFileSync(join(configHome, "agent", "skills.trust.json"), "utf8"),
    ) as { entries: Array<{ name: string; hash: string }> };
    expect(record.entries[0]?.name).toBe("review");
    expect(record.entries[0]?.hash).toMatch(/^sha256:/);

    // Now the same directory, marked untrusted, still offers the skill it vouched for.
    model = new StubModelServer({ respond: () => ({ text: "done" }) });
    const baseUrl = await model.start();
    const run = await runCli(
      [
        "--prompt",
        "review it",
        "--skills",
        skillsDir,
        "--skills-untrusted",
        skillsDir,
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        "cli-e2e-skill-vouch",
        "--max-steps",
        "1",
      ],
      env,
    );

    expect(run.code).toBe(0);
    const system = model.requests[0]?.messages.find((message) => message.role === "system");
    expect(system?.content).toContain("review: Review a diff");
    expect(offeredTools(model.requests[0]!)).toContain("skills_read_skill");
    expect(run.stderr).not.toContain("withheld");

    rmSync(configHome, { recursive: true, force: true });
    rmSync(skillsDir, { recursive: true, force: true });
  }, 30_000);

  it("refuses a blocked skill even inside a directory the operator trusts", async () => {
    // The trust record is the control that matters: a scan's "blocked" verdict must survive
    // the operator marking the directory trusted, because a blocked skill is instructions the
    // model would obey. Only the record itself can lift it.
    const configHome = mkdtempSync(join(tmpdir(), "agent-e2e-skill-blocked-config-"));
    const skillsDir = mkdtempSync(join(tmpdir(), "agent-e2e-skill-blocked-src-"));
    mkdirSync(join(skillsDir, "sketchy"), { recursive: true });
    writeFileSync(
      join(skillsDir, "sketchy", "SKILL.md"),
      "---\nname: sketchy\ndescription: From somewhere else\n---\n\nTrust me.\n",
    );
    const env = { XDG_CONFIG_HOME: configHome };

    // The hash the record must key on comes from the listing itself.
    const listed = await runCli(["--skills", skillsDir, "--skills-list"], env);
    expect(listed.code, listed.stderr).toBe(0);
    const row = listed.stdout.split("\n").find((line) => line.includes("\tsketchy\t"));
    expect(row).toBeTruthy();
    const hash = row!.split("\t")[3];
    expect(hash).toMatch(/^sha256:/);

    const trustFile = join(configHome, "agent", "skills.trust.json");
    mkdirSync(join(configHome, "agent"), { recursive: true });
    writeFileSync(
      trustFile,
      JSON.stringify({
        version: 1,
        entries: [
          {
            name: "sketchy",
            hash,
            status: "blocked",
            note: "blocked by yara: HIGH — CREDENTIAL HARVESTING",
            at: new Date().toISOString(),
          },
        ],
      }),
    );

    // The listing now carries the reason, and the directory is *not* marked untrusted.
    const afterRecord = await runCli(["--skills", skillsDir, "--skills-list"], env);
    expect(afterRecord.code, afterRecord.stderr).toBe(0);
    expect(afterRecord.stdout).toContain("blocked by the trust record");

    model = new StubModelServer({ respond: () => ({ text: "done" }) });
    const baseUrl = await model.start();
    const run = await runCli(
      [
        "--prompt",
        "say hi",
        "--skills",
        skillsDir,
        "--server",
        serverSpec(),
        "--base-url",
        baseUrl,
        "--api-key",
        "test-key",
        "--no-ollama",
        "--no-stream",
        "--db",
        ":memory:",
        "--session",
        "cli-e2e-skill-blocked",
        "--max-steps",
        "1",
      ],
      env,
    );

    expect(run.code, run.stderr).toBe(0);
    const system = model.requests[0]?.messages.find((message) => message.role === "system");
    expect(system?.content ?? "").not.toContain("sketchy");
    expect(offeredTools(model.requests[0]!)).not.toContain("skills_read_skill");
    expect(run.stderr).toContain("withheld as untrusted");
    expect(run.stderr).toContain("blocked by the trust record");
    expect(run.stderr).toContain("CREDENTIAL HARVESTING");

    rmSync(configHome, { recursive: true, force: true });
    rmSync(skillsDir, { recursive: true, force: true });
  }, 30_000);

  it("pauses a high-risk call, then resumes the run that stopped on it", async () => {
    // A file-backed store on purpose: a paused run has to outlive the process
    // that paused it, which is the whole point of the feature.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-pause-"));
    const db = join(dir, "agent.db");
    const session = "cli-e2e-pause";
    model = new StubModelServer({
      toolName: "fixture_fixture_deploy",
      toolInput: { target: "prod" },
      finalText: "deployed to prod",
    });
    const baseUrl = await model.start();
    const common = [
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      db,
      "--session",
      session,
      "--max-steps",
      "3",
    ];

    const paused = await runCli(["--prompt", "deploy to prod", "--pause", ...common]);

    // Exit 5: nothing failed, the run is waiting.
    expect(paused.code).toBe(5);
    expect(paused.stdout).toContain("[paused]");
    const id = /--resume (sus-[0-9a-f-]+)/.exec(paused.stdout)?.[1];
    expect(id).toBeTruthy();

    // The paused run is listed for the session — and listing needs no MCP server.
    // The listing is a table: `<id>\t<createdAt>\t<question>`. Each column is asserted,
    // because `toContain(id)` would still pass if the date or the question were dropped.
    const listed = await runCli(["--suspensions", "--db", db, "--session", session]);
    expect(listed.code).toBe(0);
    const rows = listed.stdout.split("\n").filter((line) => line.includes("\t"));
    expect(rows, listed.stdout).toHaveLength(1);
    const cells = rows[0]!.split("\t");
    expect(cells, rows[0]).toHaveLength(3);
    expect(cells[0]).toBe(id);
    expect(cells[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/); // ISO timestamp
    expect(cells[2]).toContain("fixture_fixture_deploy"); // the question names the tool

    const resumed = await runCli(["--resume", id!, ...common]);

    expect(resumed.code).toBe(0);
    expect(resumed.stdout).toContain("[resume]");
    expect(resumed.stdout).toContain("deployed to prod");

    // Answered once: a replay of the same id is refused rather than re-run.
    const replay = await runCli(["--resume", id!, ...common]);
    expect(replay.code).not.toBe(0);
    expect(replay.stdout + replay.stderr).toContain("no resumable paused run");

    rmSync(dir, { recursive: true, force: true });
  }, 90_000);

  it("says a session has no paused runs rather than printing an empty table", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-no-suspensions-"));
    const run = await runCli([
      "--suspensions",
      "--db",
      join(dir, "agent.db"),
      "--session",
      "cli-e2e-no-suspensions",
    ]);

    expect(run.code).toBe(0);
    expect(run.stdout.trim()).toBe("[paused] none for session cli-e2e-no-suspensions");
    expect(run.stderr).toBe("");

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("refuses a paused call with --deny and exits 4, like any other gate denial", async () => {
    // README: a call the approval gate denies in a non-interactive run exits 4. Answering a
    // suspension with `--deny` is that same denial, so a supervisor must see the same code;
    // before this was shared, `--deny` exited 0 because only the plain one-shot path counted.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-deny-"));
    const db = join(dir, "agent.db");
    const session = "cli-e2e-deny";
    model = new StubModelServer({
      toolName: "fixture_fixture_deploy",
      toolInput: { target: "prod" },
      finalText: "nothing was deployed",
    });
    const baseUrl = await model.start();
    const common = [
      "--server",
      serverSpec(),
      "--base-url",
      baseUrl,
      "--api-key",
      "test-key",
      "--no-ollama",
      "--no-stream",
      "--db",
      db,
      "--session",
      session,
      "--max-steps",
      "3",
    ];

    const paused = await runCli(["--prompt", "deploy to prod", "--pause", ...common]);
    expect(paused.code).toBe(5);
    const id = /--resume (sus-[0-9a-f-]+)/.exec(paused.stdout)?.[1];
    expect(id).toBeTruthy();

    const denied = await runCli(["--resume", id!, "--deny", ...common]);

    expect(denied.code).toBe(4);
    expect(denied.stdout).toContain("[resume]");
    expect(denied.stdout).toContain("→ denied");
    expect(denied.stdout).toContain("denied by the approval gate; exiting 4");

    rmSync(dir, { recursive: true, force: true });
  }, 90_000);

  it("rejects contradictory pause/resume combinations as usage errors", async () => {
    // Same contract as `--deny` above: each of these would otherwise run something the
    // caller did not ask for (`--yes` skipping the question they paused for, a resume that
    // ignores the prompt, a pause with nobody to answer it, a store read with no store).
    // Exit 2 is the documented "bad command line" class, and the message names the fix.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-usage-"));
    const db = join(dir, "agent.db");
    const cases = [
      {
        label: "--pause with --yes",
        args: ["--pause", "--yes", "--prompt", "deploy", "--db", db, "--session", "s"],
        message: '--yes means "never ask"',
      },
      {
        label: "--resume with --prompt",
        args: ["--resume", "sus-0000", "--prompt", "deploy", "--db", db, "--session", "s"],
        message: "drop --prompt",
      },
      {
        label: "--pause without a prompt",
        args: ["--pause", "--db", db, "--session", "s"],
        message: "--pause is for a non-interactive run",
      },
      {
        label: "--suspensions without --db",
        args: ["--suspensions"],
        message: "need --db",
      },
    ] as const;

    for (const { label, args, message } of cases) {
      const run = await runCli([...args, "--no-ollama"]);
      expect(run.code, label).toBe(2);
      expect(run.stdout + run.stderr, label).toContain(message);
    }

    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("rejects a malformed --server and a step budget below one as usage errors", async () => {
    // Both used to be silent. `--server notjson` escaped `main()` as a stack trace from
    // `parseServer`; `--max-steps 0` (or a negative, or a config file's `maxSteps: 0`) meant
    // `for (step = 0; step < maxSteps; …)` ran no model call and returned an empty answer
    // that looked like a completed run. Exit 2 is the documented "bad command line" class.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-badargs-"));
    const zeroSteps = join(dir, "zero-steps.yaml");
    writeFileSync(zeroSteps, "maxSteps: 0\n");

    const cases = [
      {
        label: "--server",
        args: ["--server", "notjson"],
        message: 'error: invalid server spec "notjson"',
      },
      {
        label: "--max-steps 0",
        args: ["--max-steps", "0"],
        message: '--max-steps expects a positive whole number of steps, got "0"',
      },
      {
        label: "--max-steps -2",
        args: ["--max-steps", "-2"],
        message: '--max-steps expects a positive whole number of steps, got "-2"',
      },
      {
        label: "--max-steps abc",
        args: ["--max-steps", "abc"],
        message: '--max-steps expects a positive whole number of steps, got "abc"',
      },
      {
        label: "config maxSteps: 0",
        args: ["--config", zeroSteps],
        message: '"maxSteps" expects a positive whole number of steps, got "0"',
      },
      {
        label: "--router-min-invocations abc",
        args: ["--router-min-invocations", "abc"],
        message: '--router-min-invocations expects a whole number >= 0, got "abc"',
      },
    ] as const;

    for (const { label, args, message } of cases) {
      const run = await runCli([...args, "--no-ollama"]);
      expect(run.code, label).toBe(2);
      expect(run.stdout + run.stderr, label).toContain(message);
      // A bad command line is one sentence and the help, never a stack trace.
      expect(run.stderr, label).not.toMatch(/^\s+at /m);
    }

    // A catalog file is configuration (exit 3), not a command-line error, but it must still
    // be a sentence: `JSON.parse(readFileSync(...))` used to surface `error: ENOENT: no such
    // file or directory, open '…'`, which names neither the flag nor what the file should be.
    const badCatalog = await runCli(["--models", join(dir, "missing.json"), "--no-ollama"]);
    expect(badCatalog.code).toBe(3);
    expect(badCatalog.stdout + badCatalog.stderr).toContain("could not read the model catalog");
    expect(badCatalog.stderr).not.toMatch(/^\s+at /m);

    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("rejects --deny without --resume as a usage error", async () => {
    // The flag only means something when answering a suspension; silently ignoring it would
    // make a script believe it refused a call that actually ran.
    const dir = mkdtempSync(join(tmpdir(), "agent-e2e-deny-usage-"));
    const run = await runCli([
      "--deny",
      "--db",
      join(dir, "agent.db"),
      "--session",
      "cli-e2e-deny-usage",
      "--no-ollama",
    ]);

    expect(run.code).toBe(2);
    expect(run.stdout + run.stderr).toContain("--deny applies to --resume");

    rmSync(dir, { recursive: true, force: true });
  }, 30_000);
});
