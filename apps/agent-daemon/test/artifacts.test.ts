import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEvent, ArtifactPublishResult } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import {
	ARTIFACT_MAX_VERSION_BYTES,
	collectArtifactBundle,
	collectFileBundle,
	macOfficeConverter,
} from "../src/artifacts.js";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

const SERVER = "https://hitchquill.example.test";

type Captured = {
	method: string;
	url: string;
	body?: Record<string, unknown>;
	authorization?: string;
};

/** Minimal in-memory stand-in for the control plane's /v1/artifacts API. */
function fakeArtifactServer() {
	const requests: Captured[] = [];
	const versions = new Map<string, number>();
	let counter = 0;
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const body = init?.body
			? (JSON.parse(String(init.body)) as Record<string, unknown>)
			: undefined;
		requests.push({
			method: init?.method ?? "GET",
			url,
			body,
			authorization: headers.authorization,
		});
		const now = "2026-10-20T12:00:00.000Z";
		const describe = (id: string, extra: Record<string, unknown> = {}) => ({
			id,
			url: `${SERVER}/artifact/${id}`,
			title: body?.title ?? "Existing",
			visibility: body?.visibility ?? "private",
			version: versions.get(id),
			owner: "alice@example.test",
			createdAt: now,
			updatedAt: now,
			...extra,
		});
		if (init?.method === "POST" && url === `${SERVER}/v1/artifacts`) {
			const id = `artifact${String(++counter).padStart(4, "0")}`;
			versions.set(id, 1);
			return new Response(JSON.stringify(describe(id)), { status: 201 });
		}
		const match = url.match(/\/v1\/artifacts\/([^/?]+)$/);
		if (init?.method === "PUT" && match?.[1]) {
			const id = match[1];
			if (!versions.has(id))
				return new Response(JSON.stringify({ error: "artifact not found" }), {
					status: 404,
				});
			versions.set(id, (versions.get(id) ?? 0) + 1);
			return new Response(JSON.stringify(describe(id)));
		}
		const versionsMatch = url.match(/\/v1\/artifacts\/([^/?]+)\/versions$/);
		if ((init?.method ?? "GET") === "GET" && versionsMatch?.[1]) {
			const latest = versions.get(versionsMatch[1]) ?? 1;
			return new Response(
				JSON.stringify({
					live: latest,
					latest,
					versions: Array.from({ length: latest }, (_, index) => ({
						version: latest - index,
						live: latest - index === latest,
						entryPath: "index.html",
						sizeBytes: 10,
						fileCount: 1,
						sha256: "0".repeat(64),
						createdAt: "2026-01-01T00:00:00.000Z",
						createdBy: "alice",
					})),
				}),
			);
		}
		const liveMatch = url.match(/\/v1\/artifacts\/([^/?]+)\/live$/);
		if (init?.method === "POST" && liveMatch?.[1])
			return new Response(
				JSON.stringify({
					...describe(liveMatch[1]),
					version: body?.version,
					latestVersion: versions.get(liveMatch[1]),
				}),
			);
		const visibilityMatch = url.match(/\/v1\/artifacts\/([^/?]+)\/visibility$/);
		if (init?.method === "PATCH" && visibilityMatch?.[1])
			return new Response(
				JSON.stringify({
					id: visibilityMatch[1],
					visibility: body?.visibility,
				}),
			);
		if (init?.method === "DELETE" && match?.[1]) {
			versions.delete(match[1]);
			return new Response(JSON.stringify({ id: match[1], deleted: true }));
		}
		if ((init?.method ?? "GET") === "GET" && url.includes("/v1/artifacts?"))
			return new Response(
				JSON.stringify({
					items: [...versions.keys()].map((id) => describe(id)),
				}),
			);
		return new Response("{}", { status: 404 });
	}) as typeof globalThis.fetch;
	return { fetch, requests, versions };
}

async function workspace(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-artifacts-"));
	await mkdir(join(root, "artifacts", "img"), { recursive: true });
	await writeFile(
		join(root, "artifacts", "report.html"),
		`<!doctype html><html><head><title>Q3 &amp; Q4 Report</title>
<link rel="stylesheet" href="report.css">
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1"></script></head>
<body><img src="img/logo.png"><img src="../secret.png"><a href="#top">top</a></body></html>`,
	);
	await writeFile(
		join(root, "artifacts", "report.css"),
		"body{background:url('img/bg.svg')}",
	);
	await writeFile(join(root, "artifacts", "img", "logo.png"), "png-bytes");
	await writeFile(join(root, "artifacts", "img", "bg.svg"), "<svg/>");
	await writeFile(join(root, "secret.png"), "outside the artifact folder");
	return root;
}

