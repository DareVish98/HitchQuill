import { describe, expect, it } from "vitest";
import { modelName } from "./parts";

describe("modelName", () => {
	it("says model ids the way people do", () => {
		expect(modelName("claude-opus-5-5")).toBe("Claude Opus 5.5");
		expect(modelName("claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
		expect(modelName("gpt-6-sol")).toBe("GPT-6 Sol");
		expect(modelName("gpt-6.1-sol")).toBe("GPT-6.1 Sol");
	});
	it("leaves ids it does not know as they are", () => {
		expect(modelName("o4")).toBe("o4");
		expect(modelName("model@2026-01")).toBe("model@2026-01");
	});
});
