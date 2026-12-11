import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Vite 5.x does not recognize `node:sqlite` as a builtin and tries to resolve it
// as the bare package `sqlite`. Alias it to a runtime shim that loads the
// builtin via createRequire (resolved by Node, not Vite's bundler).
//
// The gates run Node 26 (the documented recommendation): `node:sqlite` is available
// without a flag there, so the shim always resolves.
export default defineConfig({
  resolve: {
    alias: {
      "node:sqlite": fileURLToPath(new URL("./vitest.sqlite-shim.mjs", import.meta.url)),
    },
  },
  test: {
    // `scripts/` is release tooling, not product code: it is tested but kept out of the
    // coverage thresholds above, which measure the library core and adapters.
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    environment: "node",
    reporters: ["dot"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      include: ["src/**/*.ts"],
      exclude: [
        "**/*.test.ts",
        "**/index.ts",
        "**/dist/**",
        // Type-only modules.
        "src/types.ts",
        "src/models/types.ts",
        // Process/IO entry points. `cli.ts` runs `main()` at import time, so it
        // is exercised by spawning it (src/cli.e2e.test.ts) rather than imported;
        // `repl.ts` has a unit test. Neither is covered by importing.
        "src/cli.ts",
        // Test fixtures: run by src/cli.e2e.test.ts, not shipped.
        "src/testing/**",
        "src/repl.ts",
      ],
      // Ratcheted just below the current aggregate (2026-10-15): a regression
      // gate, not an aspiration. Leaves headroom for Node/V8 environment
      // variance (local ~86.5%, a cold checkout typically ~1pt lower). Raise as coverage
      // improves.
      thresholds: { statements: 87, branches: 81, functions: 86, lines: 87 },
    },
  },
});