function createServer(
	root: string,
	fetch: typeof globalThis.fetch,
	toolRequest: Record<string, unknown>,
) {
	const messages: Array<Record<string, any>> = [];
	// The fake provider replays these events for every prompt.
	const events = [
		{
			type: "tool_request",
			request: toolRequest,
			reason: "share the report",
		},
		{ type: "done" },
	];
	const server = new AgentServer(
		new DeterministicFakeProvider({ events: events as never }),
		(message) => messages.push(message as Record<string, any>),
		new SessionStore(join(root, "sessions.json")),
		{
			workspaceRoot: root,
			checkpointRoot: join(root, "checkpoints"),
			harnesses: { defaultHarnessId: "native" },
			fetch,
			artifacts: { serverUrl: SERVER, token: "hitchquill-cli.test-token" },
		},
	);
	return { server, messages };
}

const updates = (messages: Array<Record<string, any>>) =>
	messages
		.filter((message) => message.method === "session/update")
		.map((message) => message.params.event);

describe("HitchQuill Artifacts publishing", () => {
	it("finds media a page's script builds from a folder, smallest first", async () => {
		const root = await workspace();
		await mkdir(join(root, "page/media"), { recursive: true });
		await writeFile(join(root, "page/media/a.jpg"), Buffer.alloc(100));
		await writeFile(join(root, "page/media/b.json"), "{}");
		await writeFile(
			join(root, "page/media/big.mp4"),
			Buffer.alloc(ARTIFACT_MAX_VERSION_BYTES),
		);
		await writeFile(
			join(root, "page/show.html"),
			"<title>t</title><video id=v></video><script>const M='media/';v.src=M+'a'+'.mp4';</script>",
		);
		const bundle = await collectArtifactBundle(root, "page/show.html");
		expect(Object.keys(bundle.files).sort()).toEqual([
			"media/a.jpg",
			"media/b.json",
		]);
		expect(bundle.skipped, JSON.stringify(bundle.skipped)).toHaveLength(1);
		expect(bundle.skipped[0]).toMatch(/media\/big\.mp4 .*256 MiB/);
	});

	it("collects the entry and referenced local assets only", async () => {
		const root = await workspace();
		const bundle = await collectArtifactBundle(root, "artifacts/report.html");
		expect(bundle.entryPath).toBe("report.html");
		expect(bundle.title).toBe("Q3 & Q4 Report");
		expect(Object.keys(bundle.files).sort()).toEqual([
			"img/bg.svg",
			"img/logo.png",
			"report.css",
		]);
		expect(bundle.sources[0]).toBe("artifacts/report.html");
		expect(bundle.skipped).toEqual([
			"../secret.png (outside the artifact folder)",
		]);
		await expect(collectArtifactBundle(root, "../escape.html")).rejects.toThrow(
			/outside the workspace/,
		);
		await expect(
			collectArtifactBundle(root, join(tmpdir(), "elsewhere.html")),
		).rejects.toThrow(/outside the workspace/);
		await expect(
			collectArtifactBundle(root, "artifacts/setup.exe"),
		).rejects.toThrow(/programs can't be published/);
	});

	it("leaves files the Office apps can't open to the download page", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-mac-office-"));
		await writeFile(join(root, "deck.key"), "x");
		expect(
			await macOfficeConverter(join(root, "deck.key"), root),
		).toBeUndefined();
	});

	it("wraps any other file in a page with a download and a preview", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-file-bundle-"));
		await writeFile(join(root, "My Deck (v2).pptx"), "pptx-bytes");
		await writeFile(join(root, "notes.csv"), "a,b\n<1>,2\n");
		const deck = await collectFileBundle(
			root,
			"My Deck (v2).pptx",
			async () => undefined,
		);
		expect(deck.entryPath).toBe("index.html");
		expect(Object.keys(deck.files)).toEqual(["files/My-Deck-v2-.pptx"]);
		expect(deck.files["files/My-Deck-v2-.pptx"]?.contentType).toBeUndefined();
		expect(deck.html).toContain('href="files/My-Deck-v2-.pptx?download=1"');
		expect(deck.sources).toEqual(["My Deck (v2).pptx"]);
		const csv = await collectFileBundle(root, "notes.csv");
		expect(csv.html).toContain("&lt;1&gt;,2");
		const rendered = await collectFileBundle(
			root,
			"My Deck (v2).pptx",
			async (_source, dir) => {
				const out = join(dir, "x.pdf");
				await writeFile(out, "%PDF-");
				return out;
			},
		);
		expect(Object.keys(rendered.files)).toContain("files/My-Deck-v2-.pptx.pdf");
		expect(rendered.html).toContain("Open preview");
		expect(rendered.html).toContain(
			`<meta name="hitchquill-inline-pdf" content="files/My-Deck-v2-.pptx.pdf">`,
		);
	});

	it("requires approval, publishes, emits the artifact event and republishes to the same id", async () => {
		const root = await workspace();
		const backend = fakeArtifactServer();
		const { server, messages } = createServer(root, backend.fetch, {
			id: "publish-1",
			tool: "publishArtifact",
			path: "artifacts/report.html",
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: "r1",
				prompt: "share it",
				permissionMode: "unrestricted",
			},
		});
		await waitFor(() =>
			updates(messages).some((event) => event.type === "approval_request"),
		);
		// Unrestricted mode still asks: publishing leaves the machine.
		expect(backend.requests).toHaveLength(0);
		const approval = updates(messages).find(
			(event) => event.type === "approval_request",
		);
		expect(approval.reason).toContain("artifacts/report.html");
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "approval/decide",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: "publish-1",
				decision: "approve",
			},
		});
		await waitFor(() =>
			updates(messages).some((event) => event.type === "done"),
		);
		expect(backend.requests).toHaveLength(1);
		const [created] = backend.requests;
		expect(created).toMatchObject({
			method: "POST",
			url: `${SERVER}/v1/artifacts`,
			authorization: "Bearer hitchquill-cli.test-token",
		});
		expect(created?.body).toMatchObject({
			title: "Q3 & Q4 Report",
			visibility: "private",
			entryPath: "report.html",
		});
		expect(Object.keys(created?.body?.files as object).sort()).toEqual([
			"img/bg.svg",
			"img/logo.png",
			"report.css",
		]);
		const artifactEvent = updates(messages).find(
			(event) => event.type === "artifact",
		);
		expect(AgentEvent.parse(artifactEvent)).toEqual({
			type: "artifact",
			action: "published",
			sessionId: "s1",
			runId: "r1",
			path: "artifacts/report.html",
			title: "Q3 & Q4 Report",
			url: `${SERVER}/artifact/artifact0001`,
			artifactId: "artifact0001",
			version: 1,
			visibility: "private",
			publishedAt: "2026-10-20T12:00:00.000Z",
		});
		const registry = JSON.parse(
			await readFile(join(root, ".hitchquill", "artifacts.json"), "utf8"),
		);
		expect(registry.artifacts["artifacts/report.html"]).toMatchObject({
			artifactId: "artifact0001",
			serverUrl: SERVER,
		});
		expect(JSON.stringify(registry)).not.toContain("test-token");
		const audit = await readFile(
			join(root, ".hitchquill", "audit.jsonl"),
			"utf8",
		);
		expect(audit).toContain('"action":"artifact.publish"');

		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: "r2",
				prompt: "update it",
				permissionMode: "bypass",
			},
		});
		await waitFor(
			() =>
				updates(messages).filter((event) => event.type === "artifact")
					.length === 2,
		);
		expect(backend.requests[1]).toMatchObject({
			method: "PUT",
			url: `${SERVER}/v1/artifacts/artifact0001`,
		});
		const republished = updates(messages).filter(
			(event) => event.type === "artifact",
		)[1];
		expect(republished).toMatchObject({
			action: "updated",
			artifactId: "artifact0001",
			url: `${SERVER}/artifact/artifact0001`,
			version: 2,
		});
		await server.shutdown();
	});

	it("does not upload when the publish is denied", async () => {
		const root = await workspace();
		const backend = fakeArtifactServer();
		const { server, messages } = createServer(root, backend.fetch, {
			id: "publish-2",
			tool: "publishArtifact",
			path: "artifacts/report.html",
			visibility: "org",
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "share" },
		});
		await waitFor(() =>
			updates(messages).some((event) => event.type === "approval_request"),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "approval/decide",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: "publish-2",
				decision: "deny",
			},
		});
		await waitFor(() =>
			updates(messages).some(
				(event) => event.type === "done" || event.type === "error",
			),
		);
		expect(backend.requests).toHaveLength(0);
		expect(updates(messages).some((event) => event.type === "artifact")).toBe(
			false,
		);
		await server.shutdown();
	});

	it("serves artifact/publish, list and delete RPCs with path containment", async () => {
		const root = await workspace();
		const backend = fakeArtifactServer();
		const { server, messages } = createServer(root, backend.fetch, {
			id: "unused",
			tool: "listDir",
			path: ".",
		});
		const call = async (id: number, method: string, params: unknown) => {
			await server.receive({ jsonrpc: "2.0", id, method, params });
			await waitFor(() => messages.some((message) => message.id === id));
			return messages.find((message) => message.id === id) as {
				result?: any;
				error?: { message: string };
			};
		};
		const escaped = await call(1, "artifact/publish", {
			path: "../outside.html",
		});
		expect(escaped.error?.message).toMatch(/outside the workspace/);
		const published = await call(2, "artifact/publish", {
			path: "artifacts/report.html",
			title: "Shared report",
			visibility: "org",
		});
		expect(ArtifactPublishResult.parse(published.result)).toMatchObject({
			action: "published",
			artifactId: "artifact0001",
			title: "Shared report",
			visibility: "org",
			path: "artifacts/report.html",
		});
		const again = await call(3, "artifact/publish", {
			path: "artifacts/report.html",
		});
		expect(again.result).toMatchObject({
			action: "updated",
			artifactId: "artifact0001",
			version: 2,
		});
		const listed = await call(4, "artifact/list", {});
		expect(listed.result.items).toEqual([
			expect.objectContaining({
				id: "artifact0001",
				path: "artifacts/report.html",
			}),
		]);
		// Public to private and back, with no new version, and the registry follows
		// so the next update does not undo it.
		const madePrivate = await call(51, "artifact/setVisibility", {
			id: "artifact0001",
			visibility: "private",
		});
		expect(madePrivate.result).toEqual({
			id: "artifact0001",
			visibility: "private",
		});
		expect(
			JSON.parse(
				await readFile(join(root, ".hitchquill", "artifacts.json"), "utf8"),
			).artifacts["artifacts/report.html"].visibility,
		).toBe("private");
		// Going back to an older version, without publishing a new one.
		const versionList = await call(53, "artifact/versions", {
			id: "artifact0001",
		});
		expect(versionList.result).toMatchObject({
			id: "artifact0001",
			live: 2,
			latest: 2,
		});
		expect(
			(versionList.result as { versions: unknown[] }).versions,
		).toHaveLength(2);
		const back = await call(54, "artifact/setLiveVersion", {
			id: "artifact0001",
			version: 1,
		});
		expect(back.result).toEqual({
			id: "artifact0001",
			version: 1,
			latestVersion: 2,
		});
		expect(
			(
				await call(55, "artifact/setLiveVersion", {
					id: "artifact0001",
					version: 0,
				})
			).error,
		).toBeTruthy();
		const bad = await call(52, "artifact/setVisibility", {
			id: "artifact0001",
			visibility: "everyone",
		});
		expect(bad.error).toBeTruthy();
		const deleted = await call(5, "artifact/delete", { id: "artifact0001" });
		expect(deleted.result).toEqual({ id: "artifact0001", deleted: true });
		const registry = JSON.parse(
			await readFile(join(root, ".hitchquill", "artifacts.json"), "utf8"),
		);
		expect(registry.artifacts).toEqual({});
		await server.shutdown();
	});

	it("lets a person publish a file from anywhere, and names it by its source", async () => {
		const root = await workspace();
		const elsewhere = await mkdtemp(join(tmpdir(), "hitchquill-documents-"));
		await writeFile(join(elsewhere, "Q3 numbers.csv"), "a,b\n1,2\n");
		const backend = fakeArtifactServer();
		const { server, messages } = createServer(root, backend.fetch, {
			id: "unused",
			tool: "listDir",
			path: ".",
		});
		const call = async (id: number, params: unknown) => {
			await server.receive({
				jsonrpc: "2.0",
				id,
				method: "artifact/publish",
				params,
			});
			await waitFor(() => messages.some((message) => message.id === id));
			return messages.find((message) => message.id === id) as {
				result?: any;
				error?: { message: string };
			};
		};
		const deck = await call(1, { path: join(elsewhere, "Q3 numbers.csv") });
		expect(deck.error).toBeUndefined();
		expect(deck.result.path).toBe(join(elsewhere, "Q3 numbers.csv"));
		// A stand-in file (an exported canvas) is remembered under its source.
		await writeFile(
			join(elsewhere, "export.html"),
			"<title>x</title><p>hi</p>",
		);
		const exported = await call(2, {
			path: join(elsewhere, "export.html"),
			sourcePath: "canvases/overview.canvas.tsx",
		});
		expect(exported.result.path).toBe("canvases/overview.canvas.tsx");
		await server.shutdown();
	});

	it("asks the user to sign in when the server rejects the token", async () => {
		const root = await workspace();
		const messages: Array<Record<string, any>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as Record<string, any>),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				harnesses: { defaultHarnessId: "native" },
				fetch: (async () =>
					new Response(JSON.stringify({ error: "expired" }), {
						status: 401,
					})) as typeof globalThis.fetch,
				artifacts: { serverUrl: SERVER, token: "stale" },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "artifact/publish",
			params: { path: "artifacts/report.html" },
		});
		await waitFor(() => messages.some((message) => message.id === 1));
		expect(
			messages.find((message) => message.id === 1)?.error?.message,
		).toMatch(/Sign in to HitchQuill Artifacts/);
		expect(
			messages.find(
				(message) => message.method === "artifact/credentialUpdated",
			)?.params,
		).toEqual({ serverUrl: SERVER, token: null });
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "artifact/signIn",
			params: {},
		});
		await waitFor(() => messages.some((message) => message.id === 2));
		const signIn = messages.find((message) => message.id === 2)?.result;
		const authorize = new URL(signIn.authorizeUrl);
		expect(authorize.origin + authorize.pathname).toBe(
			`${SERVER}/auth/cli/authorize`,
		);
		expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
		expect(authorize.searchParams.get("redirect_uri")).toMatch(
			/^http:\/\/127\.0\.0\.1:\d+\/callback$/,
		);
		await server.shutdown();
	});
});

