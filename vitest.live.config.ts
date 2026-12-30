import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/live/**/*.test.ts"],
    environment: "node",
    testTimeout: 0,
    globalSetup: ["./tests/tmp-setup.ts"],
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
