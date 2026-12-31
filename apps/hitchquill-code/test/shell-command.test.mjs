import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const compile = (url) => {
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(readFileSync(url, "utf8"), {
			loader: "ts",
			format: "cjs",
			target: "node20",
		}).code,
	)(require, module, module.exports);
	return module.exports;
};
// Shared with the HitchQuill app, which writes the same command.
const s = compile(
	new URL("../../../packages/core/src/shell-command.ts", import.meta.url),
);

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "hitchquill-shim-"));
	const cli = join(
		root,
		"HitchQuill Code.app/Contents/Resources/app/extensions/hitchquill/cli/hqai",
	);
	mkdirSync(join(cli, ".."), { recursive: true });
	writeFileSync(cli, "#!/bin/sh\necho bundled\n", { mode: 0o755 });
	const binDir = join(root, "home/.local/bin");
	return {
		root,
		cli,
		binDir,
		shim: join(binDir, "hqai"),
		env: { PATH: `${binDir}:/usr/bin` },
		home: join(root, "home"),
		// Not the real /Applications: an app installed on this Mac would win.
		applications: join(root, "Applications"),
	};
}

test("a fresh install writes an executable launcher that points at the bundled CLI", async () => {
	const f = fixture();
	try {
		const result = await s.installShim(f);
		assert.equal(result.status, "installed");
		assert.equal(result.onPath, true);
		const text = readFileSync(f.shim, "utf8");
		assert.ok(text.includes(f.cli));
		assert.ok(text.includes("hitchquill-shim-version"));
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("running it again with nothing changed writes nothing", async () => {
	const f = fixture();
	try {
		await s.installShim(f);
		assert.equal((await s.installShim(f)).status, "current");
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("a stale launcher (the app moved) is rewritten", async () => {
	const f = fixture();
	try {
		await s.installShim(f);
		const moved = join(
			f.root,
			"Elsewhere/HitchQuill Code.app/Contents/Resources/app/extensions/hitchquill/cli/hqai",
		);
		mkdirSync(join(moved, ".."), { recursive: true });
		writeFileSync(moved, "#!/bin/sh\n", { mode: 0o755 });
		const result = await s.installShim({ ...f, cli: moved });
		assert.equal(result.status, "updated");
		assert.ok(readFileSync(f.shim, "utf8").includes(moved));
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("a hitchquill the app did not write is never overwritten", async () => {
	const f = fixture();
	try {
		mkdirSync(f.binDir, { recursive: true });
		writeFileSync(f.shim, "#!/bin/sh\necho mine\n", { mode: 0o755 });
		const result = await s.installShim(f);
		assert.equal(result.status, "foreign");
		assert.equal(readFileSync(f.shim, "utf8"), "#!/bin/sh\necho mine\n");
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("a link to some other hitchquill (an npm install) is left alone", async () => {
	const f = fixture();
	try {
		mkdirSync(f.binDir, { recursive: true });
		symlinkSync("../lib/node_modules/@hitchquill/cli/dist/index.js", f.shim);
		const result = await s.installShim(f);
		assert.equal(result.status, "foreign");
		assert.equal(
			readlinkSync(f.shim),
			"../lib/node_modules/@hitchquill/cli/dist/index.js",
		);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("both apps write the same command, which tries the HitchQuill app first", async () => {
	const f = fixture();
	try {
		const app = join(
			f.root,
			"Elsewhere/HitchQuill.app/Contents/Resources/app/dist/cli/hqai",
		);
		mkdirSync(join(app, ".."), { recursive: true });
		writeFileSync(app, "#!/bin/sh\necho app\n", { mode: 0o755 });
		// HitchQuill Code writes it, then the app, then HitchQuill Code again.
		assert.equal((await s.installShim(f)).status, "installed");
		assert.equal((await s.installShim({ ...f, cli: app })).status, "updated");
		const text = readFileSync(f.shim, "utf8");
		assert.equal((await s.installShim(f)).status, "current");
		assert.equal((await s.installShim({ ...f, cli: app })).status, "current");
		assert.deepEqual(s.shimTargets(text), [
			join(
				f.applications,
				"HitchQuill.app/Contents/Resources/app/dist/cli/hqai",
			),
			join(
				f.home,
				"Applications/HitchQuill.app/Contents/Resources/app/dist/cli/hqai",
			),
			app,
			join(
				f.applications,
				"HitchQuill Code.app/Contents/Resources/app/extensions/hitchquill/cli/hqai",
			),
			join(
				f.home,
				"Applications/HitchQuill Code.app/Contents/Resources/app/extensions/hitchquill/cli/hqai",
			),
			f.cli,
		]);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("the command runs the first app that is installed, and says so when none is", async () => {
	const f = fixture();
	try {
		const { execFileSync } = await import("node:child_process");
		await s.installShim(f);
		assert.equal(execFileSync(f.shim, { encoding: "utf8" }), "bundled\n");
		rmSync(f.cli);
		assert.throws(
			() => execFileSync(f.shim, { encoding: "utf8", stdio: "pipe" }),
			/no HitchQuill app was found/,
		);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("a version 1 shim, which ran one app only, becomes the shared one", async () => {
	const f = fixture();
	try {
		mkdirSync(f.binDir, { recursive: true });
		writeFileSync(
			f.shim,
			`#!/bin/sh\n# hitchquill-shim-version: 1\nCLI='${f.cli}'\nexec "$CLI" "$@"\n`,
			{ mode: 0o755 },
		);
		assert.equal((await s.installShim(f)).status, "updated");
		assert.ok(readFileSync(f.shim, "utf8").includes("for CLI in"));
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("a link the installer made to the bundled launcher is replaced by the launcher", async () => {
	const f = fixture();
	try {
		mkdirSync(f.binDir, { recursive: true });
		const old = join(
			f.root,
			"Old/Contents/Resources/app/extensions/hitchquill/cli/hqai",
		);
		symlinkSync(old, f.shim);
		const result = await s.installShim(f);
		assert.equal(result.status, "updated");
		assert.ok(readFileSync(f.shim, "utf8").includes(f.cli));
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("a build without the bundled CLI reports it instead of writing", async () => {
	const f = fixture();
	try {
		const result = await s.installShim({ ...f, cli: join(f.root, "nope") });
		assert.equal(result.status, "unavailable");
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("advice names the PATH line when the folder is missing from PATH, and an older hqai that comes first", async () => {
	const f = fixture();
	try {
		const elsewhere = join(f.root, "npm/bin");
		mkdirSync(elsewhere, { recursive: true });
		writeFileSync(join(elsewhere, "hqai"), "#!/bin/sh\n");
		chmodSync(join(elsewhere, "hqai"), 0o755);
		const result = await s.installShim({
			...f,
			env: { PATH: `${elsewhere}:/usr/bin` },
		});
		const advice = s.pathAdvice(result, f.home);
		assert.ok(advice.includes('export PATH="$HOME/.local/bin:$PATH"'));
		assert.ok(advice.includes(join(elsewhere, "hqai")));
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

/** A fake `npm install -g @hitchquill/cli` under an nvm-style prefix. */
function fakeNpmInstall(home, version = "v20.1.0", name = "@hitchquill/cli") {
	const prefix = join(home, ".nvm/versions/node", version);
	const pkg = join(prefix, "lib/node_modules/@hitchquill/cli");
	mkdirSync(join(pkg, "dist"), { recursive: true });
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name }));
	writeFileSync(join(pkg, "dist/index.js"), "#!/usr/bin/env node\n");
	mkdirSync(join(prefix, "bin"), { recursive: true });
	symlinkSync(
		"../lib/node_modules/@hitchquill/cli/dist/index.js",
		join(prefix, "bin/hqai"),
	);
	return { prefix, pkg, link: join(prefix, "bin/hqai") };
}

test("an old npm install of the CLI is uninstalled, in every nvm Node version", async () => {
	const f = fixture();
	try {
		const a = fakeNpmInstall(f.home, "v20.1.0");
		const b = fakeNpmInstall(f.home, "v22.2.0");
		const asked = [];
		const result = await s.removeOldNpmCli({
			env: { PATH: `${join(a.prefix, "bin")}:/usr/bin` },
			home: f.home,
			uninstall: async (prefix) => {
				asked.push(prefix);
				return undefined;
			},
		});
		assert.deepEqual(
			asked.sort(),
			[realpathSync(a.prefix), realpathSync(b.prefix)].sort(),
		);
		assert.equal(result.removed.length, 2);
		assert.deepEqual(result.failed, []);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("when npm cannot uninstall it, the link and package folder are removed directly", async () => {
	const f = fixture();
	try {
		const a = fakeNpmInstall(f.home);
		const result = await s.removeOldNpmCli({
			env: { PATH: `${join(a.prefix, "bin")}:/usr/bin` },
			home: f.home,
			uninstall: async () => "npm is not installed",
		});
		assert.equal(result.removed.length, 1);
		assert.throws(() => readlinkSync(a.link));
		assert.throws(() => readFileSync(join(a.pkg, "package.json")));
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("a hqai that is not the @hitchquill/cli package is never touched", async () => {
	const f = fixture();
	try {
		const other = fakeNpmInstall(f.home, "v20.1.0", "something-else");
		mkdirSync(f.binDir, { recursive: true });
		writeFileSync(f.shim, "#!/bin/sh\necho mine\n", { mode: 0o755 });
		let asked = 0;
		const result = await s.removeOldNpmCli({
			env: { PATH: `${f.binDir}:${join(other.prefix, "bin")}:/usr/bin` },
			home: f.home,
			uninstall: async () => {
				asked += 1;
				return undefined;
			},
		});
		assert.equal(asked, 0);
		assert.deepEqual(result, { removed: [], failed: [] });
		assert.equal(readFileSync(f.shim, "utf8"), "#!/bin/sh\necho mine\n");
		assert.ok(readFileSync(join(other.pkg, "package.json"), "utf8"));
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("after the npm install is removed, the launcher is what the terminal runs", async () => {
	const f = fixture();
	try {
		const a = fakeNpmInstall(f.home);
		const env = { PATH: `${join(a.prefix, "bin")}:${f.binDir}:/usr/bin` };
		await s.removeOldNpmCli({
			env,
			home: f.home,
			uninstall: async () => "no npm",
		});
		const result = await s.installShim({ ...f, env });
		assert.equal(result.status, "installed");
		assert.equal(result.shadowedBy, undefined);
		assert.equal(s.pathAdvice(result, f.home), undefined);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("the bundled launcher tells the app's Node where node-pty lives", () => {
	const script = readFileSync(
		new URL("../../../scripts/bundle-cli.mjs", import.meta.url),
		"utf8",
	);
	assert.match(
		script,
		/export NODE_PATH="\$CONTENTS\/Resources\/app\/node_modules\.asar/,
	);
});

test("the packaged-app smoke test never rewrites the person's hqai command", () => {
	const source = readFileSync(
		new URL("../extension/src/extension.ts", import.meta.url),
		"utf8",
	);
	const start = source.indexOf("async function keepHitchQuillCommandCurrent");
	const body = source.slice(start, source.indexOf("installShim({", start));
	assert.ok(body.includes("process.env.HITCHQUILL_SMOKE_PROVIDER"));
	assert.ok(
		body.indexOf("HITCHQUILL_SMOKE_PROVIDER") < body.indexOf("removeOldNpmCli"),
	);
});

test("hitchquill, hitchq and hquill run the same CLI, and a name already taken is left alone", async () => {
	const f = fixture();
	try {
		mkdirSync(f.binDir, { recursive: true });
		writeFileSync(join(f.binDir, "hitchq"), "#!/bin/sh\necho someone else\n");
		const result = await s.installShim(f);
		assert.equal(result.status, "installed");
		for (const name of ["hitchquill", "hquill"])
			assert.ok(readFileSync(join(f.binDir, name), "utf8").includes(f.cli));
		assert.equal(
			readFileSync(join(f.binDir, "hitchq"), "utf8"),
			"#!/bin/sh\necho someone else\n",
		);
		assert.equal((await s.installShim(f)).status, "current");
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});
