import { PromptParams, ToolRequest } from "@hitchquill/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildToolRequest, toolsForPrompt } from "../src/provider.js";

const ACTIONS = [
	"create",
	"status",
	"message",
	"start",
	"cancel",
	"rename",
	"delete",
	"fork",
	"rewind",
	"compact",
	"set_permission_mode",
	"archive",
	"unarchive",
	"pin",
	"unpin",
	"mark_read",
	"mark_unread",
	"move_to_folder",
	"remove_from_folder",
];

describe("ChatTask chat-management actions", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("offers every action the protocol accepts, and nothing it rejects", () => {
		// The lean toolset reaches ChatTask through call_tool; the full one lists it.
		vi.stubEnv("HITCHQUILL_TOOLSET", "full");
		const prompt = PromptParams.parse({
			sessionId: "s",
			prompt: "hi",
			context: [],
			images: [],
		});
		const tool = toolsForPrompt(prompt).find(
			(item) => item.function.name === "ChatTask",
		);
		expect(tool).toBeDefined();
		const parameters = tool?.function.parameters as {
			properties: { action: { enum: string[] } };
		};
		const offered = parameters.properties.action.enum;
		expect(offered).toEqual(ACTIONS);
		for (const action of offered)
			expect(
				ToolRequest.safeParse({ id: "x", tool: "chatTask", action }).success,
			).toBe(true);
		expect(
			ToolRequest.safeParse({ id: "x", tool: "chatTask", action: "nuke" })
				.success,
		).toBe(false);
	});

	it("carries each action's arguments from the model's snake_case names", () => {
		const request = (args: Record<string, unknown>) =>
			buildToolRequest("ChatTask", "call-1", args);
		expect(
			request({ action: "rename", chat_id: "c1", title: "New name" }),
		).toMatchObject({ action: "rename", chatId: "c1", title: "New name" });
		expect(
			request({
				action: "rewind",
				chat_id: "c1",
				message_id: "m9",
				restore_code: true,
			}),
		).toMatchObject({ messageId: "m9", restoreCode: true });
		expect(
			request({ action: "fork", chat_id: "c1", message_id: "m2" }),
		).toMatchObject({ action: "fork", messageId: "m2" });
		expect(
			request({
				action: "set_permission_mode",
				chat_id: "c1",
				permission_mode: "review",
			}),
		).toMatchObject({ permissionMode: "review" });
		expect(
			request({
				action: "move_to_folder",
				chat_id: "c1",
				folder: "MR Reviews",
			}),
		).toMatchObject({ action: "move_to_folder", folder: "MR Reviews" });
	});

	it("rejects a looser permission mode before it reaches the daemon", () => {
		expect(() =>
			buildToolRequest("ChatTask", "call-2", {
				action: "set_permission_mode",
				chat_id: "c1",
				permission_mode: "unrestricted",
			}),
		).toThrow();
	});
});
