import "./legacy-boot.js";
import { createApp } from "./app.js";
import { checkProductionEnvironment } from "./production-env.js";
import { UsageStore } from "./usage-store.js";

const port = Number.parseInt(process.env.PORT ?? "4310", 10);

async function main(): Promise<void> {
	if (process.argv[2] === "migrate") {
		const databaseUrl = required("DATABASE_URL");
		const store = new UsageStore(databaseUrl);
		try {
			await store.migrate();
		} finally {
			await store.close();
		}
		return;
	}

	if (process.env.NODE_ENV === "production") checkProductionEnvironment();

	await createApp({
		// Schema changes are a fail-fast pre-deploy Job. Serving pods never race
		// migrations and a failed migration leaves the previous ReplicaSet live.
		migrateDatabase: process.env.HITCHQUILL_MIGRATE_ON_START === "true",
	}).listen({ host: process.env.HOST ?? "0.0.0.0", port });
}

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

main().catch((error) => {
	process.stderr.write(
		`${error instanceof Error ? error.stack : String(error)}\n`,
	);
	process.exitCode = 1;
});
