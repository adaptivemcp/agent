import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Resource, Tool } from "@modelcontextprotocol/sdk/types.js";

/**
 * Follow a `nextCursor` chain to the end, returning every page.
 *
 * MCP lets a server paginate `tools/list` and `resources/list`. Both transports read the first
 * page only, so every entry after it was invisible: a model was never told the later tools
 * existed, and the `tools-metadata` resource could hide on a page the agent never listed.
 *
 * A cursor the server repeats ends the walk rather than looping forever — the pages already read
 * are real, and a broken cursor is not a reason to hang the run.
 */
async function collect<Page extends { nextCursor?: string }, Item>(
  read: (cursor?: string) => Promise<Page>,
  items: (page: Page) => Item[],
): Promise<Item[]> {
  const collected: Item[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await read(cursor);
    collected.push(...items(page));
    const next = page.nextCursor;
    if (next === undefined || seen.has(next)) return collected;
    seen.add(next);
    cursor = next;
  }
}

/** Every tool the server lists, across all pages. */
export function listAllTools(client: Client): Promise<Tool[]> {
  return collect(
    (cursor) => client.listTools(cursor === undefined ? undefined : { cursor }),
    (page) => page.tools,
  );
}

/** Every resource the server lists, across all pages. */
export function listAllResources(client: Client): Promise<Resource[]> {
  return collect(
    (cursor) => client.listResources(cursor === undefined ? undefined : { cursor }),
    (page) => page.resources,
  );
}
