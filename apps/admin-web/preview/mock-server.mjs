// A stand-in control plane with made-up numbers, for looking at the admin
// pages without a database: `node preview/mock-server.mjs`, then `npm run dev`
// and open http://localhost:4311/admin/users. Nothing here is real data.
import { createServer } from "node:http";

const DAY = 86_400_000;
const now = Date.now();
const people = {
	"11111111-aaaa-4bbb-8ccc-000000000001": {
		name: "pat.rivera@example.com",
		edition: "business",
		scale: 1,
	},
	"11111111-aaaa-4bbb-8ccc-000000000002": {
		name: "sam.okafor@example.com",
		edition: "business",
		scale: 0.6,
	},
	"11111111-aaaa-4bbb-8ccc-000000000003": {
		name: "jo.lindqvist@example.com",
		edition: "developer",
		scale: 1.8,
	},
};

const usd = (n) => String(Math.round(n * 1_000_000));
const daily = (scale) =>
	Array.from({ length: 30 }, (_, i) => {
		const day = new Date(now - (29 - i) * DAY).toISOString().slice(0, 10);
		const weekend = [0, 6].includes(new Date(day).getUTCDay());
		const requests = weekend ? 0 : Math.round((8 + ((i * 7) % 13)) * scale);
		return {
			day,
			costMicros: usd(requests * 0.21),
			tokens: requests * 9400,
			requests,
		};
	});

function detail(id) {
	const person = people[id];
	const days = daily(person.scale);
	const task = [
		["presentation", "Sonnet 5.5"],
		["spreadsheet", "Sonnet 5.5"],
		["document", "Sonnet 5.5"],
		["review", "Opus 5.5"],
		["dashboard", "Sonnet 5.5"],
		["quick", "Haiku 5.5"],
	];
	const modelIds = {
		"Sonnet 5.5": "claude-sonnet-5-5",
		"Opus 5.5": "claude-opus-5-5",
		"Haiku 5.5": "claude-haiku-5-5",
	};
	const activity = Array.from({ length: 16 }, (_, i) => {
		const [category, model] = task[i % task.length];
		const at = new Date(now - i * 47 * 60_000 - 5 * 60_000).toISOString();
		if (i % 5 === 3)
			return {
				at,
				kind: i % 2 ? "mcp" : "skill",
				modelId: modelIds[model],
				name: i % 2 ? "slack" : "deck-builder",
				tokens: 0,
				costMicros: "0",
				latencyMs: 420,
				autoRouted: true,
				escalated: false,
				failed: false,
			};
		return {
			at,
			kind: "model",
			modelId: modelIds[model],
			category,
			tokens: 6000 + ((i * 3717) % 22000),
			costMicros: usd(0.04 + ((i * 17) % 40) / 100),
			latencyMs: 1800 + ((i * 631) % 6000),
			autoRouted: true,
			escalated: i === 6,
			failed: i === 9,
		};
	});
	return {
		range: {
			from: new Date(now - 30 * DAY).toISOString(),
			to: new Date(now).toISOString(),
		},
		userId: id,
		name: person.name,
		daily: days,
		models: [
			{
				modelId: "claude-sonnet-5-5",
				providerId: "databricks",
				costMicros: usd(38.4 * person.scale),
				tokens: Math.round(2_140_000 * person.scale),
				requests: Math.round(171 * person.scale),
			},
			{
				modelId: "claude-opus-5-5",
				providerId: "databricks",
				costMicros: usd(21.9 * person.scale),
				tokens: Math.round(610_000 * person.scale),
				requests: Math.round(34 * person.scale),
			},
			{
				modelId: "claude-haiku-5-5",
				providerId: "databricks",
				costMicros: usd(1.2 * person.scale),
				tokens: Math.round(390_000 * person.scale),
				requests: Math.round(58 * person.scale),
			},
		],
		categories: [
			["presentation", 64, 24.1],
			["spreadsheet", 51, 15.8],
			["document", 43, 11.2],
			["review", 34, 8.6],
			["dashboard", 21, 4.3],
			["quick", 15, 0.9],
		].map(([category, requests, cost]) => ({
			category,
			requests: Math.round(requests * person.scale),
			costMicros: usd(cost * person.scale),
		})),
		features: [
			["mcp", "slack", 38],
			["skill", "deck-builder", 27],
			["mcp", "databricks-sql", 19],
			["mcp", "acme-mcp", 11],
			["tool", "readFile", 96],
		].map(([kind, fid, calls]) => ({
			kind,
			id: fid,
			calls: Math.round(calls * person.scale),
		})),
		activity,
	};
}

