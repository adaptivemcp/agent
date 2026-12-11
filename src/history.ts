/**
 * The conversation file behind `--history`.
 *
 * README: "`--history <file>` restores and saves the conversation as JSON". That was only true
 * for the REPL: a one-shot run accepted the flag and ignored it, so a script that reused a file
 * got no continuity and no warning. The REPL's inline load/save moved here so both entry points
 * read and write the same file the same way.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import type { ChatMessage } from "./types.js";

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
    return Array.isArray(saved) && saved.length > 0 ? (saved as ChatMessage[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Save the conversation. Best-effort, like the load: a read-only path must not fail a run. */
export function saveHistory(path: string, messages: readonly ChatMessage[]): void {
  try {
    writeFileSync(path, JSON.stringify(messages, null, 2));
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
