import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const RoutingChain = z.array(z.string().trim().min(1).max(200)).min(1).max(10);
/** Task category -> ordered model chain; the first model is tried first. */
export const RoutingTable = z.object({
	planning: RoutingChain,
	implementation: RoutingChain,
	documentation: RoutingChain,
	exploration: RoutingChain,
	// Finer business task types. A type left out routes like its general category.
	spreadsheet: RoutingChain.optional(),
	document: RoutingChain.optional(),
	presentation: RoutingChain.optional(),
	dashboard: RoutingChain.optional(),
	"campaign-review": RoutingChain.optional(),
	plan: RoutingChain.optional(),
	script: RoutingChain.optional(),
	"quick-answer": RoutingChain.optional(),
});
export type RoutingTableDocument = z.infer<typeof RoutingTable>;

/** The benchmark's routing table, used until an admin saves one. */
export async function loadSeedRoutingTable(
	directory = join(dirname(fileURLToPath(import.meta.url)), "../seed"),
): Promise<RoutingTableDocument | undefined> {
	const file =
		process.env.HITCHQUILL_ROUTING_SEED_FILE ??
		join(directory, "routing-table.json");
	try {
		const parsed = JSON.parse(await readFile(file, "utf8")) as {
			routingTable?: unknown;
		};
		return RoutingTable.parse(parsed.routingTable);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
