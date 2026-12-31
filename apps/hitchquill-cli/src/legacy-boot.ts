import { appEnvDefaults } from "./app-env.js";

// Imported first by the entry point: variables set under Tandem's names
// (TANDEM_*) still apply under HitchQuill's (HITCHQUILL_*) when those are unset.
for (const [key, value] of Object.entries(process.env)) {
	if (!key.startsWith("TANDEM_") || value === undefined) continue;
	const name = `HITCHQUILL_${key.slice("TANDEM_".length)}`;
	if (process.env[name] === undefined) process.env[name] = value;
}

// Then the app's own setup (app-env.ts), under anything set either way.
Object.assign(process.env, appEnvDefaults(process.env));