describe("network failures", () => {
	it("say why the server couldn't be reached instead of 'fetch failed'", async () => {
		const { describeNetworkFailure } = await import("../src/artifacts.js");
		const failure = (code: string, message = "boom") =>
			Object.assign(new TypeError("fetch failed"), {
				cause: { code, message },
			});
		const url = "https://hitchquill.example.com";
		expect(describeNetworkFailure(url, failure("ENOTFOUND"))).toContain(
			"doesn't resolve",
		);
		expect(describeNetworkFailure(url, failure("ECONNRESET"))).toContain(
			"cut off",
		);
		expect(
			describeNetworkFailure(url, failure("UNABLE_TO_GET_ISSUER_CERT_LOCALLY")),
		).toContain("NODE_EXTRA_CA_CERTS");
		expect(
			describeNetworkFailure(url, failure("UND_ERR_CONNECT_TIMEOUT")),
		).toContain("in time");
		const message = describeNetworkFailure(url, failure("EWEIRD", "odd"));
		expect(message).toContain("hitchquill.example.com");
		expect(message).toContain("odd (EWEIRD)");
		expect(message).not.toContain("fetch failed");
	});
});

describe("artifact sign-in callback", () => {
	it("explains a network failure during the token exchange instead of 'fetch failed'", async () => {
		const { ArtifactClient } = await import("../src/artifacts.js");
		const client = new ArtifactClient(
			"https://hitchquill.example.com",
			undefined,
			(async () => {
				throw Object.assign(new TypeError("fetch failed"), {
					cause: {
						code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
						message: "unable to verify the first certificate",
					},
				});
			}) as typeof fetch,
			() => undefined,
		);
		const { authorizeUrl } = await client.beginSignIn();
		const authorize = new URL(authorizeUrl);
		const redirect = new URL(authorize.searchParams.get("redirect_uri") ?? "");
		redirect.search = new URLSearchParams({
			state: authorize.searchParams.get("state") ?? "",
			code: "abc",
		}).toString();
		const response = await fetch(redirect);
		const page = await response.text();
		client.dispose();
		expect(response.status).toBe(400);
		expect(page).toContain("hitchquill.example.com");
		expect(page).toContain("certificate");
		expect(page).not.toContain("fetch failed");
		// Apostrophes arrive escaped, not stripped ("Couldn't" -> "Couldnt").
		expect(page).toContain("Couldn&#39;t reach");
	});
});
