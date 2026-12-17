import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// The suite runs ~100 files at once and many tests build real repositories,
		// worktrees and servers: a different one hit the 5 s default on each full
		// run (all passed alone). A slow test still fails; it just gets room.
		testTimeout: 30_000,
		hookTimeout: 30_000,
	},
});