const sum = (id) => {
	const d = detail(id);
	const total = (key) => d.daily.reduce((s, x) => s + Number(x[key]), 0);
	return {
		userId: id,
		name: people[id].name,
		edition: people[id].edition,
		costMicros: String(total("costMicros")),
		inputTokens: Math.round(total("tokens") * 0.8),
		outputTokens: Math.round(total("tokens") * 0.2),
		requests: total("requests"),
		// The third person mostly used a model that has no price yet.
		unpricedRequests: id.endsWith("3")
			? total("requests")
			: id.endsWith("2")
				? 5
				: 0,
		topModel: "claude-sonnet-5-5",
		lastActive: new Date(now - 12 * 60_000).toISOString(),
	};
};

// Your usage: a few models over the period, each with its own days.
const OWN_MODELS = [
	["claude-opus-5-5", "databricks", 3423.17, 41592, 0],
	["claude-sonnet-5-5", "databricks", 619.95, 9224, 0],
	["gpt-6-sol", "databricks", 14.14, 910, 0],
	["claude-haiku-5-5", "databricks", 7.21, 579, 0],
	["gemini-pro", "vertex", 5.21, 350, 0],
	["embeddings", "databricks", 0, 68, 68],
];
const SHAPE = [
	90, 170, 154, 317, 180, 40, 25, 145, 234, 175, 328, 263, 56, 38, 234, 370,
	308, 462, 220, 45, 28, 246, 334, 268, 436, 246, 76, 48, 345, 272,
];
function ownDashboard(url) {
	const days = Number(url.searchParams.get("days") ?? 0);
	const first = days
		? new Date(now - days * DAY)
		: new Date(
				Date.UTC(
					new Date(now).getUTCFullYear(),
					new Date(now).getUTCMonth(),
					1,
				),
			);
	const list = [];
	for (let t = first.getTime(); t <= now; t += DAY)
		list.push(new Date(t).toISOString().slice(0, 10));
	const scale = list.length / 30;
	const shape = list.map((_, i) => SHAPE[(i + 30 - (list.length % 30)) % 30]);
	const shapeSum = shape.reduce((a, b) => a + b, 0) || 1;
	const breakdown = OWN_MODELS.map(
		([model_id, provider_id, dollars, calls, unpriced], m) => {
			const cost = dollars * scale * 1_000_000;
			const requests = Math.round(calls * scale);
			const daily = list.map((day, i) => {
				const part = (shape[i] * (1 + 0.11 * Math.sin(i + m))) / shapeSum;
				return {
					day,
					cost_micros: String(Math.round(cost * part)),
					requests: String(Math.round(requests * part)),
					tokens: String(Math.round(requests * part * 92_000)),
				};
			});
			return {
				provider_id,
				model_id,
				cost_micros: String(Math.round(cost)),
				requests: String(requests),
				unpriced_requests: String(Math.round(unpriced * scale)),
				input_tokens: String(requests * 90_000),
				output_tokens: String(requests * 800),
				daily,
			};
		},
	);
	const sumOf = (key) =>
		breakdown.reduce((total, row) => total + Number(row[key]), 0);
	return {
		period: days ? `${days}d` : "month",
		totals: {
			input_tokens: String(sumOf("input_tokens")),
			output_tokens: String(sumOf("output_tokens")),
			cost_micros: String(sumOf("cost_micros")),
			unpriced_requests: String(sumOf("unpriced_requests")),
		},
		breakdown,
		daily: list.map((day, i) => ({
			day,
			cost_micros: String(
				breakdown.reduce((t, r) => t + Number(r.daily[i].cost_micros), 0),
			),
			requests: String(
				breakdown.reduce((t, r) => t + Number(r.daily[i].requests), 0),
			),
			tokens: String(
				breakdown.reduce((t, r) => t + Number(r.daily[i].tokens), 0),
			),
		})),
		denials: String(Math.round(194 * scale)),
		privacy:
			"Operational identifiers and counters only; transcript, message, and tool bodies are not stored.",
	};
}

