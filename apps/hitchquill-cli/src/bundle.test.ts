import { describe, expect, it } from "vitest";
import { bundledApp, plistString, versionLine } from "./bundle.js";

const plist = (name: string, version: string) =>
	`<?xml version="1.0"?><plist><dict><key>CFBundleName</key><string>${name}</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`;

describe("the app a CLI copy ships in", () => {
	it("reads the HitchQuill app's version", () => {
		const reads: string[] = [];
		const app = bundledApp(
			"file:///Applications/HitchQuill.app/Contents/Resources/app/dist/cli/index.js",
			(path) => {
				reads.push(path);
				return plist("HitchQuill", "2.0.60");
			},
		);
		expect(reads).toEqual(["/Applications/HitchQuill.app/Contents/Info.plist"]);
		expect(app).toEqual({
			name: "HitchQuill",
			version: "2.0.60",
			path: "/Applications/HitchQuill.app",
		});
		expect(versionLine("0.1.0", app)).toBe("2.0.60 (HitchQuill) · CLI 0.1.0");
	});

	it("knows HitchQuill Code's copy, even without its Info.plist", () => {
		const app = bundledApp(
			"file:///Applications/HitchQuill%20Code.app/Contents/Resources/app/extensions/hitchquill/cli/index.js",
			() => {
				throw new Error("missing");
			},
		);
		expect(app?.name).toBe("HitchQuill Code");
		expect(app?.version).toBeUndefined();
	});

	it("is nothing for a checkout or an npm install", () => {
		expect(
			bundledApp(
				"/Users/me/.nvm/lib/node_modules/@hitchquill/cli/dist/index.js",
			),
		).toBeUndefined();
		expect(versionLine("0.1.0")).toBe("0.1.0 (hqai, not bundled with an app)");
	});

	it("reads one string from a property list", () => {
		expect(plistString(plist("A", "1.2.3"), "CFBundleShortVersionString")).toBe(
			"1.2.3",
		);
		expect(plistString("", "CFBundleName")).toBeUndefined();
	});
});
