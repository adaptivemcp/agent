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
});