// Artifacts: yours (some in folders) and what others published. Made up.
const ME = "00000000-0000-4000-8000-0000000000aa";
const artifactFolders = new Set(["Release reviews", "Product notes"]);
const artifacts = [
	[
		"Warehouse latency",
		"The overnight batch finished in 18 minutes.",
		"Release reviews",
		"private",
		ME,
	],
	[
		"Onboarding handbook",
		"Set up a workspace and run a first review.",
		"Product notes",
		"org",
		ME,
	],
	[
		"Service topology",
		"Ingest sends events to the queue; workers write batches.",
		undefined,
		"private",
		ME,
	],
	[
		"Weekly release notes",
		"Bounded retries and clearer failure messages.",
		"Release reviews",
		"private",
		ME,
	],
	[
		"Model cost explorer",
		"Compare spend across projects.",
		undefined,
		"org",
		ME,
	],
	[
		"Connector setup",
		"Choose a provider, pick permissions, check access.",
		"Product notes",
		"private",
		ME,
	],
	[
		"Engineering guide",
		"Shared conventions for reviews and notes.",
		undefined,
		"org",
		"someone-else",
	],
	[
		"Platform health",
		"All four regions are operating normally.",
		undefined,
		"org",
		"someone-else",
	],
].map(([title, description, folder, visibility, ownerId], i) => ({
	id: `art-${i + 1}`,
	url: `https://example.com/a/art-${i + 1}`,
	title,
	description,
	folder,
	visibility,
	ownerId,
	owner: ownerId === ME ? "jane.doe@example.com" : "sam.okafor@example.com",
	version: i + 3,
	latestVersion: i + 3,
	updatedAt: new Date(now - i * DAY).toISOString(),
	createdAt: new Date(now - (i + 20) * DAY).toISOString(),
}));

async function handleArtifacts(request, response, path, url) {
	const reply = (status, body) => {
		response.writeHead(status, { "content-type": "application/json" });
		response.end(JSON.stringify(body));
	};
	if (path === "/v1/artifacts" && request.method === "GET") {
		const scope = url.searchParams.get("scope");
		const items =
			scope === "public"
				? artifacts.filter((a) => a.visibility === "org")
				: artifacts.filter((a) => a.ownerId === ME);
		return reply(200, {
			items: items.map(({ folder, ...rest }) =>
				scope === "mine" && folder ? { ...rest, folder } : rest,
			),
		});
	}
	if (path === "/v1/artifact-folders" && request.method === "GET")
		return reply(200, { folders: [...artifactFolders] });
	if (path === "/v1/artifact-folders" && request.method === "POST") {
		const body = await readBody(request);
		artifactFolders.add(String(body.path));
		return reply(201, { path: body.path });
	}
	if (path === "/v1/artifact-folders" && request.method === "DELETE") {
		artifactFolders.delete(url.searchParams.get("path"));
		return reply(204, {});
	}
	const one = path.match(
		/^\/v1\/artifacts\/([^/]+)\/(folder|visibility|versions|live)$/,
	);
	const item =
		one && artifacts.find((a) => a.id === decodeURIComponent(one[1]));
	if (!item) return false;
	if (one[2] === "versions")
		return reply(200, {
			versions: Array.from({ length: item.latestVersion }, (_, j) => ({
				version: item.latestVersion - j,
				live: item.latestVersion - j === item.version,
				sizeBytes: 180_000 + j * 40_000,
				createdAt: new Date(now - j * DAY).toISOString(),
			})),
		});
	const body = await readBody(request);
	if (one[2] === "folder") item.folder = body.folder ?? undefined;
	if (one[2] === "visibility") item.visibility = body.visibility;
	if (one[2] === "live") item.version = body.version;
	return reply(200, item);
}

