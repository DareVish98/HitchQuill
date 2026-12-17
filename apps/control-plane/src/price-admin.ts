import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** One model's rates, in US dollars per million tokens. */
export const PriceInput = z.object({
	providerId: z.string().trim().min(1).max(100),
	modelId: z.string().trim().min(1).max(200),
	inputPerMillion: z.number().nonnegative().max(100_000),
	outputPerMillion: z.number().nonnegative().max(100_000),
	cacheReadPerMillion: z.number().nonnegative().max(100_000).optional(),
	cacheWritePerMillion: z.number().nonnegative().max(100_000).optional(),
	/** Where the number came from: card, derived or assumed. Informational. */
	basis: z.string().max(40).optional(),
	/** "long" rates apply to prompts over 272,000 tokens; the default covers the rest. */
	contextLength: z.enum(["short", "long"]).default("short"),
	/** The service tier these rates are for (standard, priority, flex...). */
	serviceTier: z
		.string()
		.trim()
		.min(1)
		.max(32)
		.transform((tier) => tier.toLowerCase())
		.default("standard"),
});
export type PriceInput = z.infer<typeof PriceInput>;
export const PriceImport = z.object({
	prices: z.array(PriceInput).min(1).max(1_000),
	/** "replace" changes existing prices; "missing" only fills gaps. */
	mode: z.enum(["replace", "missing"]).default("replace"),
});

export type PriceRow = {
	providerId: string;
	modelId: string;
	inputPerMillion: number;
	outputPerMillion: number;
	cacheReadPerMillion: number;
	cacheWritePerMillion: number;
	effectiveAt: string;
	contextLength: "short" | "long";
	serviceTier: string;
};

export interface PriceAdmin {
	list(tenantId: string): Promise<PriceRow[]>;
	importPrices(
		tenantId: string,
		actorId: string,
		items: PriceInput[],
		mode: "replace" | "missing",
	): Promise<{ added: number; changed: number; unchanged: number }>;
}

const micros = (usd: number) => BigInt(Math.round(usd * 1_000_000));

/** Integer micro-dollars per million tokens, the unit the budget math uses. */
export function priceMicros(item: PriceInput): {
	input: bigint;
	output: bigint;
	cacheRead: bigint;
	cacheWrite: bigint;
} {
	return {
		input: micros(item.inputPerMillion),
		output: micros(item.outputPerMillion),
		// Unstated cache rates follow the usual shape: reads a tenth of the
		// input rate, writes at the input rate.
		cacheRead: micros(item.cacheReadPerMillion ?? item.inputPerMillion * 0.1),
		cacheWrite: micros(item.cacheWritePerMillion ?? item.inputPerMillion),
	};
}

export function samePrice(
	current: {
		input_micros_per_million: string | number | bigint;
		output_micros_per_million: string | number | bigint;
		cache_read_micros_per_million: string | number | bigint;
		cache_write_micros_per_million: string | number | bigint;
	},
	item: PriceInput,
): boolean {
	const next = priceMicros(item);
	return (
		BigInt(current.input_micros_per_million) === next.input &&
		BigInt(current.output_micros_per_million) === next.output &&
		BigInt(current.cache_read_micros_per_million) === next.cacheRead &&
		BigInt(current.cache_write_micros_per_million) === next.cacheWrite
	);
}

/** Prices shipped with the control plane, loaded once for models that have none. */
export async function loadSeedPrices(
	directory = join(dirname(fileURLToPath(import.meta.url)), "../seed"),
): Promise<PriceInput[]> {
	const file =
		process.env.HITCHQUILL_PRICE_SEED_FILE ??
		join(directory, "model-prices.json");
	try {
		const parsed = JSON.parse(await readFile(file, "utf8")) as {
			prices?: unknown;
		};
		return z.array(PriceInput).parse(parsed.prices);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}
