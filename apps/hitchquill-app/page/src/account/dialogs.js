// The profile menu's actions that open a dialog: model provider setup,
// theme colours, keyboard shortcuts, getting started, support details,
// updates and the usage check. The steps and words follow HitchQuill Code
// (src/productSetup.ts, themeColours.ts, extension.ts); the dialogs are the
// shell's own menus, prompts and forms.

import lightTheme from "@media/hitchquill-light.json";
import darkTheme from "@media/hitchquill-soft-dark.json";
import { INTRO_PARAGRAPHS } from "@shell/businessHomeLogic";
import { SAMPLE_PROMPTS } from "@shell/edition";
import {
	ACCENTS,
	DEFAULT_ACCENT,
	DEFAULT_GREY,
	GREYS,
	themeDifferences,
} from "@shell/themeColors";
import { inBrowserTab } from "../here.js";
import {
	account,
	refreshAccount,
	signIn,
	signInToDatabricks,
	tell,
} from "./index.js";

/** @typedef {import("../context.js").ScreenContext} ScreenContext */

const choseButton = (answer) => Boolean(answer && "index" in answer);

/* ---------- model provider ---------- */

const PROVIDERS = [
	{
		label: "Local model server",
		kind: "local",
		detail:
			"Ollama, LM Studio, vLLM, llama.cpp, or another loopback server · code stays local",
	},
	{
		label: "OpenAI-compatible endpoint",
		kind: "openai-compatible",
		detail:
			"A hosted or self-managed compatible API · selected context is sent to that endpoint",
	},
	{
		label: "Databricks",
		kind: "databricks",
		detail:
			"Your workspace serving endpoint · selected context is sent to that workspace",
	},
];

const LOCAL_PRESETS = [
	{ label: "Ollama", server: "ollama", endpoint: "http://127.0.0.1:11434/v1" },
	{
		label: "LM Studio",
		server: "lm-studio",
		endpoint: "http://127.0.0.1:1234/v1",
	},
	{ label: "vLLM", server: "vllm", endpoint: "http://127.0.0.1:8000/v1" },
	{
		label: "llama.cpp",
		server: "llama-cpp",
		endpoint: "http://127.0.0.1:8080/v1",
	},
	{
		label: "Generic OpenAI-compatible server",
		server: "openai-compatible",
		endpoint: "http://127.0.0.1:8000/v1",
	},
];

/** https, or http for a loopback host (src/productSetup.ts). @param {string} value */
export function secureProviderUrl(value) {
	let url;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (!/^https?:$/.test(url.protocol) || url.username || url.password)
		return false;
	if (url.protocol === "https:") return true;
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	return (
		host === "localhost" ||
		host === "::1" ||
		/^127(?:\.[0-9]{1,3}){3}$/.test(host)
	);
}

const loopback = (value) => {
	try {
		const host = new URL(value).hostname.replace(/^\[|\]$/g, "").toLowerCase();
		return ["localhost", "127.0.0.1", "::1"].includes(host);
	} catch {
		return false;
	}
};

/** Asks a form until it validates or is cancelled. */
async function askForm(context, request, validate) {
	let errors;
	for (;;) {
		const answer = await context.form({
			...request,
			...(errors ? { errors } : {}),
		});
		if (!answer) return undefined;
		errors = validate(answer.values);
		if (!errors) return answer.values;
		request = {
			...request,
			fields: request.fields.map((field) => ({
				...field,
				value: answer.values[field.id] ?? field.value,
			})),
		};
	}
}

async function confirmSent(context, origin, extra = "") {
	const answer = await context.prompt({
		kind: "choice",
		title: "Where your prompts go",
		prompt: `Prompts, explicitly selected repository context, images, and tool results will be sent to ${origin}${extra}.`,
		buttons: ["I understand"],
		tone: "warning",
	});
	return choseButton(answer);
}