const routes = {
	"/auth/me": () => ({
		userId: "00000000-0000-4000-8000-0000000000aa",
		name: "jane.doe@example.com",
		tenantId: "tenant",
		roles: ["admin"],
		teams: [],
		edition: "developer",
		csrfToken: "x",
	}),
	"/health": () => ({
		status: "ok",
		ready: true,
		service: "hitchquill-control-plane",
		database: { ok: true, latencyMs: 1 },
		databaseConfigured: true,
		objectStorageConfigured: false,
		oidcConfigured: false,
	}),
	// What a person sees on Your usage: some models priced, some not yet.
	"/v1/usage/dashboard": (url) => ownDashboard(url),
	"/v1/usage/activity": () => ({
		activity: Array.from({ length: 12 }, (_, i) => ({
			at: new Date(now - i * 9 * 60_000).toISOString(),
			kind: "model",
			modelId: i % 3 === 2 ? "gpt-6-sol" : "global.anthropic.claude-opus-5-5",
			inputTokens: 40_000 + i * 1300,
			outputTokens: 300 + i * 90,
			costMicros: i % 3 === 2 ? "0" : String(180_000 + i * 9_000),
			...(i % 3 === 2 ? { priceUnavailable: true } : {}),
			latencyMs: 2400 + i * 310,
			autoRouted: i % 4 === 0,
			escalated: false,
			failed: i === 7,
		})),
	}),
	// Spend where most calls have no price yet, as it looks before a price is added.
	"/v1/admin/usage/overview": () => ({
		range: {
			from: new Date(now - 30 * DAY).toISOString(),
			to: new Date(now).toISOString(),
		},
		totals: {
			costMicros: "52000",
			inputTokens: 857_000_000,
			outputTokens: 3_800_000,
			cachedTokens: 380_000_000,
			requests: 10_642,
			unpricedRequests: 10_321,
			activeUsers: 1,
			cacheHitRate: 0.444,
		},
		daily: Array.from({ length: 30 }, (_, i) => ({
			day: new Date(now - (29 - i) * DAY).toISOString().slice(0, 10),
			costMicros: i === 27 ? "52000" : "0",
			tokens: i === 27 ? 861_000_000 : 0,
			requests: i === 27 ? 10_642 : 0,
			activeUsers: i === 27 ? 1 : 0,
		})),
	}),
	"/v1/admin/usage/features": () => ({
		editions: [
			{
				edition: "developer",
				costMicros: "853000000",
				requests: 10_498,
				users: 1,
			},
		],
		topMcpServers: [
			{ id: "atlassian", calls: 38, users: 1 },
			{ id: "sourcegraph", calls: 21, users: 1 },
		],
		topSkills: [{ id: "deck-builder", calls: 9, users: 1 }],
		topTools: [
			{ id: "run", calls: 412, users: 1 },
			{ id: "readFile", calls: 301, users: 1 },
		],
	}),
	"/v1/mcp-servers": () => [
		{
			id: "atlassian",
			kind: "mcp",
			name: "Jira and Confluence",
			description: "Search and read Jira issues and Confluence pages.",
			url: "https://mcp.atlassian.com/v1/mcp",
			authType: "oauth",
			defaultEnabled: true,
		},
	],
	// App health: a couple of crashes on an older version. Made up.
	"/v1/admin/health": () => ({
		range: {
			from: new Date(now - 30 * DAY).toISOString(),
			to: new Date(now).toISOString(),
		},
		totals: { events: 3, crashes: 2, startupFailures: 1, usersAffected: 2 },
		daily: [
			{ day: new Date(now - 9 * DAY).toISOString().slice(0, 10), events: 1 },
			{ day: new Date(now - 2 * DAY).toISOString().slice(0, 10), events: 2 },
		],
		versions: [
			{ appVersion: "2.0.1", events: 2, users: 1 },
			{ appVersion: "2.0.0", events: 1, users: 1 },
		],
		users: [
			{
				userId: pat,
				name: "pat.rivera@example.com",
				events: 2,
				lastSeen: new Date(now - 2 * DAY).toISOString(),
				edition: "business",
			},
		],
		causes: [
			{
				signal: "SIGTRAP",
				exitCode: "",
				errorCode: "",
				phase: "render",
				events: 2,
			},
		],
		latest: [
			{
				at: new Date(now - 2 * DAY).toISOString(),
				userId: pat,
				type: "crash",
				appVersion: "2.0.1",
				os: "macOS 26.2",
				exitCode: null,
				signal: "SIGTRAP",
				phase: "render",
				errorCode: null,
			},
		],
	}),
	// What people wrote from the app. Made up.
	"/v1/admin/feedback": () => ({
		feedback: [
			{
				id: "fb-1",
				status: "open",
				userId: pat,
				name: "pat.rivera@example.com",
				edition: "business",
				text: "The weekly summary is great. Could it include last week's numbers for comparison?",
				appVersion: "2.0.1",
				createdAt: new Date(now - 3 * 3600_000).toISOString(),
				replies: [],
			},
			{
				id: "fb-2",
				status: "resolved",
				userId: "11111111-aaaa-4bbb-8ccc-000000000003",
				name: "jo.lindqvist@example.com",
				edition: "developer",
				text: "Switching folders in the chat list was slow on a big repo.",
				appVersion: "2.0.0",
				createdAt: new Date(now - 4 * DAY).toISOString(),
				replies: [],
			},
		],
	}),
	"/v1/harnesses": () => [],
	"/v1/budget-bumps/mine": () => ({ requests: [] }),
	"/v1/admin/usage/users": () => ({ users: Object.keys(people).map(sum) }),
	"/v1/admin/usage/models": () => ({
		models: [
			["claude-sonnet-5-5", "databricks", 91.2, 9_800_000, 412, 0],
			["claude-opus-5-5", "databricks", 44.7, 2_100_000, 96, 0],
			["gpt-6-sol", "databricks", 0, 1_450_000, 188, 188],
			["grok-5", "databricks", 0, 380_000, 41, 41],
		].map(([modelId, providerId, cost, tokens, requests, unpriced]) => ({
			modelId,
			providerId,
			costMicros: String(Math.round(cost * 1_000_000)),
			tokens,
			tokenShare: tokens / 13_730_000,
			requests,
			unpricedRequests: unpriced,
			avgLatencyMs: 2400,
			errorRate: 0.01,
			autoRouteShare: 0.8,
			escalations: 2,
		})),
	}),
	"/v1/admin/usage/activity": (url) => {
		const only = url.searchParams.get("userId");
		const ids = Object.keys(people).filter((id) => !only || id === only);
		const rows = ids.flatMap((id, p) =>
			detail(id).activity.map((item, i) => ({
				...item,
				userId: id,
				name: people[id].name,
				edition: people[id].edition,
				providerId: "databricks",
				source: "agent",
				inputTokens: Math.round(item.tokens * 0.8),
				outputTokens: Math.round(item.tokens * 0.2),
				cachedTokens: 0,
				feature: item.name,
				...(item.kind === "model" && id.endsWith("3")
					? { priceUnavailable: true, modelId: "gpt-6-sol" }
					: {}),
				// stagger people so the feed interleaves
				at: new Date(
					Date.parse(item.at) - p * 17 * 60_000 - i * 11_000,
				).toISOString(),
			})),
		);
		rows.sort((x, y) => Date.parse(y.at) - Date.parse(x.at));
		// The feed lists model calls; connector and tool calls are counted elsewhere.
		return {
			activity: rows.filter((row) => row.kind === "model").slice(0, 200),
		};
	},
};

