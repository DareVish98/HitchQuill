import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	// The cloud integration tests build real git repositories and remotes: give
	// them room on a busy machine or CI runner.
	test: { testTimeout: 30_000, hookTimeout: 30_000 },
	resolve: {
		alias: {
			// The editor extension imports the SDK through an alias in its bundle
			// (scripts/bundle-code-extension.mjs); the tests that run its code
			// resolve it the same way.
			// The editor's cloud task code reads the files a task brings through
			// this subpath of core; the extension folder has no node_modules link.
			"@hitchquill/core/task-bundle": fileURLToPath(
				new URL("../../packages/core/src/task-bundle.ts", import.meta.url),
			),
			"@hitchquill/sdk": fileURLToPath(
				new URL("../../packages/sdk-typescript/src/index.ts", import.meta.url),
			),
		},
	},
});
