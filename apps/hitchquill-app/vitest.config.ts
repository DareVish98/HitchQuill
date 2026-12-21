import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

/** The same shared paths the build uses (scripts/build.mjs). */
export default defineConfig({
	resolve: {
		alias: [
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