// ---- usage limits (state kept in memory, so saving and approving work) -----
const MONTH_END = new Date(
	Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1),
);
const limits = {
	developer: {
		enabled: true,
		startingLimitMicros: usd(400),
		requestAmountsMicros: [usd(100), usd(200), usd(400)],
		autoApproveMaxLimitMicros: usd(800),
		minRequestPercent: 40,
		timezone: "UTC",
		version: 0,
	},
	business: {
		enabled: true,
		startingLimitMicros: usd(200),
		requestAmountsMicros: [usd(50), usd(100), usd(200)],
		autoApproveMaxLimitMicros: usd(500),
		minRequestPercent: 40,
		timezone: "UTC",
		version: 0,
	},
	shared: {
		firstWarningPercent: 85,
		secondWarningPercent: 95,
		showRequestAction: true,
		version: 0,
	},
};
const [pat, sam, jo] = Object.keys(people);
const action = (id, actorId, kind, comment, hoursAgo, role = "admin") => ({
	id,
	actorId,
	actorRole: role,
	action: kind,
	stage: 1,
	comment,
	createdAt: new Date(now - hoursAgo * 3_600_000).toISOString(),
});
const bumps = [
	{
		id: "00000000-0000-4000-8000-000000000001",
		requester_id: jo,
		scope_type: "user",
		scope_id: jo,
		amount_micros: usd(200),
		period_type: "monthly",
		reason: "Finishing the Nova migration this week.",
		required_stages: 1,
		current_stage: 1,
		version: 1,
		status: "pending",
		edition: "developer",
		created_at: new Date(now - 5 * 3_600_000).toISOString(),
		actions: [
			action(
				"a1",
				jo,
				"request",
				"Finishing the Nova migration this week.",
				5,
				"user",
			),
		],
		context: {
			limitMicros: usd(800),
			startingLimitMicros: usd(400),
			usedMicros: usd(792),
			usedPercent: 99,
			newLimitMicros: usd(1000),
			earlierApprovedMicros: [usd(400)],
			resetsAt: MONTH_END.toISOString(),
			limitsEnabled: true,
		},
	},
	{
		id: "00000000-0000-4000-8000-000000000002",
		requester_id: sam,
		scope_type: "user",
		scope_id: sam,
		amount_micros: usd(100),
		period_type: "monthly",
		reason: "Preparing the quarterly report for finance.",
		required_stages: 1,
		current_stage: 1,
		version: 1,
		status: "pending",
		edition: "business",
		created_at: new Date(now - 2 * 3_600_000).toISOString(),
		actions: [
			action(
				"a2",
				sam,
				"request",
				"Preparing the quarterly report for finance.",
				2,
				"user",
			),
		],
		context: {
			limitMicros: usd(500),
			startingLimitMicros: usd(200),
			usedMicros: usd(498),
			usedPercent: 99,
			newLimitMicros: usd(600),
			earlierApprovedMicros: [usd(100), usd(100), usd(100)],
			resetsAt: MONTH_END.toISOString(),
			limitsEnabled: true,
		},
	},
	{
		id: "00000000-0000-4000-8000-000000000003",
		requester_id: pat,
		scope_type: "user",
		scope_id: pat,
		amount_micros: usd(100),
		period_type: "monthly",
		reason: "Re-running the linker tests.",
		required_stages: 1,
		current_stage: 1,
		version: 2,
		status: "approved",
		edition: "developer",
		created_at: new Date(now - 30 * 3_600_000).toISOString(),
		actions: [
			action("a3", pat, "request", "Re-running the linker tests.", 30, "user"),
			action(
				"a4",
				"service:usage-limits",
				"approve",
				"New limit is within the developer auto-approve line",
				30,
				"service",
			),
		],
	},
	{
		id: "00000000-0000-4000-8000-000000000004",
		requester_id: sam,
		scope_type: "user",
		scope_id: sam,
		amount_micros: usd(200),
		period_type: "monthly",
		reason: "Extra headroom for a campaign review.",
		required_stages: 1,
		current_stage: 1,
		version: 2,
		status: "denied",
		edition: "business",
		created_at: new Date(now - 70 * 3_600_000).toISOString(),
		actions: [
			action(
				"a5",
				sam,
				"request",
				"Extra headroom for a campaign review.",
				70,
				"user",
			),
			action("a6", pat, "deny", "Please use the shared budget this week.", 60),
		],
	},
];

