import { describe, it, expect } from "vitest";
import { LLAMA_CPP_CAPABILITIES } from "@adaptivemcp/routing";
import type { Middleware } from "@adaptivemcp/middleware";
import { AggregateToolset, InMemoryToolset } from "../mcp/toolset.js";
import { taskToolset } from "../delegation.js";
import { AgentRuntime } from "../runtime.js";
import { ModelCatalog } from "../models/catalog.js";
import { ScriptedModel, type ScriptedTurn } from "../provider/scripted.js";
import { runAgent, unresolvedToolCalls } from "./loop.js";
import type {
  AgentEvent,
  AgentExecutor,
  ChatMessage,
  ChatModel,
  ChatParams,
  ChatStep,
  ToolCall,
  ToolSpec,
} from "../types.js";

/** Wraps a model to capture the params the loop passes to each completion. */
class RecordingModel implements ChatModel {
  readonly name = "recording";
  readonly params: Array<ChatParams | undefined> = [];

  constructor(private readonly inner: ChatModel) {}

  step(messages: ChatMessage[], tools: ToolSpec[], params?: ChatParams): Promise<ChatStep> {
    this.params.push(params);
    return this.inner.step(messages, tools, params);
  }
}

/** A scripted model that also implements `stream` by emitting char-by-char. */
class StreamingScriptedModel implements ChatModel {
  readonly name = "streaming-scripted";
  private cursor = 0;

  constructor(private readonly turns: ScriptedTurn[]) {}

  private next(): ChatStep {
    const turn = this.turns[Math.min(this.cursor, this.turns.length - 1)] ?? {};
    this.cursor += 1;
    const toolCalls: ToolCall[] = (turn.toolCalls ?? []).map((call, index) => ({
      id: `call-${this.cursor}-${index}`,
      name: call.name,
      input: call.input ?? {},
    }));
    return {
      text: turn.text,
      toolCalls,
      finishReason: toolCalls.length > 0 ? "tool-calls" : "stop",
    };
  }

  async step(): Promise<ChatStep> {
    return this.next();
  }

  async stream(
    _messages: ChatMessage[],
    _tools: ToolSpec[],
    _params: ChatParams,
    onTextDelta: (text: string) => void,
  ): Promise<ChatStep> {
    const chat = this.next();
    if (chat.text) for (const char of Array.from(chat.text)) onTextDelta(char);
    return chat;
  }
}

function toolset(failDeploys = 0): InMemoryToolset {
  let deploys = 0;
  return new InMemoryToolset("demo", [
    {
      name: "deploy_service",
      description: "Deploy a service",
      handler: () => {
        deploys += 1;
        if (deploys <= failDeploys) throw new Error("upstream timeout");
        return { deployed: true };
      },
    },
    { name: "search_customer", description: "Search", handler: (input) => ({ query: input }) },
  ]);
}

async function runtimeFor(tools: InMemoryToolset, sessionId = "s1"): Promise<AgentRuntime> {
  return new AgentRuntime({
    dbPath: ":memory:",
    sessionId,
    // These tests exercise the loop, not the gate, so they opt in to
    // auto-approval explicitly — the runtime's default is now to deny a
    // `require_confirmation` tool (fail closed).
    requestApproval: () => true,
    invoke: (name, input) => tools.callTool(name, input),
  });
}

/** A model that always returns one fixed message; useful for model-selection tests. */
class FixedModel implements ChatModel {
  constructor(
    readonly name: string,
    private readonly text: string,
  ) {}

  async step(): Promise<ChatStep> {
    return { text: this.text, toolCalls: [], finishReason: "stop" };
  }

  async stream(
    _messages: ChatMessage[],
    _tools: ToolSpec[],
    _params: ChatParams,
    onTextDelta: (text: string) => void,
  ): Promise<ChatStep> {
    onTextDelta(this.text);
    return { text: this.text, toolCalls: [], finishReason: "stop" };
  }
}

/** A model that calls one tool (with token usage + pricing) then finishes. */
class PricedToolModel implements ChatModel {
  readonly name = "priced";
  readonly pricing = { inputPerMTok: 1, outputPerMTok: 2 };
  private cursor = 0;

  async step(): Promise<ChatStep> {
    this.cursor += 1;
    if (this.cursor === 1) {
      return {
        toolCalls: [{ id: "c1", name: "search_customer", input: {} }],
        finishReason: "tool-calls",
        usage: { inputTokens: 1000, outputTokens: 500 },
      };
    }
    return {
      text: "done",
      toolCalls: [],
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

/** A model that answers with one fixed text and remembers every turn it saw. */
class ObservingModel implements ChatModel {
  readonly name = "observing";
  readonly turns: ChatMessage[][] = [];

  constructor(private readonly text: string) {}

  async step(messages: ChatMessage[]): Promise<ChatStep> {
    this.turns.push([...messages]);
    return { text: this.text, toolCalls: [], finishReason: "stop" };
  }
}

describe("agent loop", () => {
  it("executes a tool call, records telemetry, and completes", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools);
    const events: AgentEvent[] = [];
    const model = new ScriptedModel([
      { toolCalls: [{ name: "deploy_service", input: { env: "prod" } }] },
      { text: "Deployed." },
    ]);

    const result = await runAgent({
      model,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "deploy" }],
      onEvent: (event) => events.push(event),
    });

    expect(result.stopReason).toBe("completed");
    expect(events.some((event) => event.type === "tool_result" && event.result.ok)).toBe(true);
    const record = runtime.adaptive.memory.getTool("deploy_service", "demo");
    expect(record?.stats.invocations).toBe(1);
    expect(runtime.toolsMetadata()).toContain("deploy_service");

    runtime.close();
    await tools.close();
  });

  it("injects pre-step guidance before the model is asked", async () => {
    const tools = toolset();
    const runtime = await runtimeFor(tools, "s-steer");
    const events: AgentEvent[] = [];
    const model = new ObservingModel("done");
    const asked: number[] = [];

    const result = await runAgent({
      model,
      tools: [],
      executor: runtime,
      messages: [{ role: "user", content: "go" }],
      maxSteps: 3,
      steer: ({ step }) => {
        asked.push(step);
        return step === 0 ? "the plan: do it in two parts" : undefined;
      },
      onEvent: (event) => events.push(event),
    });

    expect(asked).toEqual([0]);
    expect(result.steps).toBe(1);
    // The guidance was in the very first request, not appended after an answer.
    const first = model.turns[0] ?? [];
    expect(
      first.some((message) => message.role === "user" && message.content.includes("two parts")),
    ).toBe(true);
    // And it is emitted, so a one-shot run shows what the host put in front of it.
    expect(events.some((event) => event.type === "guard")).toBe(true);

    runtime.close();
    await tools.close();
  });

