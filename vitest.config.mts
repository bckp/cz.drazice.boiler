import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    pool: "threads",
    testTimeout: 12_000,
    coverage: {
      provider: "v8",
      include: ["app.ts", "src/**/*.ts", "drivers/**/*.ts"],
      reporter: ["text", "lcov"],
      thresholds: { lines: 80, statements: 80, branches: 70, functions: 80 },
    },
  },
});
