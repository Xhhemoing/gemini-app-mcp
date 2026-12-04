import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 30_000,
    include: ["test/**/*.test.ts"],
  },
});
