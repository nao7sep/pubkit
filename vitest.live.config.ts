import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/live/**/*.test.ts"],
    environment: "node",
    testTimeout: 0,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
