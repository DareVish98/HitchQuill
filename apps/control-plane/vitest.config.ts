import { defineConfig } from "vitest/config";

// Some tests start a real server and upload multi-megabyte artifacts. On a
// shared CI runner that can take longer than vitest's 5 second default; a busy
// machine is not a failing test.
export default defineConfig({
	test: { testTimeout: 30_000, hookTimeout: 30_000 },
});
