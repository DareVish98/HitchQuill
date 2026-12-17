import { describe, expect, it } from "vitest";
import { economyCandidates } from "../src/auto-model-routing.js";

describe("economy routing", () => {
	it("orders eligible models by price while excluding materially weaker rated models", () => {
		const result = economyCandidates({
			availableModels: ["provider/luna", "provider/sol", "provider/weak"],
			preferences: [{ family: "provider", weight: 1 }],
			priceHints: { luna: 1, sol: 5, weak: 0.1 },
			evaluations: [
				{ model: "provider/luna", quality: 0.85, costPerMillionTokens: 1 },
				{ model: "provider/sol", quality: 0.9, costPerMillionTokens: 5 },
				{ model: "provider/weak", quality: 0.2, costPerMillionTokens: 0.1 },
			],
		});
		expect(result).toEqual(["provider/luna", "provider/sol"]);
	});
});