// Model access: what the admin switched off, and the models people have used.
const memoryPolicy = {
	developer: true,
	business: false,
	version: 0,
	defaults: { developer: true, business: false },
};
const cloudPolicy = {
	commands: "default",
	programs: [],
	logRetentionDays: 7,
	version: 0,
	deploymentAllowsCommands: false,
	remoteTasksEnabled: true,
};
const modelAccess = {
	disabledGroups: [],
	disabledModels: [],
	version: 0,
	groups: [
		["anthropic", "Anthropic", "Claude models", false],
		["openai", "OpenAI", "GPT models", false],
		["google", "Google", "Gemini models", false],
		["xai", "xAI", "Grok models", false],
		["meta", "Meta", "Llama models (open-weights)", true],
		["mistral", "Mistral", "Mistral models (open-weights)", true],
		["deepseek", "DeepSeek", "DeepSeek models (open-weights)", true],
		["qwen", "Qwen", "Qwen models (open-weights)", true],
		[
			"open-other",
			"Other open-source",
			"gpt-oss, Gemma, DBRX and the like",
			true,
		],
	]
		.map(([key, label, description, openSource]) => ({
			key,
			label,
			description,
			openSource,
		}))
		.concat([
			{
				key: "open-source",
				label: "All open-source",
				description: "Every open-weights family above, switched off together",
				openSource: false,
				umbrella: true,
			},
		]),
	catalog: [
		["claude-opus-5-5", "anthropic", 5120],
		["claude-sonnet-5-5", "anthropic", 3980],
		["claude-haiku-5-5", "anthropic", 2210],
		["gpt-5-6-sol", "openai", 640],
		["gemini-3-flash", "google", 410],
		["grok-4", "xai", 95],
		["meta-llama-3-3-70b-instruct", "meta", 120],
		["gpt-oss-120b", "open-other", 44],
	].map(([model, group, calls]) => ({ model, group, calls })),
};

// Admins added on the admin site, and those the server's settings name.
const adminList = {
	emails: ["lee@example.com"],
	version: 1,
	updatedBy: "pat",
	updatedAt: new Date().toISOString(),
	configured: ["pat@example.com"],
};

// People with a limit of their own (user id to their limit and version).
const personal = new Map([
	[
		pat,
		{
			limitMicros: usd(1200),
			version: 1,
			updatedAt: new Date(now - 6 * DAY).toISOString(),
		},
	],
]);

