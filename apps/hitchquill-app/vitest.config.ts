import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

/** The same shared paths the build uses (scripts/build.mjs). */
export default defineConfig({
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
