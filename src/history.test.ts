import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { loadHistory, saveHistory, seedMessages } from "./history.js";
import type { ChatMessage } from "./types.js";

const CONVERSATION: ChatMessage[] = [
  { role: "system", content: "be brief" },
  { role: "user", content: "remember 42" },
  { role: "assistant", content: "noted" },
];

function dir(): string {
  return mkdtempSync(join(tmpdir(), "agent-history-"));
}

describe("the conversation file", () => {
  it("round-trips a conversation", () => {
    const root = dir();
    const path = join(root, "history.json");

    saveHistory(path, CONVERSATION);

    expect(loadHistory(path)).toEqual(CONVERSATION);
    // JSON, as the README says: readable and diffable, not a binary blob.
    expect(readFileSync(path, "utf8")).toContain('"remember 42"');
    rmSync(root, { recursive: true, force: true });
  });

  it("writes the conversation owner-only", () => {
    // The file is the model's view, tool output included; the default umask made it world-readable.
    if (process.platform === "win32") return; // no POSIX mode bits
    const root = dir();
    const path = join(root, "history.json");

    saveHistory(path, CONVERSATION);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    // A file already on disk at 0644 is tightened too (writeFileSync's mode only applies on create).
    const existing = join(root, "existing.json");
    writeFileSync(existing, "[]", { mode: 0o644 });
    expect(statSync(existing).mode & 0o777).toBe(0o644);
    saveHistory(existing, CONVERSATION);
    expect(statSync(existing).mode & 0o777).toBe(0o600);
    rmSync(root, { recursive: true, force: true });
  });

  it("treats a missing, empty or corrupt file as no history", () => {
    const root = dir();
    const empty = join(root, "empty.json");
    const corrupt = join(root, "corrupt.json");
    writeFileSync(empty, "[]");
    writeFileSync(corrupt, "{ not json");

    expect(loadHistory(join(root, "missing.json"))).toBeUndefined();
    expect(loadHistory(empty)).toBeUndefined();
    // A corrupt cache must not stop a run — the caller starts fresh instead.
    expect(loadHistory(corrupt)).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
  });

  it("treats an array of things that are not messages as no history", () => {
    // A non-empty array used to be accepted whole and handed to the model (`[null, 42]`), so a
    // hand-edited or foreign file reached the provider instead of starting fresh.
    const root = dir();
    const path = join(root, "history.json");
    const cases: unknown[] = [
      [null],
      [42],
      [{ role: "wizard", content: "x" }],
      [{ role: "user" }],
      [{ role: "user", content: "x", toolCalls: [{}] }],
      [{ role: "user", content: "x", toolCallId: 7 }],
    ];
    for (const payload of cases) {
      writeFileSync(path, JSON.stringify(payload));
      expect(loadHistory(path), JSON.stringify(payload)).toBeUndefined();
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("still accepts a conversation with tool calls and results", () => {
    const root = dir();
    const path = join(root, "history.json");
    const conversation: ChatMessage[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "search", input: { q: "x" } }],
      },
      { role: "tool", content: "found", toolCallId: "c1", name: "search" },
      { role: "tool", content: "failed", toolCallId: "c2", name: "write", isError: true },
    ];

    saveHistory(path, conversation);
    expect(loadHistory(path)).toEqual(conversation);
    rmSync(root, { recursive: true, force: true });
  });

  it("rejects a tool result that is not correlated with a call", () => {
    // Every provider matches a tool result to an assistant call by id; the provider mapping sends
    // `toolCallId: ""` when the entry has none, so a hand-edited file was accepted and then
    // rejected by the API on every run.
    const root = dir();
    const path = join(root, "history.json");
    const call = { id: "c1", name: "search", input: { q: "x" } };
    const cases: unknown[] = [
      [
        { role: "user", content: "go" },
        { role: "assistant", content: "", toolCalls: [call] },
        { role: "tool", content: "found" },
      ],
      [
        { role: "user", content: "go" },
        { role: "assistant", content: "", toolCalls: [{ ...call, id: "" }] },
        { role: "tool", content: "found", toolCallId: "" },
      ],
      [
        { role: "user", content: "go" },
        { role: "assistant", content: "", toolCalls: [{ ...call, name: "" }] },
        { role: "tool", content: "found", toolCallId: "c1" },
      ],
    ];

    for (const payload of cases) {
      writeFileSync(path, JSON.stringify(payload));
      expect(loadHistory(path), JSON.stringify(payload)).toBeUndefined();
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("does not fail a run when the file cannot be written", () => {
    // A read-only or vanished path is a missed convenience, not a failed turn.
    expect(() =>
      saveHistory(join(dir(), "no-such-dir", "history.json"), CONVERSATION),
    ).not.toThrow();
  });

  it("keeps a saved system prompt and adds one when the file has none", () => {
    expect(seedMessages(CONVERSATION, "current")[0]?.content).toBe("be brief");

    const turnsOnly: ChatMessage[] = [{ role: "user", content: "hello" }];
    expect(seedMessages(turnsOnly, "current")[0]).toEqual({ role: "system", content: "current" });
    expect(seedMessages(turnsOnly, "current")).toHaveLength(2);
    // No saved conversation at all is just the current prompt.
    expect(seedMessages(undefined, "current")).toEqual([{ role: "system", content: "current" }]);
  });
});
