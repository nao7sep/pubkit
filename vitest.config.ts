import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/live/**"],
    environment: "node",
    testTimeout: 0,
    globalSetup: ["./tests/tmp-setup.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/cli.ts", "src/index.ts", "src/**/index.ts", "src/**/types.ts"],
      reporter: ["text", "html"],
    },
  },
});
