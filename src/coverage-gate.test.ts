/**
 * The coverage gate is documented twice — AGENTS.md describes it, `vitest.config.ts`
 * implements it — and neither knows about the other. A threshold lowered to satisfy a red
 * run, an exclusion widened until the package is no longer measured, or `test:coverage`
 * quietly dropped from `scripts/ci.sh` would all leave a green suite that gates nothing.
 *
 * These assertions read the real config and the real script. The exclusion claims are the
 * risky ones (AGENTS.md says `src/cli.ts` is spawned rather than imported and `src/repl.ts`
 * has its own test), so the files that justify them are checked for existence too.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import config from "../vitest.config";

interface GateConfig {
  provider?: string;
  exclude?: readonly string[];
  thresholds?: Readonly<Record<string, number>>;
}

const coverage = (config as unknown as { test?: { coverage?: GateConfig } }).test?.coverage ?? {};

describe("the coverage gate", () => {
  it("ratchets the v8 thresholds AGENTS.md documents", () => {
    expect(coverage.provider).toBe("v8");
    // The numbers are a decision, not a default: they were ratcheted just below the
    // measured aggregate, so raising or lowering one is a deliberate act.
    expect(coverage.thresholds).toEqual({
      statements: 87,
      branches: 81,
      functions: 86,
      lines: 87,
    });
    // A gate, not an aspiration: every one is a real floor.
    for (const [metric, value] of Object.entries(coverage.thresholds ?? {})) {
      expect(value, metric).toBeGreaterThan(0);
    }
  });

  it("excludes exactly the entry points AGENTS.md names, not the package", () => {
    const exclude = coverage.exclude ?? [];

    for (const path of [
      "**/*.test.ts",
      "src/cli.ts",
      "src/repl.ts",
      "src/types.ts",
      "src/models/types.ts",
      "src/testing/**",
    ]) {
      expect(exclude, path).toContain(path);
    }

    // The gate measures "the library core and adapters, by import" — a wholesale `src/`
    // exclusion would make it measure nothing while looking configured.
    expect(exclude).not.toContain("src/**");
    expect(exclude).not.toContain("src/**/*.ts");
    expect(exclude).not.toContain("src");
  });

  it("is wired into the local gate, and the excluded code is exercised another way", () => {
    // `pnpm ci` is the only CI here; coverage is a step in it.
    const ci = fileURLToPath(new URL("../scripts/ci.sh", import.meta.url));
    expect(readFileSync(ci, "utf8")).toContain("pnpm test:coverage");

    // The two exclusions above are only safe because of these two files.
    expect(existsSync(fileURLToPath(new URL("./cli.e2e.test.ts", import.meta.url)))).toBe(true);
    expect(existsSync(fileURLToPath(new URL("./repl.test.ts", import.meta.url)))).toBe(true);
  });
});
