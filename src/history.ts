/**
 * The conversation file behind `--history`.
 *
 * README: "`--history <file>` restores and saves the conversation as JSON". That was only true
 * for the REPL: a one-shot run accepted the flag and ignored it, so a script that reused a file
 * got no continuity and no warning. The REPL's inline load/save moved here so both entry points
 * read and write the same file the same way.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";

import type { ChatMessage } from "./types.js";

const ROLES = new Set(["system", "user", "assistant", "tool"]);

/**
 * Is this JSON value a message this agent can run with?
 *
 * The file is a cache, not a contract: a hand-edited (or foreign) array reached the model as
 * `[null, 42]` because any non-empty array was accepted. A "malformed file is no history" needs
 * the entries checked, not only the outer type.
 */
function isMessage(value: unknown): value is ChatMessage {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  if (typeof message.role !== "string" || !ROLES.has(message.role)) return false;
  if (typeof message.content !== "string") return false;
  if (message.toolCalls !== undefined) {
    if (!Array.isArray(message.toolCalls)) return false;
    for (const call of message.toolCalls) {
      if (call === null || typeof call !== "object" || Array.isArray(call)) return false;
      const { id, name } = call as Record<string, unknown>;
      // An empty id is not a correlation: the provider sends `toolCallId: ""` for the result,
      // which answers no assistant call.
      if (typeof id !== "string" || id === "" || typeof name !== "string" || name === "") {
        return false;
      }
    }
  }
  for (const field of ["toolCallId", "name"] as const) {
    if (message[field] !== undefined && typeof message[field] !== "string") return false;
  }
  // A tool result is correlated by id; without one the provider is sent `toolCallId: ""`, which
  // matches no assistant call, so every request built from this file is rejected. That is a
  // malformed entry, not a usable turn: reject the file as "no history" like the rest.
  if (
    message.role === "tool" &&
    (typeof message.toolCallId !== "string" || message.toolCallId === "")
  ) {
    return false;
  }
  if (message.isError !== undefined && typeof message.isError !== "boolean") return false;
  return true;
}

/**
 * Load a saved conversation, or `undefined` when there is nothing usable.
 *
 * Best-effort on purpose: a missing, unreadable or malformed file is "no history". A corrupt
 * cache must not stop a run, and neither the REPL nor a script asked for a validation error.
 */
export function loadHistory(path: string): ChatMessage[] | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(saved) && saved.length > 0 && saved.every(isMessage) ? saved : undefined;
  } catch {
    return undefined;
  }
}

/** Save the conversation. Best-effort, like the load: a read-only path must not fail a run. */
export function saveHistory(path: string, messages: readonly ChatMessage[]): void {
  try {
    // Owner-only: the conversation is the model's view, which includes tool output that may hold
    // secrets. The default umask made it world-readable.
    writeFileSync(path, JSON.stringify(messages, null, 2), { mode: 0o600 });
    chmodSync(path, 0o600);
  } catch {
    // History persistence never decides whether the work succeeded.
  }
}

/**
 * The conversation to run with: the saved one when it has a system prompt, otherwise the saved
 * turns under the current prompt.
 *
 * A hand-written or older file may not start with a system message; the run still needs one,
 * and the saved prompt is preferred so a restored conversation reads the way it was recorded.
 */
export function seedMessages(saved: ChatMessage[] | undefined, system: string): ChatMessage[] {
  const messages = saved ?? [];
  return messages[0]?.role === "system"
    ? [...messages]
    : [{ role: "system", content: system }, ...messages];
}