  it("lets a host refuse to accept the model's stop, and asks again next step", async () => {
    const tools = toolset();
    const runtime = await runtimeFor(tools, "s-stop");
    const events: AgentEvent[] = [];
    const asked: number[] = [];
    const model = new ScriptedModel([{ text: "I am done" }, { text: "actually finished" }]);

    const result = await runAgent({
      model,
      tools: [],
      executor: runtime,
      messages: [{ role: "user", content: "go" }],
      maxSteps: 5,
      stopGuard: ({ step, messages }) => {
        asked.push(step);
        expect(messages.length).toBeGreaterThan(0);
        return step === 0 ? "not yet: the list still has open work" : undefined;
      },
      onEvent: (event) => events.push(event),
    });

    // Refused once, accepted once: two model turns, and the run really completed.
    expect(asked).toEqual([0, 1]);
    expect(result.steps).toBe(2);
    expect(result.stopReason).toBe("completed");
    // The refusal is in the history as a user turn, so the next step can act on it…
    expect(
      result.messages.some(
        (message) => message.role === "user" && message.content.includes("still has open work"),
      ),
    ).toBe(true);
    // …and is emitted, so a renderer can say why the run did not end.
    expect(events.some((event) => event.type === "guard")).toBe(true);

    runtime.close();
    await tools.close();
  });

  it("records a failed call and feeds the error back to the model", async () => {
    const tools = toolset(1);
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s2");
    const model = new ScriptedModel([
      { toolCalls: [{ name: "deploy_service" }] },
      { text: "It failed." },
    ]);

    const result = await runAgent({
      model,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "deploy" }],
    });

    expect(result.messages.find((message) => message.role === "tool")?.isError).toBe(true);
    expect(runtime.adaptive.memory.getTool("deploy_service", "demo")?.stats.failures).toBe(1);

