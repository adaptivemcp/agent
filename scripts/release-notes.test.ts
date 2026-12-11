import { describe, expect, it } from "vitest";

import { groupSubjects, hasEntries, releaseNotes } from "./release-notes.ts";

const BASE = { packageName: "@adaptivemcp/agent", repo: "adaptivemcp/agent", version: "0.5.2" };

describe("release notes", () => {
  it("groups by conventional type, keeps the rest, and drops release bookkeeping", () => {
    // Newest first, as `git log` returns them; the notes read oldest first.
    const subjects = [
      "fix(cli): stop the REPL prompt eating the first column",
      "release: @adaptivemcp/agent@0.5.1",
      "feat(skills): trust a skill by content hash",
      "docs: say what a blocked verdict does",
      "random maintenance commit",
    ];

    expect(groupSubjects(subjects)).toEqual({
      features: ["Trust a skill by content hash"],
      fixes: ["Stop the REPL prompt eating the first column"],
      // A subject that is not conventional is passed through as written; only the grouped
      // ones get their first letter capitalised.
      other: ["random maintenance commit", "Say what a blocked verdict does"],
    });
  });

  it("renders only the sections that have content", () => {
    const notes = releaseNotes({ ...BASE, previous: "v0.5.1", subjects: ["fix: one thing"] });

    expect(notes).toBe(
      [
        "@adaptivemcp/agent 0.5.2",
        "",
        "Fixes",
        "- One thing",
        "",
        "Full diff: https://github.com/adaptivemcp/agent/compare/v0.5.1...v0.5.2",
        "",
      ].join("\n"),
    );
  });

  it("omits the diff link when there is no previous tag", () => {
    const notes = releaseNotes({ ...BASE, subjects: ["feat: first"] });

    expect(notes).not.toContain("Full diff");
    expect(notes).toBe("@adaptivemcp/agent 0.5.2\n\nFeatures\n- First\n");
  });

  it("keeps an empty release to its heading rather than inventing sections", () => {
    expect(releaseNotes({ ...BASE, subjects: ["release: @adaptivemcp/agent@0.5.2"] })).toBe(
      "@adaptivemcp/agent 0.5.2\n",
    );
  });
});

describe("an empty notes body", () => {
  it("is detectable, because it usually means the range was empty", () => {
    // `fetch-depth: 1` produces exactly this: the release commit alone, filtered out.
    expect(
      hasEntries(releaseNotes({ ...BASE, subjects: ["release: @adaptivemcp/agent@0.5.3"] })),
    ).toBe(false);
    expect(hasEntries(releaseNotes({ ...BASE, subjects: ["fix: one thing"] }))).toBe(true);
  });
});