/** The choice and its details for each kind; undefined when cancelled. */
async function providerChoice(context, kind, current) {
	if (kind === "local") {
		const picked = await context.menu({
			title: "Choose a local model server",
			items: LOCAL_PRESETS.map((preset) => ({
				label: preset.label,
				description: preset.endpoint,
				...(current.kind === "local" && current.localServer === preset.server
					? { badge: "Current" }
					: {}),
			})),
		});
		if (typeof picked !== "number") return undefined;
		const preset = LOCAL_PRESETS[picked];
		const values = await askForm(
			context,
			{
				title: `${preset.label} OpenAI-compatible endpoint`,
				prompt:
					"HitchQuill only connects to the server; it never downloads model weights.",
				accept: "Continue",
				fields: [
					{
						id: "baseUrl",
						label: "Endpoint",
						type: "text",
						value:
							current.kind === "local" && current.localServer === preset.server
								? current.baseUrl
								: preset.endpoint,
					},
				],
			},
			(answer) => {
				try {
					return /^https?:$/.test(new URL(answer.baseUrl).protocol)
						? undefined
						: { baseUrl: "Use an HTTP or HTTPS URL." };
				} catch {
					return { baseUrl: "Enter a valid URL." };
				}
			},
		);
		if (!values) return undefined;
		const baseUrl = values.baseUrl.trim();
		const external = !loopback(baseUrl);
		if (external) {
			const answer = await context.prompt({
				kind: "choice",
				title: "Use an external model server?",
				prompt: `External model endpoint ${new URL(baseUrl).hostname} can receive source code, prompts, and tool results. Only continue if the server and network are trusted.`,
				buttons: ["Use this server"],
				tone: "warning",
			});
			if (!choseButton(answer)) return undefined;
		}
		return {
			provider: "local",
			localServer: preset.server,
			baseUrl,
			...(external ? { allowExternal: true } : {}),
		};
	}
	if (kind === "openai-compatible") {
		const values = await askForm(
			context,
			{
				title: "OpenAI-compatible endpoint",
				accept: "Continue",
				fields: [
					{
						id: "baseUrl",
						label: "Base URL",
						type: "text",
						value:
							current.kind === "openai-compatible"
								? current.baseUrl
								: "https://api.openai.com/v1",
					},
					{
						id: "apiKey",
						label: "API key",
						hint: current.hasApiKey
							? "Leave blank to keep the stored key. Stored in the operating system's credential store."
							: "Leave blank if the endpoint needs none. Stored in the operating system's credential store.",
						type: "password",
						optional: true,
					},
				],
			},
			(answer) =>
				secureProviderUrl(answer.baseUrl.trim())
					? undefined
					: { baseUrl: "Use HTTPS, or HTTP only for a loopback host." },
		);
		if (!values) return undefined;
		const baseUrl = values.baseUrl.trim();
		if (
			!(await confirmSent(
				context,
				new URL(baseUrl).origin,
				". HitchQuill telemetry does not capture prompt or source content by default",
			))
		)
			return undefined;
		return {
			provider: "openai-compatible",
			baseUrl,
			...(values.apiKey?.trim() ? { apiKey: values.apiKey.trim() } : {}),
		};
	}
	const values = await askForm(
		context,
		{
			title: "Connect Databricks",
			prompt:
				"HitchQuill sends your prompts to a model serving endpoint in this workspace.",
			accept: "Continue",
			fields: [
				{
					id: "host",
					label: "Workspace URL",
					hint: "For example https://your-workspace.cloud.databricks.com",
					type: "text",
					value:
						current.databricksHost ||
						"https://your-workspace.cloud.databricks.com",
				},
				{
					id: "auth",
					label: "How to sign in",
					type: "select",
					value: current.databricksAuth ?? "oauth-user",
					options: [
						{ value: "oauth-user", label: "Browser sign-in (recommended)" },
						{ value: "cli", label: "Databricks CLI profile" },
						{ value: "pat", label: "Personal access token" },
					],
				},
				{
					id: "profile",
					label: "CLI profile",
					type: "text",
					value: current.databricksCliProfile || "DEFAULT",
					showWhen: { field: "auth", equals: "cli" },
				},
				{
					id: "token",
					label: "Personal access token",
					hint: "Stored in the operating system's credential store.",
					type: "password",
					optional: current.hasApiKey && current.databricksAuth === "pat",
					showWhen: { field: "auth", equals: "pat" },
				},
			],
		},
		(answer) => {
			if (!secureProviderUrl(answer.host?.trim() ?? ""))
				return { host: "Use HTTPS, or HTTP only for a loopback host." };
			if (
				answer.auth === "pat" &&
				!answer.token?.trim() &&
				!(current.hasApiKey && current.databricksAuth === "pat")
			)
				return { token: "Enter the personal access token." };
			return undefined;
		},
	);
	if (!values) return undefined;
	const host = values.host.trim();
	if (
		!(await confirmSent(
			context,
			new URL(host).origin,
			" and the selected serving endpoint",
		))
	)
		return undefined;
	return {
		provider: "databricks",
		databricksHost: host,
		databricksAuth: values.auth,
		...(values.auth === "cli" ? { databricksCliProfile: values.profile } : {}),
		...(values.auth === "pat"
			? values.token?.trim()
				? { apiKey: values.token.trim() }
				: { keepKey: true }
			: {}),
	};
}