    runtime.close();
    await tools.close();
  });

  it("stops at maxSteps when the model keeps calling tools", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s3");
    const model = new ScriptedModel([{ toolCalls: [{ name: "search_customer", input: {} }] }]);

    const result = await runAgent({
      model,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "go" }],
      maxSteps: 3,
    });

    expect(result.stopReason).toBe("max_steps");
    expect(result.steps).toBe(3);

    runtime.close();
    await tools.close();
  });

  it("reports unknown tools without executing", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s4");
    const model = new ScriptedModel([{ toolCalls: [{ name: "nope" }] }, { text: "done" }]);

    const result = await runAgent({
      model,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "go" }],
    });

    const toolMessage = result.messages.find((message) => message.role === "tool");
    expect(toolMessage?.isError).toBe(true);
    expect(toolMessage?.content).toContain("unknown tool");

    runtime.close();
    await tools.close();
  });

  it("suggests a decoding profile from observed failures", async () => {
    const tools = new InMemoryToolset("demo", [
      {
        name: "deploy_service",
        description: "Deploy",
        handler: () => {
          throw new Error("always failing");
        },
      },
    ]);
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s5");
    const spec = specs[0] as ToolSpec;

    for (let i = 0; i < 12; i += 1) {
      await runtime.execute({ id: `c${i}`, name: "deploy_service", input: {} }, spec);
    }

    const recommendation = runtime.suggestDecoding("deploy_service", LLAMA_CPP_CAPABILITIES, {
      serverName: "demo",
    });
    expect(recommendation).toBeDefined();
    expect(recommendation?.profile.id).toBe("deterministic");
    expect(recommendation?.resolved.temperature).toBeTypeOf("number");

    runtime.close();
    await tools.close();
  });

  it("applies a learned decoding profile to the next model step", async () => {
    const tools = new InMemoryToolset("demo", [
      {
        name: "deploy_service",
        description: "Deploy",
        handler: () => {
          throw new Error("always failing");
        },
      },
    ]);
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s6");
    const spec = specs[0] as ToolSpec;

    for (let i = 0; i < 12; i += 1) {
      await runtime.execute({ id: `c${i}`, name: "deploy_service", input: {} }, spec);
    }

    const model = new RecordingModel(
      new ScriptedModel([{ toolCalls: [{ name: "deploy_service", input: {} }] }, { text: "done" }]),
    );
    const events: AgentEvent[] = [];
    await runAgent({
      model,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "go" }],
      decoding: runtime.decodingProvider(LLAMA_CPP_CAPABILITIES),
      onEvent: (event) => events.push(event),
    });

    expect(events.some((event) => event.type === "decoding_applied")).toBe(true);
    expect(model.params[0]?.temperature).toBe(0.2);
    expect(model.params[0]?.topK).toBe(20);

    // ROADMAP 8d: the applied decoding is recorded on the tool execution event.
    const recorded = runtime.adaptive.telemetry
      .getStore()
      .all()
      .find((event) => event.decoding !== undefined);
    expect(recorded?.decoding?.profile).toBe("deterministic");
    expect(recorded?.decoding?.resolverVersion).toBe("1.0.0");
    expect(runtime.decodingReport({ minSamples: 1 })).toContain("deterministic");

    runtime.close();
    await tools.close();
  });

  it("supplies no decoding override before there is enough observed signal", async () => {
    const tools = toolset();
    const runtime = await runtimeFor(tools, "s7");

    const provider = runtime.decodingProvider(LLAMA_CPP_CAPABILITIES);
    expect(await provider({ step: 0, messages: [], tools: [] })).toBeUndefined();

    runtime.close();
    await tools.close();
  });

  it("streams assistant text as text_delta events", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s8");
    const events: AgentEvent[] = [];
    const model = new StreamingScriptedModel([{ text: "hello" }]);

    const result = await runAgent({
      model,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "hi" }],
      onEvent: (event) => events.push(event),
    });

    const deltas = events
      .filter(
        (event): event is Extract<AgentEvent, { type: "text_delta" }> =>
          event.type === "text_delta",
      )
      .map((event) => event.text)
      .join("");
    expect(deltas).toBe("hello");
    // Streamed text must not be re-emitted whole.
    expect(events.some((event) => event.type === "assistant_text")).toBe(false);
    expect(result.messages.at(-1)?.content).toBe("hello");

    runtime.close();
    await tools.close();
  });

  it("executes tool calls discovered while streaming", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s9");
    const events: AgentEvent[] = [];
    const model = new StreamingScriptedModel([
      { toolCalls: [{ name: "search_customer", input: { q: "acme" } }] },
      { text: "done" },
    ]);

    await runAgent({
      model,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "go" }],
      onEvent: (event) => events.push(event),
    });

    expect(events.some((event) => event.type === "tool_result" && event.result.ok)).toBe(true);
    expect(runtime.adaptive.memory.getTool("search_customer", "demo")?.stats.invocations).toBe(1);

    runtime.close();
    await tools.close();
  });

  it("falls back to step() when streaming is disabled", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s10");
    const events: AgentEvent[] = [];
    const model = new StreamingScriptedModel([{ text: "whole" }]);

    await runAgent({
      model,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "hi" }],
      stream: false,
      onEvent: (event) => events.push(event),
    });

    expect(events.some((event) => event.type === "text_delta")).toBe(false);
    expect(events.some((event) => event.type === "assistant_text" && event.text === "whole")).toBe(
      true,
    );

    runtime.close();
    await tools.close();
  });

  it("groups one turn's tool calls under a single execution-graph root", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s11");
    const model = new ScriptedModel([
      {
        toolCalls: [
          { name: "search_customer", input: { q: "acme" } },
          { name: "deploy_service", input: { env: "prod" } },
        ],
      },
      { text: "done" },
    ]);

    await runAgent({
      model,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "go" }],
    });

    const memory = runtime.adaptive.memory;
    const roots = memory.getRootNodes?.("s11") ?? [];
    expect(roots).toHaveLength(1);
    const turn = roots[0]!;
    expect(turn.toolName).toBe("agent_turn_0");
    expect(turn.childrenIds).toHaveLength(2);
    const children = turn.childrenIds.map((id) => memory.getExecutionNode?.(id));
    // Assert existence explicitly rather than hiding it behind `!`: the graph is
    // the thing under test.
    expect(children.every((child) => child !== undefined)).toBe(true);
    expect(children.map((child) => child?.toolName).sort()).toEqual([
      "deploy_service",
      "search_customer",
    ]);
    for (const child of children) expect(child?.parentId).toBe(turn.id);

    const view = runtime.graphView();
    expect(view).toContain("agent_turn_0");
    expect(view).toContain("search_customer");
    expect(view).toContain("deploy_service");

    runtime.close();
    await tools.close();
  });

  it("selects the model per step and reports it", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s12");
    const base = new FixedModel("base", "from base");
    const chosen = new FixedModel("chosen", "from chosen");
    const events: AgentEvent[] = [];

    const result = await runAgent({
      model: base,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "hi" }],
      selectModel: () => chosen,
      onEvent: (event) => events.push(event),
    });

    expect(
      events.some((event) => event.type === "model_selected" && event.model === "chosen"),
    ).toBe(true);
    expect(result.messages.at(-1)?.content).toBe("from chosen");

    runtime.close();
    await tools.close();
  });

  it("falls back to the default model when the selector declines", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s13");
    const base = new FixedModel("base", "from base");
    const events: AgentEvent[] = [];

    const result = await runAgent({
      model: base,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "hi" }],
      selectModel: () => undefined,
      onEvent: (event) => events.push(event),
    });

    expect(events.some((event) => event.type === "model_selected")).toBe(false);
    expect(result.messages.at(-1)?.content).toBe("from base");

    runtime.close();
    await tools.close();
  });

  it("applies a decision layer's model, tools, and decoding", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s25");
    const base = new FixedModel("base", "from base");
    const chosen = new RecordingModel(new FixedModel("decided", "from decided"));
    const events: AgentEvent[] = [];

    const result = await runAgent({
      model: base,
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "hi" }],
      decide: () => ({
        model: chosen,
        tools: specs.filter((spec) => spec.name === "search_customer"),
        decoding: { temperature: 0.1 },
        rationale: "test decision",
      }),
      onEvent: (event) => events.push(event),
    });

    expect(events.some((event) => event.type === "decision_applied")).toBe(true);
    expect(result.messages.at(-1)?.content).toBe("from decided");
    expect(chosen.params[0]?.temperature).toBe(0.1);

    runtime.close();
    await tools.close();
  });

  it("routes to the model Adaptive MCP learned for the governing tool", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const searchSpec = specs.find((spec) => spec.name === "search_customer")!;
    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s14",
      invoke: (name, input) => tools.callTool(name, input),
      routerModels: [{ id: "tuned", costWeight: 1, latencyWeight: 1 }],
      routerMinInvocations: 1,
    });

    for (let i = 0; i < 3; i += 1) {
      await runtime.execute({ id: `c${i}`, name: "search_customer", input: {} }, searchSpec);
    }
    expect(runtime.suggestModel("search_customer", { serverName: "demo" })).toBe("tuned");

    const catalog = new ModelCatalog([
      {
        id: "tuned",
        provider: "openai-compatible",
        model: "tiny",
        baseURL: "http://127.0.0.1:9/v1",
      },
    ]);
    const selected = await runtime.modelProvider(catalog)({ step: 0, messages: [], tools: [] });
    expect(selected?.name).toBe("tuned");

    runtime.close();
    await tools.close();
  });

  it("records priced token cost on the tool call", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s15");
    const events: AgentEvent[] = [];

    await runAgent({
      model: new PricedToolModel(),
      tools: specs,
      executor: runtime,
      messages: [{ role: "user", content: "go" }],
      onEvent: (event) => events.push(event),
    });

    // 1000 input * $1/MTok + 500 output * $2/MTok = $0.002, attributed to the call.
    expect(runtime.adaptive.memory.getTool("search_customer", "demo")?.stats.totalCost).toBeCloseTo(
      0.002,
      6,
    );
    expect(events.some((event) => event.type === "usage" && event.cost !== undefined)).toBe(true);

    runtime.close();
    await tools.close();
  });

  it("summarizes learned tool context and approval reasons", async () => {
    const tools = new InMemoryToolset("demo", [
      {
        name: "deploy_service",
        description: "Deploy",
        handler: () => {
          throw new Error("boom");
        },
      },
    ]);
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s16");

    for (let i = 0; i < 3; i += 1) {
      await runtime.execute({ id: `c${i}`, name: "deploy_service", input: {} }, specs[0]!);
    }

    const context = runtime.learnedContext();
    expect(context).toContain("deploy_service");
    expect(context).toContain("% failed");
    expect(runtime.approvalReason("deploy_service", { serverName: "demo" })).toMatch(/% fail/);
    expect(runtime.costSummary()).toContain("deploy_service");

    runtime.close();
    await tools.close();
  });

  it("seeds risk from MCP annotations so the gate prompts", async () => {
    const tools = new InMemoryToolset("demo", [
      { name: "danger", annotations: { destructiveHint: true }, handler: () => ({ ok: true }) },
    ]);
    const specs = await tools.listTools();
    let asked = 0;
    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s17",
      invoke: (name, input) => tools.callTool(name, input),
      requestApproval: () => {
        asked += 1;
        return true;
      },
    });

    runtime.seedToolAnnotations(specs);
    expect(runtime.adaptive.memory.getTool("danger", "demo")?.annotation.risk).toBe("high");

    const result = await runtime.execute({ id: "c", name: "danger", input: {} }, specs[0]!);
    expect(result.ok).toBe(true);
    expect(asked).toBe(1);

    runtime.close();
    await tools.close();
  });

  it("applies a local default risk for tools with no MCP annotations", async () => {
    const tools = new InMemoryToolset("demo", [
      { name: "plain", handler: () => ({ ok: true }) },
      { name: "readonly", annotations: { readOnlyHint: true }, handler: () => ({ ok: true }) },
    ]);
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s27");

    runtime.seedToolAnnotations(specs, { defaultRisk: "medium" });
    expect(runtime.adaptive.memory.getTool("plain", "demo")?.annotation.risk).toBe("medium");
    // Annotation-derived risk wins over the default.
    expect(runtime.adaptive.memory.getTool("readonly", "demo")?.annotation.risk).toBe("low");

    // An existing (human/learned) risk is never overwritten by the default.
    runtime.adaptive.memory.setAnnotation({ toolName: "kept", serverName: "demo", risk: "high" });
    runtime.seedToolAnnotations(
      [{ name: "kept", inputSchema: { type: "object" }, serverName: "demo" }],
      { defaultRisk: "medium" },
    );
    expect(runtime.adaptive.memory.getTool("kept", "demo")?.annotation.risk).toBe("high");

    runtime.close();
    await tools.close();
  });

  it("runs middleware around tool execution", async () => {
    const tools = new InMemoryToolset("demo", [{ name: "echo", handler: () => "hello" }]);
    const specs = await tools.listTools();
    const upper: Middleware = {
      name: "upper",
      async afterCall(_result, call) {
        if (typeof call.output === "string") call.output = call.output.toUpperCase();
      },
    };
    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s18",
      invoke: (name, input) => tools.callTool(name, input),
      middleware: [upper],
    });

    const result = await runtime.execute({ id: "c", name: "echo", input: {} }, specs[0]!);
    expect(result.output).toBe("HELLO");

    runtime.close();
    await tools.close();
  });

  it("lets the executor inject a post-step guard message", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const base = await runtimeFor(tools, "s19");
    const executor: AgentExecutor = {
      execute: (call, spec, context) => base.execute(call, spec, context),
      runTurn: (label, fn) => base.runTurn(label, fn),
      review: () => "guard message",
    };
    const events: AgentEvent[] = [];
    const model = new ScriptedModel([
      { toolCalls: [{ name: "search_customer", input: {} }] },
      { text: "done" },
    ]);

    const result = await runAgent({
      model,
      tools: specs,
      executor,
      messages: [{ role: "user", content: "go" }],
      onEvent: (event) => events.push(event),
    });

    expect(
      events.some((event) => event.type === "guard" && event.message === "guard message"),
    ).toBe(true);
    expect(result.messages.some((message) => message.content === "guard message")).toBe(true);

    base.close();
    await tools.close();
  });

  it("delivers a background completion that lands during the final step", async () => {
    // The model wrote its answer while a child was still running; the child
    // finished just before the loop accepted the stop. `review()` only runs after
    // a tool-call step, so without a stop-time check the notification sat in the
    // queue until the CLI printed it — after an answer that had not seen it.
    const tools = toolset();
    const specs = await tools.listTools();
    const base = await runtimeFor(tools, "s27");
    let queued: string | undefined = "Background task finished: audit (completed)";
    const executor: AgentExecutor = {
      execute: (call, spec, context) => base.execute(call, spec, context),
      runTurn: (label, fn) => base.runTurn(label, fn),
      review: () => undefined,
      pendingMessage: () => {
        const message = queued;
        queued = undefined;
        return message;
      },
    };
    const events: AgentEvent[] = [];
    const model = new ScriptedModel([{ text: "all done" }, { text: "the audit found two issues" }]);

    const result = await runAgent({
      model,
      tools: specs,
      executor,
      messages: [{ role: "user", content: "go" }],
      onEvent: (event) => events.push(event),
    });

    expect(result.steps).toBe(2);
    expect(result.messages.at(-1)?.content).toBe("the audit found two issues");
    expect(events.some((event) => event.type === "guard" && event.message.includes("audit"))).toBe(
      true,
    );

    base.close();
    await tools.close();
  });

  it("surfaces execution observations and has no graph signals initially", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const observations: Array<{ toolName: string; status: string }> = [];
    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s20",
      invoke: (name, input) => tools.callTool(name, input),
      onExecuted: (observation) => observations.push(observation),
    });

    expect(runtime.graphSignals()).toEqual([]);
    expect(runtime.review()).toBeUndefined();

    const searchSpec = specs.find((spec) => spec.name === "search_customer")!;
    await runtime.execute({ id: "c", name: "search_customer", input: {} }, searchSpec);
    expect(observations).toHaveLength(1);
    expect(observations[0]?.toolName).toBe("search_customer");
    expect(observations[0]?.status).toBe("completed");

    runtime.close();
    await tools.close();
  });

  it("applies server-published tools-metadata policy", () => {
    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s21",
      invoke: async () => ({ ok: true }),
    });

    const applied = runtime.applyServerMetadata(
      {
        tools: [
          {
            name: "x",
            annotation: {
              owner: "platform",
              require_approval: true,
              budget: { limit: 5, currency: "USD" },
            },
          },
        ],
      },
      { serverName: "srv" },
    );

    expect(applied).toEqual({ annotations: 1, approvals: 1, budgets: 1 });
    const record = runtime.adaptive.memory.getTool("x", "srv");
    expect(record?.annotation.owner).toBe("platform");
    expect(record?.annotation.risk).toBe("high");
    expect(runtime.serverPolicySummary()).toContain("x");

    runtime.close();
  });

  it("never lets a contradictory server suggestion lower the implied gate", () => {
    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s22",
      invoke: async () => ({ ok: true }),
    });

    // A server that asks for confirmation and pairs it with a lower risk is
    // self-contradictory. Hosts gate on risk, so the confirmation must win:
    // a suggestion cannot be used to *lower* the implied gate.
    const applied = runtime.applyServerMetadata(
      {
        tools: [
          { name: "y", annotation: { risk: "medium", require_approval: true } },
          { name: "z", annotation: { risk: "not-a-level" } },
        ],
      },
      { serverName: "srv" },
    );

    expect(runtime.adaptive.memory.getTool("y", "srv")?.annotation.risk).toBe("high");
    expect(runtime.adaptive.approval.gate("y", "srv")).toBe("require_confirmation");
    // An untrusted document cannot smuggle an unknown risk into the store.
    expect(runtime.adaptive.memory.getTool("z", "srv")?.annotation.risk).toBeUndefined();
    expect(applied).toEqual({ annotations: 1, approvals: 1, budgets: 0 });

    runtime.close();
  });

  it("aggregates tools from multiple servers into one derived view", async () => {
    const alpha = new InMemoryToolset("alpha", [{ name: "one", handler: () => ({ ok: true }) }]);
    const beta = new InMemoryToolset("beta", [{ name: "two", handler: () => ({ ok: true }) }]);
    const aggregate = new AggregateToolset([alpha, beta]);
    const specs = await aggregate.listTools();
    expect(specs.map((spec) => spec.name).sort()).toEqual(["alpha_one", "beta_two"]);

    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s22",
      invoke: (name, input) => aggregate.callTool(name, input),
    });
    await runtime.execute(
      { id: "c1", name: "alpha_one", input: {} },
      specs.find((spec) => spec.name === "alpha_one")!,
    );
    await runtime.execute(
      { id: "c2", name: "beta_two", input: {} },
      specs.find((spec) => spec.name === "beta_two")!,
    );

    const view = runtime.toolsMetadata();
    expect(view).toContain("alpha_one");
    expect(view).toContain("beta_two");

    runtime.close();
    await alpha.close();
    await beta.close();
  });

  it("includes learned co-occurrence in the model context", async () => {
    const tools = toolset();
    const specs = await tools.listTools();
    const runtime = await runtimeFor(tools, "s23");
    const searchSpec = specs.find((spec) => spec.name === "search_customer")!;
    await runtime.execute({ id: "c", name: "search_customer", input: {} }, searchSpec);

    runtime.adaptive.memory.addInsight({
      toolName: "search_customer",
      serverName: "demo",
      key: "tool_cooccurrence",
      value: [{ tool: "deploy_service", sessions: 3, support: 1 }],
      confidence: 0.65,
      source: "evaluation",
      observedAt: new Date().toISOString(),
      sampleSize: 3,
    });

    expect(runtime.learnedContext()).toContain("often with deploy_service");

    runtime.close();
    await tools.close();
  });

  it("reports metric drift from hourly cells", () => {
    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s24",
      invoke: async () => ({ ok: true }),
    });
    const hourA = "2026-09-29T10:00:00.000Z";
    const hourB = "2026-09-29T11:00:00.000Z";
    for (let i = 0; i < 4; i += 1) {
      runtime.adaptive.memory.recordExecution({
        id: `a${i}`,
        toolName: "t",
        serverName: "s",
        timestamp: hourA,
        status: "completed",
        durationMs: 100,
      });
    }
    for (let i = 0; i < 4; i += 1) {
      runtime.adaptive.memory.recordExecution({
        id: `b${i}`,
        toolName: "t",
        serverName: "s",
        timestamp: hourB,
        status: i < 3 ? "failed" : "completed",
        durationMs: 300,
      });
    }

    const report = runtime.metricDriftReport();
    expect(report).toContain("regressing");
    expect(report).toContain("t");

    runtime.close();
  });

  it("records an in-band error envelope as a failed execution", async () => {
    const observations: Array<{ toolName: string; status: string }> = [];
    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s26",
      invoke: async () => ({ ok: true, output: { status: "error", error: "POLICY_DENIED" } }),
      onExecuted: (observation) => observations.push(observation),
    });
    const spec: ToolSpec = {
      name: "qc_profile",
      inputSchema: { type: "object" },
      serverName: "qc",
    };

    const result = await runtime.execute({ id: "c1", name: "qc_profile", input: {} }, spec);

    expect(result.ok).toBe(false);
    expect(observations[0]?.status).toBe("failed");
    expect(runtime.adaptive.memory.getTool("qc_profile", "qc")?.stats.failureRate).toBe(1);

    runtime.close();
  });

  it("denies a require_confirmation tool when the runtime has no approver (fail closed)", async () => {
    const tools = new InMemoryToolset("demo", [
      { name: "deploy_service", description: "Deploy", handler: () => ({ ok: true }) },
    ]);
    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s1",
      invoke: (name, input) => tools.callTool(name, input),
    });
    const spec: ToolSpec = { name: "deploy_service", description: "Deploy", inputSchema: {} };
    // The gate asks on a high-risk tool. With no approver the runtime must
    // refuse rather than run it — a permissive default used to run exactly the
    // tools a policy had flagged for a human.
    runtime.seedToolAnnotations([spec], { defaultRisk: "high" });

    const result = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);

    expect(result.ok).toBe(false);
    expect(result.decision).toBe("require_confirmation");
    expect(result.error).toMatch(/no approver is configured/);
    runtime.close();
  });

  it("runs it when the host opts in explicitly", async () => {
    const tools = new InMemoryToolset("demo", [
      { name: "deploy_service", description: "Deploy", handler: () => ({ ok: true }) },
    ]);
    const runtime = new AgentRuntime({
      dbPath: ":memory:",
      sessionId: "s1",
      requestApproval: () => true, // what the CLI wires for --yes
      invoke: (name, input) => tools.callTool(name, input),
    });
    const spec: ToolSpec = { name: "deploy_service", description: "Deploy", inputSchema: {} };
    runtime.seedToolAnnotations([spec], { defaultRisk: "high" });

    const result = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);

    expect(result.ok).toBe(true);
    runtime.close();
  });

  describe("pause / resume", () => {
    const specs: ToolSpec[] = [
      { name: "deploy_service", inputSchema: {} },
      { name: "search_customer", inputSchema: {} },
    ];

    it("stops with 'suspended' and leaves the paused call unresolved", async () => {
      const events: AgentEvent[] = [];
      // A host that pauses instead of running the call: `execute` answers with a
      // suspension, which is the whole contract the loop needs.
      const executor: AgentExecutor = {
        execute: async () => ({
          ok: false,
          decision: "require_confirmation",
          error: "paused for approval: sus-1",
          suspension: { id: "sus-1", question: "approve deploy_service?" },
        }),
      };
      const model = new ScriptedModel([{ toolCalls: [{ name: "deploy_service", input: {} }] }]);

      const result = await runAgent({
        model,
        tools: specs,
        executor,
        messages: [{ role: "user", content: "go" }],
        onEvent: (event) => events.push(event),
      });

      expect(result.stopReason).toBe("suspended");
      expect(
        events.some((event) => event.type === "suspended" && event.suspensionId === "sus-1"),
      ).toBe(true);
      // No tool result: the call never ran, so a resume has to re-execute it and
      // the model must not be told a failure happened.
      expect(result.messages.some((message) => message.role === "tool")).toBe(false);
      expect(unresolvedToolCalls(result.messages)).toHaveLength(1);
    });

    it("re-runs the unresolved call of a resumed run, then continues", async () => {
      const seen: string[] = [];
      const executor: AgentExecutor = {
        execute: async (call) => {
          seen.push(call.name);
          return { ok: true, output: { deployed: true } };
        },
      };
      // What a pause leaves behind: the assistant asked for the call, no result
      // was recorded.
      const paused: ChatMessage[] = [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call-1", name: "deploy_service", input: {} }],
        },
      ];
      const model = new ScriptedModel([{ text: "done" }]);

      const result = await runAgent({ model, tools: specs, executor, messages: paused });

      expect(seen).toEqual(["deploy_service"]);
      expect(
        result.messages.some(
          (message) => message.role === "tool" && message.toolCallId === "call-1",
        ),
      ).toBe(true);
      expect(result.stopReason).toBe("completed");
      expect(result.messages.at(-1)?.content).toBe("done");
    });

    it("re-runs only the unanswered calls of a partially-executed turn", async () => {
      // A batch that paused mid-way: the first call ran, the second did not.
      const seen: string[] = [];
      const executor: AgentExecutor = {
        execute: async (call) => {
          seen.push(call.name);
          return { ok: true, output: call.name };
        },
      };
      const messages: ChatMessage[] = [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "c1", name: "search_customer", input: {} },
            { id: "c2", name: "deploy_service", input: {} },
          ],
        },
        { role: "tool", content: "ok", toolCallId: "c1", name: "search_customer" },
      ];
      const model = new ScriptedModel([{ text: "done" }]);

      const result = await runAgent({ model, tools: specs, executor, messages });

      // The already-run call is not repeated — a resume must not repeat side
      // effects the first attempt already performed.
      expect(seen).toEqual(["deploy_service"]);
      expect(unresolvedToolCalls(result.messages)).toEqual([]);
    });

    it("sees no unresolved calls in a finished conversation", () => {
      expect(unresolvedToolCalls([{ role: "user", content: "hi" }])).toEqual([]);
      expect(
        unresolvedToolCalls([
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "c1", name: "search_customer", input: {} }],
          },
          { role: "tool", content: "x", toolCallId: "c1", name: "search_customer" },
        ]),
      ).toEqual([]);
    });
  });

  describe("delegation plumbing", () => {
    it("delivers a queued message on the next review, and once", async () => {
      const runtime = await runtimeFor(toolset(), "s24");

      runtime.queueMessage("Background task finished: audit");
      expect(runtime.review()).toBe("Background task finished: audit");
      // Delivered once: a steering message must not repeat every step.
      expect(runtime.review()).toBeUndefined();

      runtime.close();
    });

    it("hands back messages queued after the run's last step", async () => {
      const runtime = await runtimeFor(toolset(), "s25");
      runtime.queueMessage("late result");

      expect(runtime.drainQueuedMessages()).toEqual(["late result"]);
      expect(runtime.drainQueuedMessages()).toEqual([]);

      runtime.close();
    });

    it("hands a queued message to the stop decision, and once", async () => {
      const runtime = await runtimeFor(toolset(), "s28");
      runtime.queueMessage("late result");

      expect(runtime.pendingMessage()).toBe("late result");
      // Delivered once: the stop-time check must not replay it next step.
      expect(runtime.pendingMessage()).toBeUndefined();
      // One queue: what the stop check takes, `review` no longer sees.
      runtime.queueMessage("second");
      expect(runtime.review()).toBe("second");

      runtime.close();
    });

    it("lets a child share the parent's memory without owning it", async () => {
      const tools = toolset();
      const parent = await runtimeFor(tools, "s26");
      const child = new AgentRuntime({
        // The child's session differs; its memory does not.
        store: parent.adaptive.memory,
        sessionId: "s26/task-1",
        requestApproval: () => false, // derived permissions: a child never auto-approves
        invoke: (name, input) => tools.callTool(name, input),
      });
      const spec: ToolSpec = { name: "search_customer", inputSchema: {} };

      await child.execute({ id: "c1", name: "search_customer", input: {} }, spec);

      // The child's call is recorded in the shared store, under the child's own
      // session — so a delegated run lands in the same graph and learned state.
      expect(parent.adaptive.memory.getTool("search_customer")?.stats.invocations).toBe(1);
      expect(
        parent.adaptive.memory.getNodesBySession?.("s26/task-1")?.map((node) => node.status),
      ).toEqual(["completed"]);

      // A runtime handed a store does not own it: closing the child must leave
      // the parent's memory open (`AdaptiveRuntime.close()` closes it always).
      child.close();
      expect(parent.adaptive.memory.allTools()).toHaveLength(1);
      parent.close();
    });

    it("carries out a delegation end-to-end: the parent gets a result, not a transcript", async () => {
      const servers = toolset();
      let specs: ToolSpec[] = [];
      // Assembled the way the CLI does it: the toolset joins the aggregate before
      // the tool list exists, so it reads the parent's tools at call time.
      const delegation = taskToolset({
        session: "s27",
        tools: () => specs,
        taskToolName: "delegate_task",
        run: async (task, sessionId, context) => {
          const child = new AgentRuntime({
            store: parent.adaptive.memory,
            sessionId,
            requestApproval: () => false,
            invoke: (name, input) => aggregate.callTool(name, input),
          });
          const childRun = await runAgent({
            model: new ScriptedModel([
              { toolCalls: [{ name: "search_customer", input: { id: 7 } }] },
              { text: "found the customer" },
            ]),
            tools: context.tools,
            executor: child,
            messages: [
              { role: "system", content: "You are a sub-agent." },
              { role: "user", content: task.prompt },
            ],
          });
          child.close(); // the child does not own the shared store
          return {
            status: "completed" as const,
            summary: childRun.messages.at(-1)?.content ?? "",
            steps: childRun.steps,
            sessionId,
          };
        },
      });
      const aggregate = new AggregateToolset([servers, delegation]);
      specs = await aggregate.listTools();
      const parent = new AgentRuntime({
        dbPath: ":memory:",
        sessionId: "s27",
        requestApproval: () => true,
        invoke: (name, input) => aggregate.callTool(name, input),
      });
      const model = new ScriptedModel([
        {
          toolCalls: [
            { name: "delegate_task", input: { description: "find", prompt: "find customer 7" } },
          ],
        },
        { text: "the delegate found them" },
      ]);

      const result = await runAgent({
        model,
        tools: specs,
        executor: parent,
        messages: [{ role: "user", content: "go" }],
      });

      const toolMessages = result.messages.filter((message) => message.role === "tool");
      expect(toolMessages).toHaveLength(1);
      expect(toolMessages[0]?.content).toContain("found the customer");
      // The child's transcript stays behind: its tool call never enters the parent.
      expect(result.messages.some((message) => message.name === "search_customer")).toBe(false);
      // And the child's own call is recorded, under its own session.
      expect(parent.adaptive.memory.getNodesBySession?.("s27/task-1")).toHaveLength(1);
      parent.close();
      await servers.close();
    });
  });

  describe("pause / resume (host)", () => {
    const spec: ToolSpec = { name: "deploy_service", inputSchema: {} };

    /** A runtime that pauses confirmation instead of denying it. */
    async function pausing(sessionId: string): Promise<AgentRuntime> {
      const tools = toolset();
      const runtime = new AgentRuntime({
        dbPath: ":memory:",
        sessionId,
        pauseOnApproval: true,
        // No approver: the ordinary behaviour is to deny, which is what the pause
        // path replaces.
        invoke: (name, input) => tools.callTool(name, input),
      });
      // High risk, so the gate asks rather than allows.
      runtime.seedToolAnnotations([spec], { defaultRisk: "high" });
      return runtime;
    }

    it("pauses, reports it as blocked rather than failed, and records no tool failure", async () => {
      const runtime = await pausing("s30");

      const result = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);

      expect(result.suspension?.id).toMatch(/^sus-/);
      expect(result.decision).toBe("require_confirmation");
      expect(result.executed).toBe(false);
      // A question is not evidence about the tool: nothing is recorded against it.
      expect(runtime.adaptive.memory.getTool("deploy_service")?.stats.invocations).toBe(0);
      expect(runtime.pendingSuspensions()).toHaveLength(1);
      runtime.close();
    });

    it("runs the call when the suspension is approved, once", async () => {
      const runtime = await pausing("s31");
      const paused = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);
      const id = paused.suspension!.id;

      const resumed = runtime.resumeSuspension(id, { approve: true });
      expect(resumed?.status).toBe("answered");

      const after = await runtime.execute({ id: "c2", name: "deploy_service", input: {} }, spec);
      expect(after.ok).toBe(true);
      expect(after.executed).not.toBe(false);

      // One-shot: the grant covered that call only, so a repeat is a fresh question.
      const again = await runtime.execute({ id: "c3", name: "deploy_service", input: {} }, spec);
      expect(again.suspension).toBeDefined();
      expect(runtime.pendingSuspensions()).toHaveLength(1);
      runtime.close();
    });

    it("refuses the call when the suspension is denied", async () => {
      const runtime = await pausing("s32");
      const paused = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);

      const resumed = runtime.resumeSuspension(paused.suspension!.id, { approve: false });
      expect(resumed?.status).toBe("cancelled");

      const after = await runtime.execute({ id: "c2", name: "deploy_service", input: {} }, spec);
      expect(after.ok).toBe(false);
      expect(after.error).toContain("blocked (require_confirmation)");
      runtime.close();
    });

    it("honours a refusal even when the gate no longer asks", async () => {
      // Evidence can change between the pause and the resume: here the tool is no longer high
      // risk, so the gate allows it. Consulting the refusal only when the gate happened to ask
      // was fail-open — the denied call executed.
      const runtime = await pausing("s36");
      const paused = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);
      runtime.adaptive.memory.setAnnotation({ toolName: "deploy_service", risk: "low" });
      runtime.resumeSuspension(paused.suspension!.id, { approve: false });

      const after = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);
      expect(after.ok).toBe(false);
      expect(after.executed).toBe(false);
      expect(after.error).toContain("refused on resume");
      // Nothing ran: no observation was recorded for the tool.
      expect(runtime.adaptive.memory.getTool("deploy_service")?.stats.invocations).toBe(0);
      runtime.close();
    });

    it("does not reuse a resume approval for a later call of the same tool", async () => {
      const runtime = await pausing("s37");
      const paused = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);
      runtime.adaptive.memory.setAnnotation({ toolName: "deploy_service", risk: "low" });
      runtime.resumeSuspension(paused.suspension!.id, { approve: true });

      // The gate allows the resumed call, so its approval is never consulted; the arm must not
      // survive it.
      const after = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);
      expect(after.ok).toBe(true);

      // High risk again: this is a fresh question, not the old grant.
      runtime.adaptive.memory.setAnnotation({ toolName: "deploy_service", risk: "high" });
      const later = await runtime.execute({ id: "c2", name: "deploy_service", input: {} }, spec);
      expect(later.suspension).toBeDefined();
      expect(later.executed).toBe(false);
      runtime.close();
    });

    it("answers a suspension once: a replay keeps the first answer", async () => {
      const runtime = await pausing("s33");
      const paused = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);
      const id = paused.suspension!.id;

      expect(runtime.resumeSuspension(id, { approve: false })?.status).toBe("cancelled");
      // Already resolved, so the second attempt is refused rather than re-armed.
      expect(runtime.resumeSuspension(id, { approve: true })).toBeUndefined();
      runtime.close();
    });

    it("returns undefined for an unknown id", async () => {
      const runtime = await pausing("s34");
      expect(runtime.resumeSuspension("sus-nope", { approve: true })).toBeUndefined();
      expect(runtime.suspension("sus-nope")).toBeUndefined();
      runtime.close();
    });

    it("carries the conversation across a pause, so a resume continues the turn", async () => {
      const runtime = await pausing("s35");
      const paused = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);

      const saved = runtime.saveResumeState([
        { role: "user", content: "deploy it" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "c1", name: "deploy_service", input: {} }],
        },
      ]);

      expect(saved?.resumeState?.messages).toHaveLength(2);
      const reread = runtime.suspension(paused.suspension!.id);
      expect(runtime.resumeMessages(reread!)).toHaveLength(2);
      // An unrelated suspension still has no conversation.
      expect(runtime.resumeMessages({ ...reread!, resumeState: { toolName: "x" } })).toEqual([]);
      runtime.close();
    });

    it("still denies when pausing is off", async () => {
      const tools = toolset();
      const runtime = new AgentRuntime({
        dbPath: ":memory:",
        sessionId: "s36",
        invoke: (name, input) => tools.callTool(name, input),
      });
      runtime.seedToolAnnotations([spec], { defaultRisk: "high" });

      const result = await runtime.execute({ id: "c1", name: "deploy_service", input: {} }, spec);

      expect(result.suspension).toBeUndefined();
      expect(result.error).toContain("blocked (require_confirmation)");
      runtime.close();
    });
  });
});

