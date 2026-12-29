// Packages the built app (dist/) as HitchQuill.app for this Mac's CPU:
// Electron's own bundle, renamed the way Electron's packager does it (the main
// binary, its helpers and their Info.plists), with the app's files in
// Contents/Resources/app. Usage:
//   node scripts/package-mac.mjs [--version 2.0.0] [--out <folder>]
// It does not sign: scripts/release-mac-app.sh signs what this makes.
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_NAME = "HitchQuill";
export const BUNDLE_ID = "dev.hitchquill.app";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(root, "../..");
const require = createRequire(import.meta.url);

function option(name, fallback) {
	const index = process.argv.indexOf(`--${name}`);
	return index > 0 ? process.argv[index + 1] : fallback;
}

const plist = (file, ...commands) => {
	for (const command of commands)
		execFileSync("/usr/libexec/PlistBuddy", ["-c", command, file], {
			stdio: "pipe",
		});
};

/** `Set`, or `Add` when the key is not there yet. */
function setString(file, key, value) {
	try {
		plist(file, `Set :${key} ${value}`);
	} catch {
		plist(file, `Add :${key} string ${value}`);
	}
}

/** Electron's helpers are found by the main binary's name: each is renamed
 * with it, inside and out. */
function renameHelpers(frameworks) {
	for (const entry of readdirSync(frameworks)) {
		const match = /^Electron Helper( \(\w+\))?\.app$/.exec(entry);
		if (!match) continue;
		const suffix = match[1] ?? "";
		const name = `${APP_NAME} Helper${suffix}`;
		const from = join(frameworks, entry);
		const to = join(frameworks, `${name}.app`);
		renameSync(from, to);
		renameSync(
			join(to, "Contents/MacOS", `Electron Helper${suffix}`),
			join(to, "Contents/MacOS", name),
		);
		const info = join(to, "Contents/Info.plist");
		setString(info, "CFBundleExecutable", name);
		setString(info, "CFBundleName", name);
		setString(info, "CFBundleDisplayName", name);
		const kind = suffix.replace(/[ ()]/g, "");
		setString(
			info,
			"CFBundleIdentifier",
			`${BUNDLE_ID}.helper${kind ? `.${kind}` : ""}`,
		);
	}
}

/** The files the app runs from: the build, and node-pty's JavaScript and
 * this CPU's prebuilt binary (an N-API module: Electron loads it as built). */
function appFiles(target, version) {
	mkdirSync(target, { recursive: true });
	cpSync(resolve(root, "dist"), join(target, "dist"), { recursive: true });
	// The hqai launcher runs from a terminal, so it must stay executable.
	if (existsSync(join(target, "dist/cli/hqai")))
		chmodSync(join(target, "dist/cli/hqai"), 0o755);
	const own = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
	writeFileSync(
		join(target, "package.json"),
		`${JSON.stringify(
			{
				name: "hitchquill",
				productName: APP_NAME,
				version: version ?? own.version,
				description: own.description,
				type: "module",
				main: "dist/main.mjs",
			},
			null,
			"\t",
		)}\n`,
	);
	const pty = dirname(require.resolve("node-pty/package.json"));
	const ptyTarget = join(target, "node_modules/node-pty");
	mkdirSync(ptyTarget, { recursive: true });
	for (const name of ["package.json", "LICENSE", "lib"])
		cpSync(join(pty, name), join(ptyTarget, name), { recursive: true });
	const prebuild = `darwin-${process.arch}`;
	if (!existsSync(join(pty, "prebuilds", prebuild)))
		throw new Error(`node-pty has no prebuilt binary for ${prebuild}`);
	cpSync(
		join(pty, "prebuilds", prebuild),
		join(ptyTarget, "prebuilds", prebuild),
		{ recursive: true },
	);
}

export function packageMac({ version, out = resolve(root, "out") } = {}) {
	if (process.platform !== "darwin")
		throw new Error("HitchQuill.app is packaged on a Mac");
	if (!existsSync(resolve(root, "dist/main.mjs")))
		throw new Error("Build the app first: node scripts/build.mjs");
	const electron = resolve(
		dirname(require.resolve("electron/package.json")),
		"dist/Electron.app",
	);
	if (!existsSync(electron))
		throw new Error(
			"Electron is not downloaded: node node_modules/electron/install.js",
		);
	const app = join(out, `${APP_NAME}.app`);
	rmSync(app, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	// ditto keeps the frameworks' symbolic links, which a plain copy breaks.
	execFileSync("ditto", [electron, app]);
	const contents = join(app, "Contents");
	renameSync(
		join(contents, "MacOS/Electron"),
		join(contents, "MacOS", APP_NAME),
	);
	renameHelpers(join(contents, "Frameworks"));
	const resources = join(contents, "Resources");
	rmSync(join(resources, "default_app.asar"), { force: true });
	rmSync(join(resources, "electron.icns"), { force: true });
	cpSync(
		resolve(repo, "apps/hitchquill-code/branding/source/hq/HitchQuill.icns"),
		join(resources, "HitchQuill.icns"),
	);
	const own = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
	const shown = version ?? own.version;
	const info = join(contents, "Info.plist");
	setString(info, "CFBundleExecutable", APP_NAME);
	setString(info, "CFBundleName", APP_NAME);
	setString(info, "CFBundleDisplayName", APP_NAME);
	setString(info, "CFBundleIdentifier", BUNDLE_ID);
	setString(info, "CFBundleIconFile", "HitchQuill.icns");
	setString(info, "CFBundleShortVersionString", shown);
	setString(info, "CFBundleVersion", shown);
	setString(
		info,
		"LSApplicationCategoryType",
		"public.app-category.productivity",
	);
	// The app has no asar; Electron's check of its own default app goes too.
	try {
		plist(info, "Delete :ElectronAsarIntegrity");
	} catch {
		// Not in this Electron.
	}
	setString(
		info,
		"NSCameraUsageDescription",
		"HitchQuill asks before a chat uses the camera.",
	);
	setString(
		info,
		"NSMicrophoneUsageDescription",
		"HitchQuill asks before a chat uses the microphone.",
	);
	appFiles(join(resources, "app"), version);
	return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const app = packageMac({
		version: option("version"),
		out: resolve(option("out", resolve(root, "out"))),
	});
	console.log(app);
}
