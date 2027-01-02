/**
 * The Usage page's tree (months → folders → chats → prompts → calls) as the
 * shell's usage tree builds it, from the audit records. Free of files and the
 * daemon, so the preview builds the same tree from made-up records.
 */
import {
	type AuditRecord,
	callMetrics,
	compactTokens,
	costDescription,
	costSummary,
	databricksCost,
	monthKey,
	runLabel,
	runTime,
	runTimeFormat,
	startedMs,
	type UsageNode,
	usageNodeMetrics,
	usageRunFact,
	usd,
} from "./library-usage-core.js";

function auditRow(record: AuditRecord): UsageNode {
	return {
		id: `audit:${record.sessionId}:${record.runId}`,
		label: "Open audit record",
		description: new Date(record.startedAt).toLocaleString(),
		icon: "json",
		command: { command: "reveal" },
	};
}

/** What one run opens to: its tokens, its cache, each model call. */
export function usageRunRows(
	record: AuditRecord,
	fact = usageRunFact(record, []),
): UsageNode[] {
	const { usage } = record;
	return [
		{
			id: `tokens:${record.runId}`,
			label: "Token breakdown",
			description: `${usage.inputTokens.toLocaleString()} in · ${usage.outputTokens.toLocaleString()} out`,
			icon: "symbol-number",
		},
		...(usage.cachedInputTokens !== undefined
			? [
					{
						id: `cache:${record.runId}`,
						label: "Prompt cache",
						description: `${usage.inputTokens ? Math.round((usage.cachedInputTokens / usage.inputTokens) * 100) : 0}% read from cache`,
						icon: "database",
					},
				]
			: []),
		{
			id: `model:${record.runId}`,
			label: "Model calls",
			description: `${usage.modelCalls ?? "?"} · ${record.model ?? "unknown call model"}`,
			icon: "server-process",
		},
		...(record.callEstimates ?? []).map((call, index) => ({
			id: `call:${record.runId}:${index}`,
			...callMetrics(fact.calls[index]),
			label: `Call ${index + 1} · ${call.model}`,
			description: `${call.estimatedCostUsd === null ? "list-rate estimate" : `~${usd(call.estimatedCostUsd)} estimated`} | ${compactTokens(call.inputTokens + call.outputTokens)} tokens`,
			icon: "symbol-number",
		})),
		auditRow(record),
	];
}

