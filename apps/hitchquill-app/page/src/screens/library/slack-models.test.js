import { groupModels, modelDisplayName } from "@media/chat-ui.mjs";
import { describe, expect, it } from "vitest";
import { slackModels } from "./slack-models.js";

describe("the models Slack chats may run on", () => {
	const models = [
		"auto",
		"databricks-claude-opus-5-5",
		"databricks-claude-haiku-4-5",
		"databricks-gpt-5-5",
		"team_dev_claude-opus-5-5",
		"general_use_gpt-5_1",
		"gpt-41",
	].map((id) => ({ id }));

	it("offers Databricks' own endpoints and Auto, one row a model", () => {
		const { top, groups } = groupModels(slackModels(models), "");
		expect(top.map((model) => model.id)).toEqual(["auto"]);
		expect(
			groups.map((group) => [
				group.group,
				group.items.map((model) => modelDisplayName(model.id)),
			]),
		).toEqual([
			["Claude", ["Haiku 4.5", "Opus 5.5"]],
			["OpenAI", ["GPT-5.5"]],
		]);
	});

	it("offers every model when there is no Databricks endpoint", () => {
		const other = [{ id: "auto" }, { id: "gpt-41" }];
		expect(slackModels(other)).toEqual(other);
	});
});
