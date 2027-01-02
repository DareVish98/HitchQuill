import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

/** The same shared paths the build uses (scripts/build.mjs). */
export default defineConfig({
	test: {
		// Many tests start servers, daemons and repositories, which takes
		// longer than the 5 s default while every package's suite runs at once.
		testTimeout: 30_000,
		hookTimeout: 30_000,
	},
	resolve: {
		alias: [
			// As tsconfig.json maps it (esbuild reads that; vitest does not).
			{
				find: /^@hitchquill\/sdk$/,
				replacement: resolve(
					import.meta.dirname,
					"../../packages/sdk-typescript/src/index.ts",
				),
			},
			// Shell files under hitchquill-code import it too, and CI does not
			// install that extension's own node_modules.
			{
				find: /^@hitchquill\/client$/,
				replacement: resolve(
					import.meta.dirname,
					"../../packages/client/src/index.ts",
				),
			},
			{
				find: /^@hitchquill\/core\/(.*)$/,
				replacement: resolve(
					import.meta.dirname,
					"../../packages/core/src/$1.ts",
				),
			},
			{
				find: /^@shell\/(.*)$/,
				replacement: resolve(
					import.meta.dirname,
					"../hitchquill-code/extension/src/$1",
				),
			},
			{
				find: /^@media\/(.*)$/,
				replacement: resolve(
					import.meta.dirname,
					"../hitchquill-code/extension/media/$1",
				),
			},
		],
	},
});
