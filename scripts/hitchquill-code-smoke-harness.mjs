import { rm } from "node:fs/promises";
import path from "node:path";

/** The only variables the packaged app inherits: what a macOS app needs to
 * find tools and files. Everything else a CI runner or a developer's shell
 * holds (cloud keys, package-registry passwords, provider settings) stays out,
 * so it can neither change the result nor be printed by the app's verbose log. */
const SMOKE_ENVIRONMENT_ALLOWLIST = new Set([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TMPDIR",
	"TZ",
	"TERM",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"__CF_USER_TEXT_ENCODING",
]);

/**
 * Build the child environment for packaged-app smoke tests. The test must be
 * hermetic: a developer's provider configuration must not change its result.
 */
export function createSmokeEnvironment(sourceEnvironment, sessionStorePath) {
	const profileRoot = path.dirname(sessionStorePath);
	return {
		...Object.fromEntries(
			Object.entries(sourceEnvironment).filter(([name]) =>
				SMOKE_ENVIRONMENT_ALLOWLIST.has(name),
			),
		),
		HITCHQUILL_SMOKE_PROVIDER: "fake",
		HITCHQUILL_SESSION_STORE: sessionStorePath,
		HITCHQUILL_STATE_HOME: profileRoot,
		XDG_RUNTIME_DIR: smokeRuntimeDirectory(profileRoot),
		HITCHQUILL_SKIP_DEFAULT_CONFIG: "1",
	};
}

/**
 * What the smoke test may print when it fails. The app's verbose log dumps the
 * shell environment it resolved ("KEY: 'value'" lines); those never leave the
 * test, and neither does any line that names a credential.
 */
export function redactDiagnostics(text) {
	return String(text)
		.split("\n")
		.filter(
			(line) =>
				!/^\s*[A-Za-z_][A-Za-z0-9_]*: '.*',?\s*$/.test(line) &&
				!/(?:TOKEN|PASSWORD|SECRET|API[_-]?KEY|ACCESS[_-]?KEY|CREDENTIAL|_PASS\b)/i.test(
					line,
				),
		)
		.join("\n");
}

export function smokeRuntimeDirectory(profileRoot) {
	// Darwin limits Unix-domain socket paths to roughly 104 bytes. mkdtemp under
	// macOS's resolved TMPDIR already consumes most of that budget before the
	// daemon adds hitchquill-<uid>/<workspace-hash>.sock.
	return process.platform === "darwin"
		? path.join("/tmp", `hitchquill-smoke-${path.basename(profileRoot)}`)
		: path.join(profileRoot, "runtime");
}

/**
 * Remove the temporary profile unless an explicit debugging opt-out is set.
 * Returning the outcome makes this policy directly unit-testable.
 */
export async function cleanupSmokeProfile(profile, options = {}) {
	const preserve = options.leaveRunning || options.keepProfile;
	if (preserve) return { removed: false, profile };
	await Promise.all([
		rm(profile, { recursive: true, force: true }),
		rm(smokeRuntimeDirectory(profile), { recursive: true, force: true }),
	]);
	return { removed: true, profile };
}