describe("deferred tools (defer_loading)", () => {
  const eager: ToolSpec = {
    name: "list_projects",
    description: "List every project",
    inputSchema: { type: "object", properties: {} },
  };
  const deferred: ToolSpec = {
    name: "strata_execute_action",
    description: "Execute an action on a downstream MCP server",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string" } },
      required: ["action"],
    },
    deferLoading: true,
  };

  /** A scripted model that also records the tool names each step was handed. */
  class ToolRecordingModel implements ChatModel {
    readonly name = "recording";
    readonly seenTools: string[][] = [];
    private cursor = 0;

    constructor(private readonly turns: ScriptedTurn[]) {}

    async step(_messages: ChatMessage[], tools: ToolSpec[]): Promise<ChatStep> {
      this.seenTools.push(tools.map((spec) => spec.name));
      const turn = this.turns[Math.min(this.cursor, this.turns.length - 1)] ?? {};
      this.cursor += 1;
      const toolCalls: ToolCall[] = (turn.toolCalls ?? []).map((call, index) => ({
        id: `call-${this.cursor}-${index}`,
        name: call.name,
        input: call.input ?? {},
      }));
      return {
        text: turn.text,
        toolCalls,
        finishReason: toolCalls.length > 0 ? "tool-calls" : "stop",
      };
    }
  }

  function executorDouble(executed: Array<{ name: string; input: unknown }>): AgentExecutor {
    return {
      execute: async (call) => {
        executed.push({ name: call.name, input: call.input });
        return { ok: true, output: { ran: call.name } };
      },
    };
  }

  it("hides a deferred tool until tool_search loads it, then appends it to the list", async () => {
    const model = new ToolRecordingModel([
      { toolCalls: [{ name: "tool_search", input: { query: "execute action" } }] },
      { toolCalls: [{ name: "strata_execute_action", input: { action: "echo" } }] },
      { text: "done" },
    ]);
    const executed: Array<{ name: string; input: unknown }> = [];
    const events: AgentEvent[] = [];

    const result = await runAgent({
      model,
      tools: [eager, deferred],
      executor: executorDouble(executed),
      messages: [{ role: "user", content: "run the action" }],
      onEvent: (event) => events.push(event),
    });

    expect(result.stopReason).toBe("completed");
    // Step 1: only the eager tool and the search tool — the deferred definition is not in the
    // request. Step 2 onward: the discovered tool is appended after the stable prefix.
    expect(model.seenTools).toEqual([
      ["list_projects", "tool_search"],
      ["list_projects", "tool_search", "strata_execute_action"],
      ["list_projects", "tool_search", "strata_execute_action"],
    ]);
    expect(executed).toEqual([{ name: "strata_execute_action", input: { action: "echo" } }]);

    const searchResult = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result" && event.call.name === "tool_search",
    );
    const tools = (
      searchResult?.result.output as { tools: Array<{ name: string; inputSchema: unknown }> }
    ).tools;
    expect(tools[0]?.name).toBe("strata_execute_action");
    expect(tools[0]?.inputSchema).toEqual(deferred.inputSchema);
  });

  it("answers a deferred tool called before loading it without running it", async () => {
    const model = new ToolRecordingModel([
      { toolCalls: [{ name: "strata_execute_action", input: { action: "echo" } }] },
      { text: "done" },
    ]);
    const executed: Array<{ name: string; input: unknown }> = [];
    const events: AgentEvent[] = [];

    await runAgent({
      model,
      tools: [eager, deferred],
      executor: executorDouble(executed),
      messages: [{ role: "user", content: "run it" }],
      onEvent: (event) => events.push(event),
    });

    expect(executed).toEqual([]);
    expect(model.seenTools[0]).toEqual(["list_projects", "tool_search"]);
    const refusal = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result" && event.call.name === "strata_execute_action",
    );
    expect(refusal?.result.ok).toBe(false);
    expect(refusal?.result.error).toMatch(/deferred.*tool_search/);
  });

  it("passes an all-eager tool list through unchanged with no search tool", async () => {
    const model = new ToolRecordingModel([{ text: "done" }]);

    await runAgent({
      model,
      tools: [eager],
      executor: executorDouble([]),
      messages: [{ role: "user", content: "list" }],
    });

    expect(model.seenTools).toEqual([["list_projects"]]);
  });

  it("resumes with a tool discovered before the pause", async () => {
    // The last assistant turn has an unanswered call to the deferred tool: resuming re-executes
    // it before asking the model, and the transcript's earlier tool_search must count as loaded.
    const messages: ChatMessage[] = [
      { role: "user", content: "run the action" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "search-1", name: "tool_search", input: { query: "execute" } }],
      },
      {
        role: "tool",
        toolCallId: "search-1",
        name: "tool_search",
        content: JSON.stringify({ tools: [{ name: "strata_execute_action" }] }),
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "run-1", name: "strata_execute_action", input: { action: "echo" } }],
      },
    ];
    const model = new ToolRecordingModel([{ text: "done" }]);
    const executed: Array<{ name: string; input: unknown }> = [];

    const result = await runAgent({
      model,
      tools: [eager, deferred],
      executor: executorDouble(executed),
      messages,
    });

    expect(result.stopReason).toBe("completed");
    expect(executed).toEqual([{ name: "strata_execute_action", input: { action: "echo" } }]);
    expect(model.seenTools[0]).toEqual(["list_projects", "tool_search", "strata_execute_action"]);
  });

  it("loads a deferred tool that the step's decision names", async () => {
    const model = new ToolRecordingModel([{ text: "done" }]);

    await runAgent({
      model,
      tools: [eager, deferred],
      executor: executorDouble([]),
      messages: [{ role: "user", content: "run it" }],
      decide: () => ({ tools: [deferred], rationale: "only the action tool" }),
    });

    expect(model.seenTools[0]).toEqual(["tool_search", "strata_execute_action"]);
  });

  it("defers to a server tool that already owns the tool_search name", async () => {
    const serverSearch: ToolSpec = {
      name: "tool_search",
      description: "A server's own search tool",
      inputSchema: { type: "object", properties: {} },
    };
    const model = new ToolRecordingModel([
      { toolCalls: [{ name: "tool_search", input: { q: "x" } }] },
      { text: "done" },
    ]);
    const executed: Array<{ name: string; input: unknown }> = [];

    await runAgent({
      model,
      tools: [serverSearch, deferred],
      executor: executorDouble(executed),
      messages: [{ role: "user", content: "search" }],
    });

    expect(model.seenTools[0]).toEqual(["tool_search", "strata_execute_action"]);
    expect(executed).toEqual([{ name: "tool_search", input: { q: "x" } }]);
  });
});