/** The shell's usage tree: months → repositories → chats → prompts. */
export function usageNodes(
	records: Array<{ record: AuditRecord; path: string }>,
	issues: UsageNode[],
	root: string,
	now = new Date(),
	/** False leaves out each run's own rows (one per model call, nearly all of
	 * the tree) and marks it `more`: the page asks for them when it is opened. */
	details = true,
): UsageNode[] {
	const time = runTimeFormat();
	const currentMonth = monthKey(now.toISOString());
	const facts = new Map(
		records.map(({ record }) => [record, usageRunFact(record, [])]),
	);
	const metricsFor = (group: Array<{ record: AuditRecord }>) =>
		usageNodeMetrics(
			group.map(({ record }) => facts.get(record) ?? usageRunFact(record)),
		);
	const byMonth = new Map<string, typeof records>();
	for (const item of records) {
		const key = monthKey(item.record.startedAt);
		byMonth.set(key, [...(byMonth.get(key) ?? []), item]);
	}
	if (!byMonth.has(currentMonth)) byMonth.set(currentMonth, []);
	const pendingCostRuns = (byMonth.get(currentMonth) ?? []).filter(
		({ record }) => databricksCost(record) === null,
	).length;
	const allIssues: UsageNode[] = [
		...issues,
		...(pendingCostRuns
			? [
					{
						id: "pending-costs",
						label: "Costs not yet verified",
						description: `${pendingCostRuns} current-month runs are estimates`,
						tooltip:
							"No rate table is set up for this app, so these runs are priced at the model's public list rates. They are estimates, not billed spend.",
						icon: "warning",
					},
				]
			: []),
	];
	const months: UsageNode[] = [...byMonth.entries()]
		.sort(([a], [b]) => b.localeCompare(a))
		.map(([month, items]) => {
			items.sort(
				(a, b) =>
					startedMs(b.record) - startedMs(a.record) ||
					b.record.runId.localeCompare(a.record.runId),
			);
			const monthCost = costSummary(items.map(({ record }) => record));
			const tokens = items.reduce(
				(sum, { record }) =>
					sum + record.usage.inputTokens + record.usage.outputTokens,
				0,
			);
			const byRepository = new Map<string, typeof items>();
			for (const item of items) {
				const repository = item.record.repository ?? "Personal";
				byRepository.set(repository, [
					...(byRepository.get(repository) ?? []),
					item,
				]);
			}
			return {
				id: `month:${month}`,
				label: month === currentMonth ? `This month · ${month}` : month,
				description: `${costDescription(monthCost)} · ${compactTokens(tokens)} processed tokens`,
				icon: "calendar",
				metrics: metricsFor(items),
				children: [...byRepository.entries()].map(([repository, repoItems]) => {
					const byChat = new Map<string, typeof items>();
					for (const item of repoItems)
						byChat.set(item.record.sessionId, [
							...(byChat.get(item.record.sessionId) ?? []),
							item,
						]);
					const repoTokens = repoItems.reduce(
						(sum, { record }) =>
							sum + record.usage.inputTokens + record.usage.outputTokens,
						0,
					);
					return {
						id: `repository:${month}:${repository}`,
						label:
							repository.split(/[\\/]/).filter(Boolean).at(-1) ?? repository,
						description: `${costDescription(costSummary(repoItems.map(({ record }) => record)))} | ${compactTokens(repoTokens)} tokens`,
						tooltip: repository,
						icon: "repo",
						metrics: metricsFor(repoItems),
						children: [...byChat.entries()].map(([sessionId, requests]) => {
							const chatCost = costSummary(
								requests.map(({ record }) => record),
							);
							const chatTokens = requests.reduce(
								(sum, { record }) =>
									sum + record.usage.inputTokens + record.usage.outputTokens,
								0,
							);
							const title =
								requests.find(({ record }) => record.title)?.record.title ||
								"Untitled chat";
							return {
								id: `chat:${month}:${sessionId}`,
								label: title.replace(/\s+/g, " ").slice(0, 70),
								description: `${costDescription(chatCost)} | ${compactTokens(chatTokens)} tokens`,
								tooltip: `${requests.length} prompts this month · ${chatTokens.toLocaleString()} tokens.`,
								icon: "comment-discussion",
								metrics: metricsFor(requests),
								children: requests.map(({ record }, index) => ({
									id: `run:${record.sessionId}:${record.runId}`,
									label: runLabel(
										record,
										requests.slice(index + 1).map((item) => item.record),
									),
									metrics: metricsFor([{ record }]),
									description: `${runTime(record, time)} · ${costDescription(costSummary([record]))} | ${compactTokens(record.usage.inputTokens + record.usage.outputTokens)} tokens`,
									tooltip: `${record.prompt || "Prompt unavailable"}\nCalls: ${record.model ?? "model not recorded"}\n${record.usage.inputTokens.toLocaleString()} input · ${record.usage.outputTokens.toLocaleString()} output · ${record.usage.modelCalls ?? "?"} calls`,
									icon: "symbol-method",
									...(details
										? { children: usageRunRows(record, facts.get(record)) }
										: { children: [auditRow(record)], more: true }),
								})),
							};
						}),
					};
				}),
			};
		});
	return [
		...months,
		{
			id: "pricing-details",
			label: "Pricing & data quality",
			description: allIssues.length
				? `${allIssues.length} item${allIssues.length === 1 ? "" : "s"} to review`
				: "Rate sources",
			icon: allIssues.length ? "warning" : "info",
			children: [
				{
					id: "about",
					label: "How pricing works",
					description: "Model list-rate estimates",
					icon: "info",
					tooltip:
						"USD is estimated from each call's provider-reported tokens at the model's public list rates. Estimates are not billed spend; discounts and credits can change the final bill.",
				},
				...allIssues,
				{
					id: "audit-location",
					label: "Audit files",
					tooltip: `One JSON file per recorded request, in ${root}.`,
					icon: "folder",
					command: { command: "reveal" },
				},
			],
		},
		...(records.length
			? []
			: [
					{
						id: "empty",
						label: "No provider-reported HitchQuill usage recorded yet",
						icon: "info",
					},
				]),
	];
}