/** "Model provider": choose where prompts go, save it, restart, then check
 * it answers (src/productSetup.ts runProviderSetup). @param {ScreenContext} context */
export async function setupProvider(context) {
	const current = (account() ?? (await refreshAccount())).provider ?? {};
	const picked = await context.menu({
		title: "Set up HitchQuill",
		placeholder: "Choose where prompts and selected context will be processed",
		items: PROVIDERS.map((provider) => ({
			label: provider.label,
			detail: provider.detail,
			...(provider.kind === current.kind ? { badge: "Current" } : {}),
		})),
	});
	if (typeof picked !== "number") return;
	const choice = await providerChoice(context, PROVIDERS[picked].kind, current);
	if (!choice) return;
	context.toast("Saving the provider and restarting the agent…");
	try {
		await context.request("account.provider.save", choice);
	} catch (error) {
		tell(`Couldn't save the provider. ${error.message}`, { tone: "error" });
		return;
	}
	if (
		choice.provider === "databricks" &&
		choice.databricksAuth === "oauth-user"
	)
		await signInToDatabricks();
	await checkProvider(context);
	await refreshAccount();
}

/** Tests the provider and says how it went, with Retry and setup on failure. */
export async function checkProvider(context) {
	let result;
	try {
		result = await context.request("account.provider.test");
	} catch (error) {
		result = { ok: false, message: error.message, issues: [] };
	}
	if (!result.ok) {
		tell(
			[result.message, ...(result.issues ?? [])].filter(Boolean).join(" · "),
			{
				tone: "error",
				source: "Model provider",
				popup: true,
				// The provider is set up at the computer, not from a browser tab.
				actions: [
					{ label: "Retry", run: () => checkProvider(context) },
					...(inBrowserTab()
						? []
						: [
								{
									label: "Open provider setup",
									run: () => setupProvider(context),
								},
							]),
				],
			},
		);
		return false;
	}
	await context.request("account.provider.done").catch(() => undefined);
	tell(
		`Provider ready${result.model ? `: ${result.model}` : ""}${result.latencyMs ? ` (${result.latencyMs} ms)` : ""}.`,
		{
			source: "Model provider",
			popup: true,
			actions: [
				{
					label: "Start a chat",
					run: () => context.navigate("workspace", { newChat: true }),
				},
			],
		},
	);
	return true;
}

/* ---------- theme colours ---------- */

/** The person's accent and grey as CSS variables over the shipped themes.
 * @param {{ accent?: string, grey?: string } | undefined} choice */
export function applyThemeColours(choice) {
	const accent =
		choice?.accent && choice.accent in ACCENTS ? choice.accent : DEFAULT_ACCENT;
	const grey =
		choice?.grey && choice.grey in GREYS ? choice.grey : DEFAULT_GREY;
	let style = document.getElementById("hq-theme-colours");
	if (!style) {
		style = document.createElement("style");
		style.id = "hq-theme-colours";
		document.head.append(style);
	}
	const css = [];
	for (const [mode, base] of [
		["dark", darkTheme.colors],
		["light", lightTheme.colors],
	]) {
		const changes = themeDifferences(base, mode, { accent, grey });
		const vars = Object.entries(changes).map(
			([key, value]) => `\t--vscode-${key.replaceAll(".", "-")}: ${value};`,
		);
		if (vars.length)
			css.push(`:root[data-theme="${mode}"] {\n${vars.join("\n")}\n}`);
	}
	style.textContent = css.join("\n");
}

