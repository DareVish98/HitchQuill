// ?pick shows a list; otherwise an input that rejects a value without https.
const params = new URLSearchParams(location.search);
const emit = (data) => window.hitchquillPreview.emit(data);
if (params.has("memory")) {
	const line =
		"- Keep merge request descriptions concise: the change, why, and verification.\n";
	const base = `# HitchQuill memory\n\nPreferences **HitchQuill** follows in every chat.\n\n${line.repeat(Number(params.get("lines") ?? 8))}\n\`inline code\` and a [link](https://example.com).\n`;
	emit({
		type: "init",
		kind: "form",
		title: "HitchQuill memory",
		prompt:
			"Preferences HitchQuill should follow in every chat. Keep them short and specific, and do not put passwords or keys here.",
		accept: "Save",
		fields: [
			{
				id: "memory",
				label: "Memory",
				hint: "HitchQuill reads only the first 4,000 characters on each turn. Anything after that is shown in red and is ignored.",
				type: "textarea",
				editor: { limit: 4000 },
				value: base,
				optional: true,
			},
		],
	});
} else if (params.has("orchestration"))
	// The New orchestration form as "Run as orchestration" opens it: the
	// outcome is the plan. Fields mirror MultiChatController.startOrchestration;
	// ?business=1 is the business edition (no model pickers, plainer words).
	emit({
		type: "init",
		kind: "form",
		title: "New orchestration",
		prompt: params.has("business")
			? "HitchQuill will split the work into steps and keep track of them."
			: "The parent splits this into child chats, watches them, and steers when they drift.",
		accept: "Start",
		fields: [
			{
				id: "objective",
				label: params.has("business")
					? "What do you want done?"
					: "Outcome to coordinate",
				hint: "Include what done looks like and anything the chats must not touch.",
				type: "textarea",
				rows: 8,
				value:
					"Carry out this plan:\n\n## Add authorisation to the API\n\n1. Build token auth middleware and protect /users and /orders.\n2. Add roles (admin, member) with a check per route.\n3. Test login, expiry and forbidden cases.\n4. Review the finished change for bugs, gaps and suggestions.",
			},
			{
				id: "permissionMode",
				label: "Permissions",
				hint: "Applies to the parent and every child. Unrestricted never asks before running commands or editing files.",
				type: "select",
				value: params.has("business") ? "acceptEdits" : "review",
				options: [
					{ value: "review", label: "Review each action" },
					{ value: "acceptEdits", label: "Accept edits" },
					{ value: "sandbox", label: "Auto-review / sandbox" },
					{ value: "allowlist", label: "Allowlist" },
					{ value: "unrestricted", label: "Unrestricted" },
				],
			},
			...(params.has("business")
				? []
				: [
						{
							id: "parentModel",
							label: "Parent model",
							hint: "Plans the work, watches the children, and steers them.",
							type: "select",
							value: "databricks-claude-sonnet-5-5",
							options: [
								{
									value: "databricks-claude-sonnet-5-5",
									label: "Claude Sonnet 5.5",
								},
								{
									value: "databricks-claude-opus-5-5",
									label: "Claude Opus 5.5",
								},
							],
						},
						{
							id: "childMode",
							label: "Child models",
							hint: "Which model each child chat runs on.",
							type: "select",
							value: "parent-picks",
							options: [
								{
									value: "parent-picks",
									label: "Parent picks per task (recommended)",
								},
								{ value: "same", label: "Same as the parent" },
								{ value: "fixed", label: "One model for all children" },
							],
						},
					]),
		],
	});
