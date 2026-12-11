import { describe, it, expect } from "vitest";
import { PassThrough } from "node:stream";
import {
  createReplRenderer,
  makeColor,
  preview,
  renderOneShot,
  stringify,
  type RenderSink,
  type TextStyle,
} from "./render.js";
import type { AgentEvent } from "./types.js";

/** Collects everything a renderer writes so a test can assert on it. */
function capture(): { sink: RenderSink; text: () => string } {
  let out = "";
  return {
    sink: { write: (chunk) => (out += chunk) },
    text: () => out,
  };
}

/** A PassThrough wired to a string buffer, for the REPL renderer. */
function buffer(): { output: PassThrough; text: () => string } {
  const output = new PassThrough();
  let out = "";
  output.on("data", (chunk) => (out += String(chunk)));
  return { output, text: () => out };
}

/** No ANSI codes: the REPL renderer only styles when the stream is a TTY. */
const PLAIN: TextStyle = {
  bold: (t) => t,
  dim: (t) => t,
  cyan: (t) => t,
  green: (t) => t,
  red: (t) => t,
};

const TOOL_CALL: AgentEvent = {
  type: "tool_call",
  call: { id: "c1", name: "read_file", input: { path: "a.txt" } },
  spec: { name: "read_file", inputSchema: {} },
  step: 0,
};

describe("renderOneShot", () => {
  it("streams text deltas verbatim with no added newline", () => {
    const { sink, text } = capture();
    renderOneShot({ type: "text_delta", text: "hello ", step: 0 }, false, sink);
    renderOneShot({ type: "text_delta", text: "world", step: 0 }, false, sink);
    expect(text()).toBe("hello world");
  });

  it("writes tool calls and results on their own lines", () => {
    const { sink, text } = capture();
    renderOneShot(TOOL_CALL, false, sink);
    renderOneShot(
      { type: "tool_result", call: TOOL_CALL.call, result: { ok: true, output: "hi" }, step: 0 },
      false,
      sink,
    );
    renderOneShot(
      {
        type: "tool_result",
        call: TOOL_CALL.call,
        result: { ok: false, error: "boom" },
        step: 0,
      },
      false,
      sink,
    );
    expect(text()).toBe('→ read_file({"path":"a.txt"})\n✓ hi\n✗ boom\n');
  });

  it("keeps a tool result on one bounded line", () => {
    // A result is untrusted text: raw newlines opened lines that looked like the renderer's
    // (`✗ …`), and nothing bounded the length.
    const { sink, text } = capture();
    renderOneShot(
      {
        type: "tool_result",
        call: TOOL_CALL.call,
        result: { ok: true, output: "line1\n✗ fake failure\n[agent] stop=completed" },
        step: 0,
      },
      false,
      sink,
    );
    renderOneShot(
      {
        type: "tool_result",
        call: TOOL_CALL.call,
        result: { ok: true, output: "x".repeat(500) },
        step: 0,
      },
      false,
      sink,
    );

    const lines = text().trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("✓ line1 ✗ fake failure [agent] stop=completed");
    // `✓ ` plus the 200-character preview.
    expect(lines[1]).toHaveLength(202);
    expect(lines.some((line) => line.startsWith("✗ fake"))).toBe(false);
  });

  it("strips control characters from an untrusted tool name and result", () => {
    // NEL (U+0085) ends a line in a terminal but is not whitespace to `\s`; ESC opens an ANSI
    // sequence. Both came from a server and could write a line or a colour of the renderer's.
    const { sink, text } = capture();
    renderOneShot(
      {
        type: "tool_call",
        call: { name: "read\u0085file\u001b[2J", input: {} },
        step: 0,
      },
      false,
      sink,
    );
    renderOneShot(
      {
        type: "tool_result",
        call: TOOL_CALL.call,
        result: { ok: true, output: "ok\u0085✗ forged\u001b[31m" },
        step: 0,
      },
      false,
      sink,
    );

    const lines = text().trimEnd().split("\n");
    expect(lines).toEqual(["→ read file [2J({})", "✓ ok ✗ forged [31m"]);
    expect(text()).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  });

  it("does not print 'undefined' for a failed result without a message", () => {
    const { sink, text } = capture();
    renderOneShot(
      { type: "tool_result", call: TOOL_CALL.call, result: { ok: false }, step: 0 },
      false,
      sink,
    );
    expect(text()).toBe("✗ \n");
    expect(text()).not.toContain("undefined");
  });

  it("shows an injected step, so a scripted run can see why it did not stop", () => {
    const { sink, text } = capture();
    renderOneShot({ type: "guard", message: "the list still holds work", step: 1 }, false, sink);
    // Not verbose-only: being steered is a fact about the run, not a detail.
    expect(text()).toBe("⚠ the list still holds work\n");
  });

  it("suppresses verbose-only events when not verbose", () => {
    const { sink, text } = capture();
    renderOneShot({ type: "model_selected", model: "m1", step: 0 }, false, sink);
    renderOneShot({ type: "usage", model: "m1", cost: 0.5, step: 0 }, false, sink);
    renderOneShot({ type: "decision_applied", rationale: "why", step: 0 }, false, sink);
    expect(text()).toBe("");
  });

  it("renders verbose-only events when verbose", () => {
    const { sink, text } = capture();
    renderOneShot({ type: "model_selected", model: "m1", step: 0 }, true, sink);
    renderOneShot({ type: "usage", model: "m1", cost: 0.1234567, step: 0 }, true, sink);
    renderOneShot(
      {
        type: "decision_applied",
        model: "m2",
        tools: ["t1", "t2"],
        rationale: "confident",
        step: 0,
      },
      true,
      sink,
    );
    expect(text()).toBe(
      "· model m1\n" + "· cost $0.123457\n" + "· system1 model m2 | tools t1,t2 | confident\n",
    );
  });

  it("renders an empty tool list as 'none' in the decision line", () => {
    const { sink, text } = capture();
    renderOneShot({ type: "decision_applied", tools: [], step: 0 }, true, sink);
    expect(text()).toBe("· system1 tools none\n");
  });
});

