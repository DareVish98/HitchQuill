import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const apps = join(here, "..", "..");
const read = (path) => readFileSync(path, "utf8");

/** Source files (not tests, build output or dependencies) under a folder. */
function sources(folder) {
	const found = [];
	const walk = (dir) => {
		let names;
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			if (
				[
					"node_modules",
					"dist",
					"out",
					"bin",
					"obj",
					"build",
					".git",
					"test",
					"tests",
				].includes(name)
			)
				continue;
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (/\.(ts|mjs|js|kt|java|cs|json)$/.test(name)) found.push(path);
		}
	};
	walk(folder);
	return found;
}

test("the extension says it answers the app's requests, when it starts its daemon", () => {
	const rpc = read(join(apps, "hitchquill-code", "extension", "src", "rpc.ts"));
	// The one place the extension builds the daemon's environment: it sets the
	// edition and the bridge together, and both spawn paths use that config.
	assert.match(
		rpc,
		/HITCHQUILL_EDITION: isBusiness\(\) \? "business" : "developer",\s*(?:\/\/[^\n]*\s*)*HITCHQUILL_APP_BRIDGE: "on",/,
	);
	assert.equal(rpc.split("HITCHQUILL_APP_BRIDGE").length - 1, 1);
	assert.equal(rpc.split("buildSpawnConfig()").length - 1 >= 2, true);
});

test("no other host sets it, so the tools only the extension can answer are never offered to them", () => {
	for (const host of [
		"hitchquill-cli",
		"rider-plugin",
		"resharper-bridge",
		"cloud-worker",
	]) {
		for (const file of sources(join(apps, host))) {
			const text = read(file);
			// A pod and the CLI may turn tools off; none may turn the bridge on.
			assert.doesNotMatch(
				text,
				/HITCHQUILL_APP_BRIDGE["']?\s*[:=]\s*["']on["']/,
				`${file} must not set HITCHQUILL_APP_BRIDGE=on`,
			);
		}
	}
});

test("the daemon offers those tools only when the bridge is on", () => {
	const provider = read(join(apps, "agent-daemon", "src", "provider.ts"));
	assert.match(provider, /process\.env\.HITCHQUILL_APP_BRIDGE === "on"/);
	for (const name of ["cloudTaskToolOffered", "appToolsOffered"]) {
		const body = provider.slice(provider.indexOf(`export function ${name}`));
		assert.match(body.slice(0, 320), /appBridgeAvailable\(\)/, name);
	}
});