/** "Theme colours": an accent, then a grey (src/themeColours.ts). */
export async function chooseThemeColours(context) {
	const current = account()?.themeColours ?? {};
	const mode =
		document.documentElement.dataset.theme === "light" ? "light" : "dark";
	const choose = async (
		title,
		placeholder,
		options,
		selected,
		fallback,
		look,
		about,
	) => {
		const keys = Object.keys(options);
		const picked = await context.menu({
			title,
			placeholder,
			items: keys.map((key) => ({
				label: options[key].label,
				swatches: look(options[key]),
				...(about(key) ? { description: about(key) } : {}),
				...(key === selected
					? { badge: "Current" }
					: key === fallback
						? { badge: "Default" }
						: {}),
			})),
		});
		return typeof picked === "number" ? keys[picked] : undefined;
	};
	const accent = await choose(
		"Accent colour",
		"Buttons, links, focus and the selected row. Step 1 of 2.",
		ACCENTS,
		current.accent ?? DEFAULT_ACCENT,
		DEFAULT_ACCENT,
		(option) => [option[mode].base ?? "#888"],
		(key) =>
			key === "amber"
				? "Also what HitchQuill uses for what is waiting on you"
				: undefined,
	);
	if (!accent) return;
	const greyAbout = {
		graphite: "Soft near-black; warm paper in light",
		charcoal: "A neutral grey",
		slate: "Cool, blue-tinted",
		stone: "Warm",
		ink: "Near black",
	};
	const grey = await choose(
		"Grey",
		"Every surface, line and text colour. Step 2 of 2.",
		GREYS,
		current.grey ?? DEFAULT_GREY,
		DEFAULT_GREY,
		(option) => {
			const c = option[mode];
			return [c.activity, c.editor, c.side, c.border, c.muted].filter(
				(value) => typeof value === "string",
			);
		},
		(key) => greyAbout[key],
	);
	if (!grey) return;
	await context.request("account.setThemeColours", { accent, grey });
	applyThemeColours({ accent, grey });
	await refreshAccount();
}

/* ---------- keyboard shortcuts ---------- */

export async function showShortcuts(context) {
	const mac = context.info.platform === "darwin";
	const mod = mac ? "⌘" : "Ctrl+";
	const rows = [
		["Search chats, screens and Library", `${mod}K`],
		["Back", mac ? "⌘[" : "Alt+Left"],
		["Forward", mac ? "⌘]" : "Alt+Right"],
		["Send the message", "Enter"],
		["New line in the message", "Shift+Enter"],
		["Close a menu or dialog", "Escape"],
	];
	await context.menu({
		title: "Keyboard shortcuts",
		items: rows.map(([label, keys]) => ({ label, badge: keys })),
	});
}

/* ---------- getting started ---------- */

export async function gettingStarted(context) {
	const answer = await context.prompt({
		kind: "choice",
		title: "Getting started",
		prompt: [
			INTRO_PARAGRAPHS.about,
			INTRO_PARAGRAPHS.connectors,
			INTRO_PARAGRAPHS.model,
		].join("\n\n"),
		buttons: ["Try a sample", "Connect your tools"],
		tone: "info",
	});
	if (!answer || !("index" in answer)) return;
	if (answer.index === 1) {
		context.navigate("library", { tab: "connectors" });
		return;
	}
	const picked = await context.menu({
		title: "Pick something to try",
		placeholder: "Choose a sample",
		items: SAMPLE_PROMPTS.map((label) => ({ label })),
	});
	if (typeof picked !== "number") return;
	context.navigate("workspace", { newChat: true });
	await navigator.clipboard
		.writeText(SAMPLE_PROMPTS[picked])
		.catch(() => undefined);
	tell(
		"The sample is on your clipboard. Paste it into the message box and press Enter.",
	);
}

/* ---------- help ---------- */