function personLimit(id) {
	const edition = people[id]?.edition ?? "developer";
	const own = personal.get(id);
	const start = limits[edition].startingLimitMicros;
	const bump = bumps
		.filter((row) => row.scope_id === id && row.status === "approved")
		.reduce((sum, row) => sum + Number(row.amount_micros), 0);
	const limit = Number(own?.limitMicros ?? start) + bump;
	const used = Math.round(limit * 0.62);
	return {
		userId: id,
		edition,
		limitsEnabled: limits[edition].enabled,
		editionStartingLimitMicros: start,
		personalLimitMicros: own?.limitMicros ?? null,
		approvedBumpMicros: String(bump),
		limitMicros: String(limit),
		usedMicros: String(used),
		usedPercent: 62,
		autoApproveMaxLimitMicros: limits[edition].autoApproveMaxLimitMicros,
		resetsAt: MONTH_END.toISOString(),
		version: own?.version ?? 0,
	};
}

function readBody(request) {
	return new Promise((resolve) => {
		let text = "";
		request.on("data", (chunk) => {
			text += chunk;
		});
		request.on("end", () => {
			try {
				resolve(text ? JSON.parse(text) : {});
			} catch {
				resolve({});
			}
		});
	});
}

/** Answers the usage-limit endpoints the Budgets page calls, with real behaviour. */
async function handleLimits(request, response, path, url) {
	const reply = (status, body) => {
		setTimeout(() => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(JSON.stringify(body));
		}, delay);
	};
	if (path === "/v1/admin/usage-limits/people" && request.method === "GET")
		return reply(200, {
			people: [...personal].map(([userId, entry]) => ({ userId, ...entry })),
		});
	const one = path.match(/^\/v1\/admin\/usage-limits\/people\/([^/]+)$/);
	if (one && request.method === "GET")
		return reply(200, personLimit(decodeURIComponent(one[1])));
	if (one && request.method === "PUT") {
		const id = decodeURIComponent(one[1]);
		const body = await readBody(request);
		const current = personal.get(id);
		if (
			body.expectedVersion !== undefined &&
			body.expectedVersion !== (current?.version ?? 0)
		)
			return reply(409, { error: "personal limit version conflict" });
		if (body.limitMicros === null) personal.delete(id);
		else
			personal.set(id, {
				limitMicros: body.limitMicros,
				version: (current?.version ?? 0) + 1,
				updatedAt: new Date().toISOString(),
			});
		return reply(200, personLimit(id));
	}
	if (path === "/v1/admin/admins" && request.method === "GET")
		return reply(200, adminList);
	if (path === "/v1/admin/admins" && request.method === "PUT") {
		const body = await readBody(request);
		if (body.expectedVersion !== adminList.version)
			return reply(409, { error: "admin list version conflict" });
		adminList.emails = [...new Set(body.emails ?? [])].sort();
		adminList.version += 1;
		adminList.updatedBy = "pat";
		adminList.updatedAt = new Date().toISOString();
		return reply(200, adminList);
	}
	if (path === "/v1/admin/remote-task-policy" && request.method === "GET")
		return reply(200, cloudPolicy);
	if (path === "/v1/admin/remote-task-policy" && request.method === "PUT") {
		const body = await readBody(request);
		if (body.expectedVersion !== cloudPolicy.version)
			return reply(409, { error: "remote-task-policy version conflict" });
		cloudPolicy.commands = body.commands ?? "default";
		cloudPolicy.programs = [...new Set(body.programs ?? [])];
		cloudPolicy.logRetentionDays = body.logRetentionDays ?? 7;
		cloudPolicy.version += 1;
		cloudPolicy.updatedBy = "pat";
		cloudPolicy.updatedAt = new Date().toISOString();
		return reply(200, cloudPolicy);
	}
	if (path === "/v1/admin/memory-policy" && request.method === "GET")
		return reply(200, memoryPolicy);
	if (path === "/v1/admin/memory-policy" && request.method === "PUT") {
		const body = await readBody(request);
		if (body.expectedVersion !== memoryPolicy.version)
			return reply(409, { error: "memory-policy version conflict" });
		memoryPolicy.developer = body.developer === true;
		memoryPolicy.business = body.business === true;
		memoryPolicy.version += 1;
		memoryPolicy.updatedBy = "pat";
		memoryPolicy.updatedAt = new Date().toISOString();
		return reply(200, memoryPolicy);
	}
	if (path === "/v1/admin/model-controls" && request.method === "GET")
		return reply(200, modelAccess);
	if (path === "/v1/admin/model-controls" && request.method === "PUT") {
		const body = await readBody(request);
		if (body.expectedVersion !== modelAccess.version)
			return reply(409, { error: "model controls version conflict" });
		modelAccess.disabledGroups = body.disabledGroups ?? [];
		modelAccess.disabledModels = body.disabledModels ?? [];
		modelAccess.version += 1;
		modelAccess.updatedBy = "pat";
		modelAccess.updatedAt = new Date().toISOString();
		return reply(200, modelAccess);
	}
	if (path === "/v1/admin/usage-limits" && request.method === "GET")
		return reply(200, limits);
	if (path === "/v1/admin/usage-limits" && request.method === "PUT") {
		const body = await readBody(request);
		for (const key of ["developer", "business", "shared"]) {
			const patch = body[key];
			if (!patch) continue;
			if (
				patch.expectedVersion !== undefined &&
				patch.expectedVersion !== limits[key].version
			)
				return reply(409, { error: "usage limit settings version conflict" });
			const { expectedVersion: _ignored, ...fields } = patch;
			limits[key] = {
				...limits[key],
				...fields,
				version: limits[key].version + 1,
			};
		}
		return reply(200, limits);
	}
	if (path === "/v1/budget-bumps" && request.method === "GET") {
		const all = url.searchParams.get("status") === "all";
		const rows = bumps
			.filter((row) => all || row.status === "pending")
			.sort(
				(a, b) =>
					(a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1),
			);
		return reply(200, { requests: rows });
	}
	const decide = path.match(/^\/v1\/budget-bumps\/([^/]+)\/actions$/);
	if (decide && request.method === "POST") {
		const body = await readBody(request);
		const row = bumps.find((entry) => entry.id === decide[1]);
		if (!row) return reply(404, { error: "budget bump not found" });
		if (row.version !== body.expectedVersion)
			return reply(409, { error: "budget bump version conflict" });
		row.status = body.action === "approve" ? "approved" : "denied";
		row.version += 1;
		row.context = undefined;
		row.actions.push(
			action(
				`a-${row.version}`,
				"00000000-0000-4000-8000-0000000000aa",
				body.action,
				body.comment,
				0,
			),
		);
		return reply(200, row);
	}
	return false;
}

