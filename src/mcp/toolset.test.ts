import { describe, expect, it } from "vitest";

import { AggregateToolset, InMemoryToolset } from "./toolset.js";

describe("the aggregate toolset", () => {
  it("keeps every tool addressable when sanitising maps two onto one name", async () => {
    // `a_b` + `c` and `a` + `b_c` both sanitise to `a_b_c`. The route map kept only the second,
    // so the first tool was listed under a name that called a different tool.
    const first = new InMemoryToolset("a_b", [{ name: "c", handler: async () => "first" }]);
    const second = new InMemoryToolset("a", [{ name: "b_c", handler: async () => "second" }]);
    const aggregate = new AggregateToolset([first, second]);

    const names = (await aggregate.listTools()).map((spec) => spec.name);
    expect(names).toEqual(["a_b_c", "a_b_c_2"]);
    expect(await aggregate.callTool("a_b_c", {})).toMatchObject({ ok: true, output: "first" });
    expect(await aggregate.callTool("a_b_c_2", {})).toMatchObject({ ok: true, output: "second" });
  });

  it("skips a server that cannot list its tools when the caller can report it", async () => {
    // One broken server (a missing binary, a crashed process) ended the whole run before any tool
    // was usable, while the resource listing already tolerates it. With a reporter the healthy
    // servers stay usable and the loss is named, not silent.
    const healthy = new InMemoryToolset("files", [{ name: "read", handler: async () => "ok" }]);
    const broken = {
      serverName: "search",
      listTools: async (): Promise<never> => {
        throw new Error("spawn ENOENT");
      },
      callTool: async () => ({ ok: false as const }),
      close: async () => {},
    };
    const skipped: string[] = [];
    const aggregate = new AggregateToolset([healthy, broken], true, (server, error) => {
      skipped.push(`${server}: ${(error as Error).message}`);
    });

    const names = (await aggregate.listTools()).map((spec) => spec.name);
    expect(names).toEqual(["files_read"]);
    expect(skipped).toEqual(["search: spawn ENOENT"]);
    expect(await aggregate.callTool("files_read", {})).toMatchObject({ ok: true, output: "ok" });
  });

  it("still fails loudly without a reporter, so a single-server host hears about it", async () => {
    const broken = {
      serverName: "search",
      listTools: async (): Promise<never> => {
        throw new Error("spawn ENOENT");
      },
      callTool: async () => ({ ok: false as const }),
      close: async () => {},
    };
    const aggregate = new AggregateToolset([broken]);

    await expect(aggregate.listTools()).rejects.toThrow("spawn ENOENT");
  });

  it("disambiguates two same-server tools that sanitise to one name", async () => {
    // A dot becomes `_`, so a server may legitimately expose both `read.file` and `read_file`.
    const toolset = new InMemoryToolset("fs", [
      { name: "read.file", handler: async () => "dots" },
      { name: "read_file", handler: async () => "underscore" },
    ]);
    const aggregate = new AggregateToolset([toolset]);

    const names = (await aggregate.listTools()).map((spec) => spec.name);
    expect(names).toEqual(["fs_read_file", "fs_read_file_2"]);
    expect(await aggregate.callTool("fs_read_file", {})).toMatchObject({
      ok: true,
      output: "dots",
    });
    expect(await aggregate.callTool("fs_read_file_2", {})).toMatchObject({
      ok: true,
      output: "underscore",
    });
  });

  it("namespaces across servers when nothing collides", async () => {
    const one = new InMemoryToolset("one", [{ name: "read", handler: async () => 1 }]);
    const two = new InMemoryToolset("two", [{ name: "read", handler: async () => 2 }]);
    const aggregate = new AggregateToolset([one, two]);

    expect((await aggregate.listTools()).map((spec) => spec.name)).toEqual([
      "one_read",
      "two_read",
    ]);
    expect(await aggregate.callTool("two_read", {})).toMatchObject({ ok: true, output: 2 });
  });

  it("settles every toolset before reporting a close failure", async () => {
    // `Promise.all` invoked every close but rejected on the first failure, so at that moment the
    // other close was still running: a caller that released resources on rejection left it open.
    const closed: string[] = [];
    const broken = {
      serverName: "broken",
      listTools: async () => [],
      callTool: async () => ({ ok: true as const }),
      close: async () => {
        closed.push("broken");
        throw new Error("close failed");
      },
    };
    const slow = {
      serverName: "slow",
      listTools: async () => [],
      callTool: async () => ({ ok: true as const }),
      close: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        closed.push("slow");
      },
    };
    const aggregate = new AggregateToolset([broken, slow]);

    await expect(aggregate.close()).rejects.toThrow("close failed");
    expect(closed).toEqual(["broken", "slow"]);
  });

  it("closes every toolset and resolves when none fails", async () => {
    const closed: string[] = [];
    const one = {
      serverName: "one",
      listTools: async () => [],
      callTool: async () => ({ ok: true as const }),
      close: async () => void closed.push("one"),
    };
    const two = {
      serverName: "two",
      listTools: async () => [],
      callTool: async () => ({ ok: true as const }),
      close: async () => void closed.push("two"),
    };

    await new AggregateToolset([one, two]).close();
    expect(closed).toEqual(["one", "two"]);
  });
});
