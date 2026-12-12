// Unit tests run in plain Node: everything under test is pure logic or takes
// an injected fetch. A separate config keeps Vitest from loading the
// Cloudflare and Agents Vite plugins from vite.config.ts.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/**/*.test.ts"], environment: "node" }
});
