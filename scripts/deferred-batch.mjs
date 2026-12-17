#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const API = "https://api.openai.com/v1";
const ENDPOINTS = new Set([
	"/v1/responses",
	"/v1/chat/completions",
	"/v1/embeddings",
	"/v1/moderations",
]);

export function validateBatchInput(text) {
	const lines = text.split(/\r?\n/).filter((line) => line.trim());
	if (!lines.length) throw new Error("batch input is empty");
	const ids = new Set();
	let endpoint;
	for (const line of lines) {
		const request = JSON.parse(line);
		if (
			typeof request.custom_id !== "string" ||
			!request.custom_id ||
			ids.has(request.custom_id)
		)
			throw new Error("every batch request needs a unique custom_id");
		if (
			request.method !== "POST" ||
			!ENDPOINTS.has(request.url) ||
			!request.body ||
			typeof request.body !== "object"
		)
			throw new Error("unsupported batch request method, URL, or body");
		if (endpoint && endpoint !== request.url)
			throw new Error("one batch must use one endpoint");
		endpoint = request.url;
		ids.add(request.custom_id);
	}
	return { endpoint, count: lines.length };
}

async function api(path, options = {}, fetchImpl = fetch) {
	const key = process.env.OPENAI_API_KEY;
	if (!key) throw new Error("OPENAI_API_KEY is required");
	const response = await fetchImpl(`${API}${path}`, {
		...options,
		headers: { Authorization: `Bearer ${key}`, ...options.headers },
	});
	if (!response.ok)
		throw new Error(
			`OpenAI Batch API ${response.status}: ${(await response.text()).slice(0, 500)}`,
		);
	return response;
}

export async function submitBatch(text, fetchImpl = fetch) {
	const { endpoint, count } = validateBatchInput(text);
	const form = new FormData();
	form.set("purpose", "batch");
	form.set(
		"file",
		new Blob([text], { type: "application/jsonl" }),
		"hitchquill-batch.jsonl",
	);
	const file = await (
		await api("/files", { method: "POST", body: form }, fetchImpl)
	).json();
	const batch = await (
		await api(
			"/batches",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					input_file_id: file.id,
					endpoint,
					completion_window: "24h",
					metadata: { application: "hitchquill" },
				}),
			},
			fetchImpl,
		)
	).json();
	return {
		id: batch.id,
		status: batch.status,
		count,
		endpoint,
		inputFileId: file.id,
	};
}

export async function batchStatus(id, fetchImpl = fetch) {
	if (!/^batch_[a-zA-Z0-9_-]+$/.test(id)) throw new Error("invalid batch ID");
	return (await api(`/batches/${id}`, {}, fetchImpl)).json();
}

export async function batchResults(id, fetchImpl = fetch) {
	const status = await batchStatus(id, fetchImpl);
	if (!status.output_file_id)
		throw new Error(`batch ${id} has no output file (${status.status})`);
	return (
		await api(
			`/files/${encodeURIComponent(status.output_file_id)}/content`,
			{},
			fetchImpl,
		)
	).text();
}

export function summarizeBatchUsage(text) {
	let inputTokens = 0;
	let outputTokens = 0;
	let completed = 0;
	let failed = 0;
	for (const line of text.split(/\r?\n/).filter((value) => value.trim())) {
		const item = JSON.parse(line);
		if (item.error || (item.response?.status_code ?? 200) >= 400) {
			failed++;
			continue;
		}
		completed++;
		const usage = item.response?.body?.usage ?? {};
		inputTokens += usage.input_tokens ?? usage.prompt_tokens ?? 0;
		outputTokens += usage.output_tokens ?? usage.completion_tokens ?? 0;
	}
	return { completed, failed, inputTokens, outputTokens };
}

async function recordBatch(id, update) {
	if (!/^batch_[a-zA-Z0-9_-]+$/.test(id)) throw new Error("invalid batch ID");
	const root = join(process.cwd(), ".hitchquill", "batches");
	await mkdir(root, { recursive: true });
	const path = join(root, `${id}.json`);
	let previous = {};
	try {
		previous = JSON.parse(await readFile(path, "utf8"));
	} catch {
		/* first observation */
	}
	await writeFile(
		path,
		JSON.stringify(
			{ ...previous, ...update, id, updatedAt: new Date().toISOString() },
			null,
			2,
		),
	);
}

if (
	process.argv[1] &&
	import.meta.url === new URL(`file://${process.argv[1]}`).href
) {
	const [command, argument, output] = process.argv.slice(2);
	try {
		if (command === "submit" && argument) {
			const result = await submitBatch(await readFile(argument, "utf8"));
			await recordBatch(result.id, {
				status: result.status,
				endpoint: result.endpoint,
				requestCounts: { total: result.count },
			});
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		} else if (command === "status" && argument) {
			const result = await batchStatus(argument);
			await recordBatch(result.id, {
				status: result.status,
				endpoint: result.endpoint,
				requestCounts: result.request_counts,
			});
			process.stdout.write(
				`${JSON.stringify({ id: result.id, status: result.status, requestCounts: result.request_counts, errors: result.errors }, null, 2)}\n`,
			);
		} else if (command === "results" && argument && output) {
			const content = await batchResults(argument);
			await writeFile(output, content, { flag: "wx" });
			const usage = summarizeBatchUsage(content);
			await recordBatch(argument, {
				status: "completed",
				usage,
				outputFile: output,
			});
			process.stdout.write(
				`${JSON.stringify({ file: output, usage }, null, 2)}\n`,
			);
		} else {
			throw new Error(
				"usage: deferred-batch.mjs submit INPUT.jsonl | status BATCH_ID | results BATCH_ID OUTPUT.jsonl",
			);
		}
	} catch (error) {
		process.stderr.write(
			`${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exitCode = 1;
	}
}
