import { describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { extractOutput } from "./stdio.js";

/** A result shaped the way the SDK hands it back, without a live server. */
function result(overrides: Partial<CallToolResult>): CallToolResult {
  return { content: [], ...overrides } as CallToolResult;
}

describe("extractOutput", () => {
  it("keeps the text an embedded resource carries", () => {
    // `{ type: "resource", resource: { text } }` was ignored, so a tool that returns a document
    // as a resource reached the model as an empty successful result.
    const output = extractOutput(
      result({
        content: [
          { type: "resource", resource: { uri: "file:///a.md", text: "resource body" } },
        ] as CallToolResult["content"],
      }),
    );

    expect(output).toBe("resource body");
  });

  it("names the parts of a result with no text at all", () => {
    // An image-only result was `undefined`, i.e. a tool message that said "ok" and carried
    // nothing — indistinguishable from a call that genuinely returned nothing.
    const output = extractOutput(
      result({
        content: [
          { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        ] as CallToolResult["content"],
      }),
    );

    expect(output).toBe("[non-text content: image]");
  });

  it("still treats an empty content array as no output", () => {
    expect(extractOutput(result({ content: [] }))).toBeUndefined();
  });

  it("keeps one text as a string and several as a list", () => {
    const one = result({ content: [{ type: "text", text: "hello" }] });
    const two = result({
      content: [
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ],
    });

    expect(extractOutput(one)).toBe("hello");
    expect(extractOutput(two)).toEqual(["a", "b"]);
  });

  it("prefers structuredContent over the text parts", () => {
    const output = extractOutput(
      result({
        content: [{ type: "text", text: "rendered form" }],
        structuredContent: { rows: 2 },
      } as Partial<CallToolResult>),
    );

    expect(output).toEqual({ rows: 2 });
  });
});
