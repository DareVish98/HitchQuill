// Library → Slack: which models the Slack chats' model menu offers.

/** The models to offer: Databricks' own endpoints when there are any (the
 * workspace's other serving endpoints are copies or tests of them), and
 * Auto. @param {Array<{ id: string }> | undefined} models */
export function slackModels(models = []) {
	const own = models.filter((model) => /^databricks-/.test(model.id));
	return own.length
		? models.filter((model) => model.id === "auto" || own.includes(model))
		: models;
}