else if (params.has("form"))
	emit({
		type: "init",
		kind: "form",
		title: "Add an MCP server",
		prompt:
			"MCP servers give the agent extra tools. HitchQuill connects and discovers them after you save.",
		accept: "Add server",
		fields: [
			{
				id: "type",
				label: "Kind of server",
				type: "select",
				value: "remote",
				options: [
					{
						value: "remote",
						label: "Remote",
						description: "an HTTPS endpoint",
					},
					{
						value: "local",
						label: "Local",
						description: "a command and its arguments",
					},
					{ value: "edit", label: "Edit the MCP JSON file instead" },
				],
			},
			{
				id: "scope",
				label: "Where it applies",
				type: "select",
				value: "user",
				options: [
					{
						value: "user",
						label: "Global",
						description: "all HitchQuill repositories",
					},
					{
						value: "workspace",
						label: "This repository",
						description: "hitchquill",
					},
				],
			},
			{
				id: "id",
				label: "Name",
				hint: "Used by the agent to pick this server's tools.",
				type: "text",
				placeholder: "jira",
				showWhen: { field: "type", notEquals: "edit" },
			},
			{
				id: "url",
				label: "Endpoint URL",
				hint: "HTTPS, without credentials or wildcards.",
				type: "text",
				placeholder: "https://example.com/mcp",
				showWhen: { field: "type", equals: "remote" },
			},
			{
				id: "command",
				label: "Command",
				type: "text",
				placeholder: "npx",
				showWhen: { field: "type", equals: "local" },
			},
			{
				id: "args",
				label: "Arguments",
				hint: "A JSON list of strings.",
				type: "text",
				value: "[]",
				showWhen: { field: "type", equals: "local" },
			},
		],
	});
else if (params.has("signout"))
	// The Library's Sign out row: the same dialog showModalWarning opens.
	emit({
		type: "init",
		kind: "choice",
		title: "Sign out of HitchQuill?",
		prompt:
			"Your chats and files stay on this computer. You will need to sign in again to use HitchQuill's models, usage and connectors.",
		tone: "warning",
		buttons: ["Sign out"],
	});
else if (params.has("choice"))
	emit({
		type: "init",
		kind: "choice",
		title: "Revoke this command permission?",
		prompt: "git push will ask for approval again in this workspace.",
		tone: "warning",
		buttons: ["Revoke", "Keep it"],
	});
else if (params.has("weights"))
	emit({
		type: "init",
		kind: "weights",
		title: "Sub-agent model weights",
		prompt:
			"Sub-agents are spread across these model families. A family is a short name the model routing matches (opus, sonnet, gpt…), not a full model id. A higher weight is picked more often.",
		accept: "Save",
		rows: [
			{ family: "opus", weight: 3 },
			{ family: "sonnet", weight: 6 },
			{ family: "gpt", weight: 1 },
		],
	});
else if (params.has("versions"))
	// "Install a different version" from the version card: every release the
	// server still has a signed copy of, newest first, with what changed.
	emit({
		type: "init",
		kind: "pick",
		title: "Install a different version",
		prompt:
			"You have HitchQuill Code 1.1.2. Your chats, settings and sign-ins stay as they are.",
		placeholder: "Filter…",
		accept: "Select",
		items: [
			{
				label: "1.1.2",
				description: "installed",
				detail: "A wait says what it waits for and that it is alive · 16 Nov",
			},
			{
				label: "1.1.1",
				detail: "A history-key failure no longer stops a window · 16 Nov",
			},
			{
				label: "1.1.0",
				detail:
					"Messages sent while a run works: interrupt, change, queue · 16 Nov",
				picked: true,
			},
			{
				label: "1.0.18",
				detail: "Version in the status bar opens its card on click · 16 Nov",
			},
			{
				label: "1.0.16",
				detail:
					"No 'open this website?' question for admin connectors · 15 Nov",
			},
			{
				label: "1.0.15",
				detail: "Everything the keychain held is taken over at once · 15 Nov",
			},
		],
	});
else if (params.has("pick"))
	emit({
		type: "init",
		kind: "pick",
		title: "Manage MCP server",
		prompt: "Choose what to do with atlassian.",
		placeholder: "Filter…",
		accept: "Select",
		items: [
			{ label: "Inspect tools", description: "11 tools" },
			{
				label: "Edit server",
				detail: "Change its address, headers or environment",
			},
			{ label: "", separator: true },
			{ label: "Sign in with browser", description: "OAuth", picked: true },
			{ label: "Set bearer token" },
			{
				label: "Remove server",
				detail: "Forgets the server and its saved sign-in",
			},
		],
	});
else {
	emit({
		type: "init",
		kind: "input",
		title: "Bearer token for atlassian",
		prompt: "Stored in the OS credential store, never in MCP JSON.",
		placeholder: "Token",
		value: "",
		password: true,
		accept: "OK",
	});
	window.addEventListener("message", () => {});
	const original = window.hitchquillPreview.sent;
	setTimeout(() => {
		const last = original?.filter((item) => item.type === "validate").at(-1);
		if (last)
			emit({
				type: "validation",
				id: last.id,
				message: "Paste the token without quotes.",
				error: params.has("error"),
			});
	}, 400);
}
