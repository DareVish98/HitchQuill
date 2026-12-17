import { describe, expect, it } from "vitest";
import { parseChatFolderSuggestion } from "../src/chat-folder-suggestion.js";

describe("chat folder suggestions", () => {
	it("accepts only offered folder IDs and finite confidence", () => {
		expect(
			parseChatFolderSuggestion('{"folderId":"a","confidence":0.96}', ["a"]),
		).toEqual({ folderId: "a", confidence: 0.96 });
		expect(
			parseChatFolderSuggestion('{"folderId":"other","confidence":1}', ["a"]),
		).toEqual({ folderId: undefined, confidence: 0 });
		expect(parseChatFolderSuggestion("invalid", ["a"])).toEqual({
			confidence: 0,
		});
		expect(
			parseChatFolderSuggestion(
				'```json\n{"folderId":"a","confidence":2}\n```',
				["a"],
			),
		).toEqual({ folderId: "a", confidence: 1 });
	});
});