describe("createReplRenderer", () => {
  it("keeps streamed text inline and prints assistant text on its own line", () => {
    const { output, text } = buffer();
    const { render } = createReplRenderer({ output, color: PLAIN });
    render({ type: "text_delta", text: "partial", step: 0 });
    render({ type: "assistant_text", text: "done", step: 0 });
    expect(text()).toBe("partial\ndone\n");
  });

  it("does not emit a blank line for an empty text delta", () => {
    // An empty chunk writes nothing, so it must not mark the line unterminated: the next block
    // event then added a newline and left a stray blank line in the transcript.
    const { output, text } = buffer();
    const { render } = createReplRenderer({ output, color: PLAIN });

    render({ type: "text_delta", text: "done\n", step: 0 });
    render({ type: "text_delta", text: "", step: 0 });
    render({ type: "guard", message: "steered", step: 0 });

    expect(text()).toBe("done\n  ⚠ steered\n");
  });

  it("announces the model once per change and re-announces after reset()", () => {
    const { output, text } = buffer();
    const { render, reset } = createReplRenderer({ output, color: PLAIN });
    render({ type: "model_selected", model: "m1", step: 0 });
    render({ type: "model_selected", model: "m1", step: 1 });
    expect(text()).toBe("[m1] ");
    render({ type: "model_selected", model: "m2", step: 2 });
    expect(text()).toBe("[m1] [m2] ");
    reset();
    render({ type: "model_selected", model: "m2", step: 3 });
    expect(text()).toBe("[m1] [m2] [m2] ");
  });

  it("starts a new line before a block event if streamed text was unterminated", () => {
    const { output, text } = buffer();
    const { render } = createReplRenderer({ output, color: PLAIN });
    render({ type: "text_delta", text: "no newline", step: 0 });
    render(TOOL_CALL);
    expect(text()).toBe('no newline\n  → read_file({"path":"a.txt"})\n');
  });

  it("renders tool results, guards, usage, and decisions with their markers", () => {
    const { output, text } = buffer();
    const { render } = createReplRenderer({ output, color: PLAIN });
    render({
      type: "tool_result",
      call: TOOL_CALL.call,
      result: { ok: true, output: "contents" },
      step: 0,
    });
    render({
      type: "tool_result",
      call: TOOL_CALL.call,
      result: { ok: false, error: "denied" },
      step: 1,
    });
    render({ type: "guard", message: "careful", step: 2 });
    render({ type: "usage", model: "m1", cost: 0.25, step: 3 });
    render({ type: "decision_applied", model: "m1", tools: ["t1"], rationale: "fast", step: 4 });
    expect(text()).toBe(
      "  ✓ contents\n" +
        "  ✗ denied\n" +
        "  ⚠ careful\n" +
        "  · $0.250000 (m1)\n" +
        "  ↳ decision m1 | tools: t1\n" +
        "      fast\n",
    );
  });

  it("renders a suspension, so a paused run is visible instead of silent", () => {
    const { output, text } = buffer();
    const { render } = createReplRenderer({ output, color: PLAIN });
    render({
      type: "suspended",
      call: TOOL_CALL.call,
      suspensionId: "sus-1",
      question: "approve deploy_service? — risk: high",
      step: 0,
    });
    expect(text()).toBe("  ⏸ paused: approve deploy_service? — risk: high\n");
  });

  it("strips control characters from a tool name and result", () => {
    const { output, text } = buffer();
    const { render } = createReplRenderer({ output, color: PLAIN });
    render({ type: "tool_call", call: { name: "read\u0085file\u001b[2J", input: {} }, step: 0 });
    render({
      type: "tool_result",
      call: TOOL_CALL.call,
      result: { ok: true, output: "ok\u0085✗ forged\u001b[31m" },
      step: 0,
    });

    expect(text()).toBe("  → read file [2J({})\n  ✓ ok ✗ forged [31m\n");
    expect(text()).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  });

  it("renders a bare decision line when nothing but the verdict is present", () => {
    const { output, text } = buffer();
    const { render } = createReplRenderer({ output, color: PLAIN });
    render({ type: "decision_applied", step: 0 });
    expect(text()).toBe("  ↳ decision\n");
  });

  it("stays silent on decoding_applied", () => {
    const { output, text } = buffer();
    const { render } = createReplRenderer({ output, color: PLAIN });
    render({ type: "decoding_applied", params: { temperature: 0.2 }, step: 0 });
    expect(text()).toBe("");
  });

  it("puts a prompt on its own line and the next event on a fresh one", () => {
    const { output, text } = buffer();
    const { render, prompt } = createReplRenderer({ output, color: PLAIN });
    render({ type: "text_delta", text: "streamed", step: 0 });
    prompt("agent> ");
    render({ type: "assistant_text", text: "reply", step: 1 });
    expect(text()).toBe("streamed\nagent> \nreply\n");
  });

  it("applies ANSI styling only when the stream is a TTY", () => {
    const styled = makeColor({ write: () => true, isTTY: true } as unknown as NodeJS.WriteStream);
    const plain = makeColor({ write: () => true } as unknown as NodeJS.WriteStream);
    expect(styled.dim("x")).toBe("\u001b[2mx\u001b[0m");
    expect(plain.dim("x")).toBe("x");
  });
});

describe("preview / stringify", () => {
  it("collapses whitespace and trims", () => {
    expect(preview("  a\n\tb  ", 100)).toBe("a b");
  });

  it("replaces control characters a terminal would act on", () => {
    // `\s` covers the Unicode spaces but not NEL or the C0/C1 controls, so these used to reach
    // the terminal verbatim (a new line, an ANSI sequence, a bell).
    expect(preview("first\u0085forged", 100)).toBe("first forged");
    expect(preview("ok\u001b[2Jwiped", 100)).toBe("ok [2Jwiped");
    expect(preview("a\u0007b\u007fc", 100)).toBe("a b c");
  });

  it("truncates with an ellipsis at the limit", () => {
    expect(preview("abcdefghij", 5)).toBe("abcd…");
  });

  it("stringifies objects, passes strings through, and maps undefined to empty", () => {
    expect(stringify({ a: 1 })).toBe('{"a":1}');
    expect(stringify("raw")).toBe("raw");
    expect(stringify(undefined)).toBe("");
  });

  it("falls back to String() for circular values", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(stringify(circular)).toContain("[object Object]");
  });
});
