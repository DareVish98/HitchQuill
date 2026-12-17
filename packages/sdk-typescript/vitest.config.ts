import { defineConfig } from "vitest/config";

// The snapshot and branch tests build real git repositories, remotes and
// submodules. On a busy machine or a shared CI runner that can take longer than
// vitest's 5 second default; a slow disk is not a failing test.
export default defineConfig({
	test: { testTimeout: 30_000, hookTimeout: 30_000 },
});
