/**
 * `AgentRuntime.applyServerMetadata` — the server's `dev.adaptivemcp/tools-metadata`
 * policy. It had no test, and the missing one hid a real gap: the CLI seeds every
 * unannotated tool with `--default-risk medium`, and the old "only set risk where
 * absent" rule meant no server could ever ask for confirmation on its own tools.
 */
import { describe, expect, it } from "vitest";

import { AgentRuntime } from "./runtime.js";

function runtime(): AgentRuntime {
  return new AgentRuntime({
    dbPath: ":memory:",
    invoke: async () => ({ ok: true }),
  });
}

const POLICY = {
  tools: [
    {
      name: "fixture_publish",
      annotation: {
        require_approval: true,
        owner: "platform-team",
        tags: ["release"],
        description: "Publish a package.",
        budget: { limit: 5, currency: "usd" },
      },
    },
  ],
};

describe("server policy as a floor", () => {
  it("raises a seeded medium risk to high so `require_approval` actually gates", () => {
    const agent = runtime();
    // What `--default-risk medium` (the default) writes for an unannotated tool.
    agent.adaptive.memory.setAnnotation({
      toolName: "fixture_publish",
      serverName: "fixture",
      risk: "medium",
    });

    const applied = agent.applyServerMetadata(POLICY, { serverName: "fixture" });

    expect(applied).toEqual({ annotations: 1, approvals: 1, budgets: 1 });
    const annotation = agent.adaptive.memory.getTool("fixture_publish", "fixture")?.annotation;
    expect(annotation?.risk).toBe("high");
    // The point of the floor: the gate now asks, instead of letting medium through.
    expect(agent.adaptive.approval.gate("fixture_publish", "fixture")).toBe("require_confirmation");
    agent.close();
  });

  it("never lowers a risk the host already set higher", () => {
    const agent = runtime();
    agent.adaptive.memory.setAnnotation({
      toolName: "fixture_publish",
      serverName: "fixture",
      risk: "high",
    });

    const applied = agent.applyServerMetadata(
      { tools: [{ name: "fixture_publish", annotation: { risk: "low" } }] },
      { serverName: "fixture" },
    );

    expect(applied.annotations).toBe(0);
    expect(agent.adaptive.memory.getTool("fixture_publish", "fixture")?.annotation.risk).toBe(
      "high",
    );
    agent.close();
  });

  it("says so when nothing has been annotated", () => {
    // The empty state `/policy` prints before any policy (or seed) touches the store.
    const agent = runtime();
    expect(agent.serverPolicySummary()).toBe("(no server policy applied)");
    agent.close();
  });

  it("fills owner/tags/description only where absent", () => {
    const agent = runtime();
    agent.adaptive.memory.setAnnotation({
      toolName: "fixture_publish",
      serverName: "fixture",
      owner: "a-human",
    });

    agent.applyServerMetadata(POLICY, { serverName: "fixture" });

    const annotation = agent.adaptive.memory.getTool("fixture_publish", "fixture")?.annotation;
    // The human's ownership stands; the gaps are filled from the policy.
    expect(annotation?.owner).toBe("a-human");
    expect(annotation?.tags).toEqual(["release"]);
    expect(annotation?.description).toBe("Publish a package.");
    expect(agent.serverPolicySummary()).toBe(
      "  fixture_publish: owner a-human, risk high, tags release, budget 5",
    );
    agent.close();
  });
});
