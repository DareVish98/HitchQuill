import { defineConfig } from "vitest/config";

// Several tests write thousands of rows to a real SQLite file. On a busy CI
// runner they can take longer than vitest's 5 second default, and a slow disk
// is not a failing test (run-store-retention took 6.1s on one pipeline).
export default defineConfig({
	test: { testTimeout: 30_000, hookTimeout: 30_000 },
});
