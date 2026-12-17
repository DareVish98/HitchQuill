#!/usr/bin/env node
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const brand = path.join(root, "apps", "hitchquill-code", "branding");
// The approved HQ brand pack: every platform file was drawn and exported as
// part of it, so generating is copying each one to where the build expects it.
const pack = path.join(brand, "source", "hq");
const source = path.join(pack, "HQ-app.png");
const canonical = path.join(brand, "hitchquill-mark.svg");
const manifestPath = path.join(brand, "assets-manifest.json");
const approvedSourceSha256 =
	"850b7131b7719719c81987eec57bf285037796a86fc80ddd6f4c558e671e8f8f";
const check = process.argv.includes("--check");

/** Output (relative to branding/) ← file in the pack. */
const copies = {
	"hitchquill-mark.svg": "HQ-app.svg",
	"app-icon.svg": "HQ-app.svg",
	"platform/darwin/code.icns": "HitchQuill.icns",
	"platform/darwin/disk.icns": "HitchQuill.icns",
	"platform/win32/code.ico": "HitchQuill.ico",
	"platform/win32/code_70x70.png": "code_70x70.png",
	"platform/win32/code_150x150.png": "code_150x150.png",
	"platform/win32/inno-big-100.bmp": "inno-big-100.bmp",
	"platform/win32/inno-small-100.bmp": "inno-small-100.bmp",
	"platform/linux/code.png": "linux/HQ-512.png",
	...Object.fromEntries(
		[16, 24, 32, 48, 64, 128, 256, 512].map((size) => [
			`platform/linux/hicolor/${size}x${size}/apps/hitchquill-code.png`,
			`linux/HQ-${size}.png`,
		]),
	),
	"platform/server/code-192.png": "code-192.png",
	"platform/server/code-512.png": "code-512.png",
	"platform/server/favicon.ico": "favicon.ico",
	"../extension/media/icon.png": "icon.png",
	"../extension/media/activity.svg": "HQ-activity.svg",
	"../../admin-web/public/favicon.png": "favicon.png",
	"../../admin-web/public/apple-touch-icon.png": "apple-touch-icon.png",
	"../../admin-web/public/hitchquill-mark.svg": "HQ-app.svg",
};
const outputs = Object.keys(copies).filter((o) => o !== "hitchquill-mark.svg");

if (check) {
	await verify();
} else {
	await generate();
}

async function generate() {
	await assertApprovedSource();
	for (const [output, input] of Object.entries(copies)) {
		const target = path.resolve(brand, output);
		await mkdir(path.dirname(target), { recursive: true });
		await copyFile(path.join(pack, input), target);
	}
	const files = {};
	for (const relative of outputs) {
		const absolute = path.resolve(brand, relative);
		files[normalise(path.relative(root, absolute))] = await digest(absolute);
	}
	const manifest = {
		schema: 1,
		attribution:
			"HitchQuill HQ brand pack (house H, speech-bubble Q with eyes), approved by the project owner 2026-12-17.",
		approvedSource: normalise(path.relative(root, source)),
		approvedSourceSha256,
		canonicalSvg: normalise(path.relative(root, canonical)),
		canonicalSvgSha256: await digest(canonical),
		files,
	};
	await writeFile(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	console.log(`Generated ${outputs.length} HitchQuill brand assets.`);
}

async function verify() {
	await assertApprovedSource();
	const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
	if (manifest.canonicalSvgSha256 !== (await digest(canonical))) {
		throw new Error("HitchQuill assets are stale: canonical SVG changed");
	}
	for (const [relative, expected] of Object.entries(manifest.files)) {
		const absolute = path.join(root, relative);
		if ((await digest(absolute)) !== expected) {
			throw new Error(`HitchQuill asset is missing or stale: ${relative}`);
		}
	}
	for (const relative of outputs) {
		const key = normalise(path.relative(root, path.resolve(brand, relative)));
		if (!manifest.files[key])
			throw new Error(`Untracked required asset: ${key}`);
	}
	console.log(
		`Verified ${outputs.length} reproducible HitchQuill brand assets.`,
	);
}

async function assertApprovedSource() {
	if ((await digest(source)) !== approvedSourceSha256) {
		throw new Error("Approved HitchQuill source PNG is missing or has changed");
	}
}

async function digest(file) {
	try {
		return createHash("sha256")
			.update(await readFile(file))
			.digest("hex");
	} catch {
		return "";
	}
}

function normalise(value) {
	return value.split(path.sep).join("/");
}