export async function copySupportDetails(context) {
	try {
		const reply = await context.request("account.copySupportDetails");
		// From a browser tab the details come back here, for this tab's own
		// clipboard.
		if (typeof reply?.text === "string")
			await navigator.clipboard.writeText(reply.text);
		tell("Copied. Paste it into a message to the HitchQuill team.");
	} catch (error) {
		tell(`Couldn't copy the details. ${error.message}`, { tone: "error" });
	}
}

/** "Install 'hqai' command": puts the terminal command on the PATH. */
export async function installShellCommand(context) {
	try {
		const reply = await context.request("account.installShellCommand");
		tell(reply?.message ?? "Installed. Open a new terminal tab and run: hqai", {
			source: "hqai command",
			...(reply?.tone === "warning" ? { tone: "warning" } : {}),
		});
	} catch (error) {
		tell(`Couldn't install the hqai command. ${error.message}`, {
			tone: "error",
		});
	}
}

/** "Check for updates": what the update source says for this build. */
export async function checkForUpdates(context) {
	context.toast("Checking for updates…");
	const result = await context
		.request("account.updates.check")
		.catch((error) => ({ status: "failed", message: error.message }));
	if (result.status === "no-source")
		tell(
			"This install has no update source. Download new versions from the HitchQuill releases page.",
			{ source: "Updates" },
		);
	else if (result.status === "no-keys")
		tell(
			"This build has no update signing key, so it can't verify updates. Reinstall the latest release.",
			{ tone: "warning", source: "Updates" },
		);
	else if (result.status === "up-to-date")
		tell("HitchQuill is up to date for this rollout.", { source: "Updates" });
	else if (result.status === "available")
		tell(`HitchQuill ${result.version} is available.`, {
			source: "Updates",
			popup: true,
			sticky: true,
			actions: [
				...(result.install
					? [
							{
								label: "Install",
								run: () => installUpdate(context, result.version),
							},
						]
					: result.download
						? [
								{
									label: "Download",
									run: () =>
										context.request("account.updates.open", {
											which: "download",
										}),
								},
							]
						: []),
				...(result.notes
					? [
							{
								label: "What's new",
								run: () =>
									context.request("account.updates.open", { which: "notes" }),
							},
						]
					: []),
			],
		});
	else
		tell(`Couldn't check for updates: ${result.message}`, {
			tone: "warning",
			source: "Updates",
			actions: [{ label: "Try again", run: () => checkForUpdates(context) }],
		});
}

/** Downloads the new version in the background; the footer then offers
 * "Restart to update", and so does this notice. */
async function installUpdate(context, version) {
	context.toast(`Downloading HitchQuill ${version}…`);
	try {
		await context.request("app.update.install");
		tell(`HitchQuill ${version} is ready.`, {
			source: "Updates",
			popup: true,
			actions: [
				{
					label: "Restart now",
					run: () => context.request("app.update.restart"),
				},
			],
		});
	} catch (error) {
		tell(`Couldn't install the update: ${error.message}`, {
			tone: "warning",
			source: "Updates",
			actions: [
				{
					label: "Download instead",
					run: () =>
						context.request("account.updates.open", { which: "download" }),
				},
			],
		});
	}
}

export async function openDashboard(context) {
	try {
		await context.request("account.openDashboard");
	} catch (error) {
		tell(error.message, { tone: "warning" });
	}
}

/** "Check my usage against the dashboard". */
export async function reconcileUsage(context) {
	context.toast("Checking your usage against the HitchQuill dashboard…");
	try {
		const result = await context.request("account.reconcileUsage");
		if (result.signedOut)
			tell(
				inBrowserTab()
					? "Sign in to HitchQuill on the computer to check your usage against the dashboard."
					: "Sign in to HitchQuill to check your usage against the dashboard.",
				{
					actions: inBrowserTab()
						? []
						: [{ label: "Sign in", run: () => signIn() }],
				},
			);
		else
			tell(
				result.differing
					? `Checked ${result.checked} runs: ${result.differing} differed, ${result.sent} sent again${result.failed ? `, ${result.failed} could not be sent` : ""}.`
					: `Checked ${result.checked} runs: the dashboard matches.`,
				{ source: "Usage" },
			);
	} catch (error) {
		tell(`Couldn't check your usage. ${error.message}`, { tone: "warning" });
	}
}
