#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MICROSOFT_SERVICE_KEYS = [
	"aiConfig",
	"aiConfigUrl",
	"appCenter",
	"crashReporter",
	"experimentsUrl",
	"settingsSearchBuildId",
	"trustedExtensionAuthAccess",
	"voiceWsUrl",
];

export function mergeProduct(upstream, overlay) {
	const merged = deepMerge(upstream, overlay);
	for (const key of MICROSOFT_SERVICE_KEYS) {
		delete merged[key];
	}
	for (const key of Object.keys(merged)) {
		if (/telemetry/i.test(key)) {
			delete merged[key];
		}
	}
	merged.builtInExtensions = overlay.builtInExtensions ?? [];
	merged.builtInExtensionsEnabledWithAutoUpdates = [];
	return merged;
}

export function deepMerge(base, overlay) {
	const result = { ...base };
	for (const [key, value] of Object.entries(overlay)) {
		if (isObject(value) && isObject(result[key])) {
			result[key] = deepMerge(result[key], value);
		} else {
			result[key] = value;
		}
	}
	return result;
}

function isObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function main() {
	const [upstreamPath, overlayPath, outputPath] = process.argv.slice(2);
	if (!upstreamPath || !overlayPath || !outputPath) {
		throw new Error(
			"usage: code-oss-merge-product.mjs <upstream-product.json> <overlay.json> <output.json>",
		);
	}
	const [upstream, overlay] = await Promise.all([
		readJson(upstreamPath),
		readJson(overlayPath),
	]);
	await writeFile(
		outputPath,
		`${JSON.stringify(mergeProduct(upstream, overlay), null, "\t")}\n`,
	);
}

async function readJson(file) {
	return JSON.parse(await readFile(file, "utf8"));
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
