import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Tests here start servers, processes and repositories, which takes
		// longer than the 5 s default while every package's suite runs at once.
		testTimeout: 30_000,
		hookTimeout: 30_000,
	},
});
