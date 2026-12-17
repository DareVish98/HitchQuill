#!/usr/bin/env node
// Probe which prompt-cache wire formats a Databricks workspace honours.
//
// Sends a few small (~5K token, max 8 output tokens) identical request pairs
// per model family and reports cached/cache-write tokens from each response.
// The token is obtained in-process from the Databricks CLI and never printed.
//
// Usage:
//   node scripts/probe-prompt-cache.mjs [--profile <cli profile>] \
//     [--host https://<workspace>] [--claude <endpoint>] [--gpt <endpoint>]
//
// Defaults: profile from DATABRICKS_CONFIG_PROFILE or "DEFAULT". The Claude
// endpoint must be given (--claude, or HITCHQUILL_MODEL); the GPT endpoint
// defaults to the first READY "gpt" serving endpoint.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

const run = promisify(execFile);
const args = new Map();
for (let i = 2; i < process.argv.length; i += 2)
	args.set(process.argv[i]?.replace(/^--/, ""), process.argv[i + 1]);
const profile =
	args.get("profile") ?? process.env.DATABRICKS_CONFIG_PROFILE ?? "DEFAULT";

async function token() {
	const { stdout } = await run(
		"databricks",
		["auth", "token", "--profile", profile, "--output", "json"],
		{ timeout: 15_000, maxBuffer: 1024 * 1024 },
	);
	const value = JSON.parse(stdout);
	if (!value.access_token) throw new Error("Databricks CLI returned no token");
	return value.access_token;
}

async function host() {
	if (args.get("host")) return args.get("host").replace(/\/+$/, "");
	const { stdout } = await run(
		"databricks",
		["auth", "describe", "--profile", profile, "--output", "json"],
		{ timeout: 15_000, maxBuffer: 1024 * 1024 },
	).catch(() => ({ stdout: "{}" }));
	const value = JSON.parse(stdout);
	const found = value?.details?.host ?? value?.host;
	if (!found) throw new Error("Pass --host https://<workspace>");
	return String(found).replace(/\/+$/, "");
}

const bearer = await token();
const workspace = await host();
const headers = {
	authorization: `Bearer ${bearer}`,
	"content-type": "application/json",
};

async function endpoints() {
	const response = await fetch(`${workspace}/api/2.0/serving-endpoints`, {
		headers,
	});
	if (!response.ok) return [];
	const value = await response.json();
	return (value.endpoints ?? [])
		.filter((item) => item.state?.ready === "READY")
		.map((item) => item.name);
}

const names = await endpoints();
const pick = (pattern) => names.find((name) => pattern.test(name));
// Claude: the endpoint you chat with (--claude, or HITCHQUILL_MODEL when it is a
// Claude endpoint). Auto-picking was unsafe: listed endpoints can be retired
// (an older Claude endpoint returned 404).
const configuredClaude =
	args.get("claude") ??
	(/claude/i.test(process.env.HITCHQUILL_MODEL ?? "")
		? process.env.HITCHQUILL_MODEL
		: undefined);
if (configuredClaude && !names.includes(configuredClaude))
	console.error(
		`Warning: ${configuredClaude} is not a READY serving endpoint here.`,
	);
if (!configuredClaude)
	console.error(
		"Skipping Claude variants: pass --claude <endpoint> (the model your chats use).",
	);
const claude = configuredClaude;
const gpt = args.get("gpt") ?? pick(/^databricks-gpt/i) ?? pick(/gpt/i);
const utilityCandidates = names.filter((name) =>
	/haiku|flash|mini|nano|lite/i.test(name),
);

// ~5K tokens so it clears every model's minimum cacheable prefix.
const nonce = randomUUID();
const filler = Array.from(
	{ length: 420 },
	(_, i) =>
		`Rule ${i}: keep the prefix byte-identical across requests (${nonce}).`,
).join("\n");
const system = `You are a cache probe. Reply with "ok".\n${filler}`;

function summarize(usage) {
	if (!usage) return { usage: "missing" };
	return {
		input: usage.prompt_tokens ?? usage.input_tokens,
		cached:
			usage.prompt_tokens_details?.cached_tokens ??
			usage.cache_read_input_tokens,
		cacheWrite:
			usage.prompt_tokens_details?.cache_write_tokens ??
			usage.prompt_tokens_details?.cache_creation_tokens ??
			usage.cache_creation_input_tokens,
		cacheCreation: usage.cache_creation,
		rawKeys: Object.keys(usage),
		detailKeys: Object.keys(usage.prompt_tokens_details ?? {}),
	};
}

async function post(url, body) {
	const response = await fetch(url, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
	const text = await response.text();
	if (!response.ok)
		return { status: response.status, error: text.slice(0, 300) };
	try {
		return { status: response.status, ...summarize(JSON.parse(text).usage) };
	} catch {
		return { status: response.status, error: "non-JSON response" };
	}
}

async function pair(label, url, body) {
	const first = await post(url, body);
	const second = await post(url, body);
	console.log(JSON.stringify({ label, first, second }));
}

const invocations = (name) =>
	`${workspace}/serving-endpoints/${encodeURIComponent(name)}/invocations`;

console.log(
	JSON.stringify({
		workspace: new URL(workspace).hostname,
		claude,
		gpt,
		utilityCandidates,
	}),
);

if (claude) {
	const ask = { role: "user", content: "Reply ok." };
	await pair("claude:openai-plain", invocations(claude), {
		max_tokens: 8,
		messages: [{ role: "system", content: system }, ask],
	});
	await pair("claude:openai-cache_control", invocations(claude), {
		max_tokens: 8,
		messages: [
			{
				role: "system",
				content: [
					{
						type: "text",
						text: `${system}\nvariant-a`,
						cache_control: { type: "ephemeral" },
					},
				],
			},
			ask,
		],
	});
	await pair("claude:openai-cache_control-1h", invocations(claude), {
		max_tokens: 8,
		messages: [
			{
				role: "system",
				content: [
					{
						type: "text",
						text: `${system}\nvariant-a1h`,
						cache_control: { type: "ephemeral", ttl: "1h" },
					},
				],
			},
			ask,
		],
	});
	await pair("claude:openai-prompt_cache_key", invocations(claude), {
		max_tokens: 8,
		prompt_cache_key: nonce.slice(0, 16),
		messages: [{ role: "system", content: `${system}\nvariant-b` }, ask],
	});
	await pair(
		"claude:anthropic-native",
		`${workspace}/serving-endpoints/anthropic/v1/messages`,
		{
			model: claude,
			max_tokens: 8,
			system: [
				{
					type: "text",
					text: `${system}\nvariant-c`,
					cache_control: { type: "ephemeral" },
				},
			],
			messages: [ask],
		},
	);
}

if (gpt) {
	const ask = { role: "user", content: "Reply ok." };
	await pair("gpt:openai-plain", invocations(gpt), {
		max_tokens: 16,
		messages: [{ role: "system", content: `${system}\ngpt-plain` }, ask],
	});
	await pair("gpt:openai-prompt_cache_key", invocations(gpt), {
		max_tokens: 16,
		prompt_cache_key: nonce.slice(0, 16),
		messages: [{ role: "system", content: `${system}\ngpt-key` }, ask],
	});
}