// MOCK_DELAY_MS=3000 slows every answer, to see the loading skeletons;
// MOCK_FAIL=1 makes admin calls fail, to see the error notices.
const delay = Number(process.env.MOCK_DELAY_MS ?? 0);
const failAdmin = process.env.MOCK_FAIL === "1";

createServer((request, response) => {
	const path = (request.url ?? "").split("?")[0];
	if (path.startsWith("/v1/artifact")) {
		handleArtifacts(
			request,
			response,
			path,
			new URL(request.url ?? "", "http://x"),
		).then((handled) => {
			if (handled === false) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: "not in the mock" }));
			}
		});
		return;
	}
	if (
		path.startsWith("/v1/admin/usage-limits") ||
		path.startsWith("/v1/admin/model-controls") ||
		path.startsWith("/v1/admin/remote-task-policy") ||
		path.startsWith("/v1/admin/memory-policy") ||
		path.startsWith("/v1/admin/admins") ||
		(path.startsWith("/v1/budget-bumps") && path !== "/v1/budget-bumps/mine")
	) {
		handleLimits(
			request,
			response,
			path,
			new URL(request.url ?? "", "http://x"),
		).then((handled) => {
			if (handled === false) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: "not in the mock" }));
			}
		});
		return;
	}
	const send = (status, body) => {
		const failing = failAdmin && path.startsWith("/v1/admin/");
		setTimeout(() => {
			response.writeHead(failing ? 500 : status, {
				"content-type": "application/json",
			});
			response.end(
				JSON.stringify(
					failing ? { error: "The mock was told to fail." } : body,
				),
			);
		}, delay);
	};
	const user = path.match(/^\/v1\/admin\/usage\/users\/([^/]+)$/);
	if (user && people[decodeURIComponent(user[1])])
		return send(200, detail(decodeURIComponent(user[1])));
	if (path === "/v1/harness-policy") return send(404, { error: "none" });
	if (routes[path])
		return send(200, routes[path](new URL(request.url ?? "", "http://x")));
	send(404, { error: "not in the mock" });
}).listen(4310, "127.0.0.1", () => console.log("mock control plane on :4310"));
