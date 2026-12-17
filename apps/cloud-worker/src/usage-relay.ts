import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** The paths the daemon reports model usage on, and checks the person's
 * usage limit before each model call on. Nothing else is relayed. */
const USAGE_PATHS = new Set([
	"/v1/usage/events",
	"/v1/usage/events/batch",
	"/v1/usage/reconcile/keys",
	"/v1/usage/preflight",
	"/v1/usage/reservations/settle",
]);
const MAX_BODY = 1024 * 1024;
/** An artifact the agent publishes (HTML and its files) is bigger than a
 * usage report: the control plane's own limit for one is 24 MiB. */
const MAX_ARTIFACT_BODY = 25 * 1024 * 1024;
const ARTIFACT_UPDATE = /^\/v1\/artifacts\/[A-Za-z0-9_-]{1,64}$/;

/** What the relay passes on, and the largest body it takes for it. Besides
 * usage: publishing an artifact (the daemon's publish_artifact tool), which
 * the control plane keeps private to the task's owner. */
export function relayedRoute(
	method: string | undefined,
	path: string,
): { maxBody: number } | undefined {
	if (method === "POST" && USAGE_PATHS.has(path)) return { maxBody: MAX_BODY };
	if (method === "POST" && path === "/v1/artifacts")
		return { maxBody: MAX_ARTIFACT_BODY };
	if (method === "PUT" && ARTIFACT_UPDATE.test(path))
		return { maxBody: MAX_ARTIFACT_BODY };
	return undefined;
}

/**
 * Passes the daemon's usage reports to the control plane, with the run's
 * worker token, from a loopback address.
 *
 * The daemon only talks plain HTTP to a loopback address (anything else must
 * be HTTPS), and inside the cluster the control plane is plain HTTP. The
 * relay keeps that rule intact: the daemon reports to 127.0.0.1, and only the
 * usage endpoints are forwarded. The server counts what arrives against the
 * task's budget and the person's own limit.
 */
export async function startUsageRelay(options: {
	apiUrl: string;
	workerToken: string;
	fetch?: typeof globalThis.fetch;
	log?: (line: string) => void;
}): Promise<{ url: string; close(): Promise<void> }> {
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const base = options.apiUrl.replace(/\/+$/, "");
	const server: Server = createServer((request, response) => {
		const path = (request.url ?? "/").split("?")[0] ?? "/";
		const route = relayedRoute(request.method, path);
		if (!route) {
			response.writeHead(404).end();
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		request.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > route.maxBody) {
				response.writeHead(413).end();
				request.destroy();
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => {
			if (response.writableEnded) return;
			fetchImpl(`${base}${path}`, {
				method: request.method,
				headers: {
					authorization: `Bearer ${options.workerToken}`,
					"content-type": "application/json",
				},
				body: Buffer.concat(chunks),
			})
				.then(async (upstream) => {
					const text = await upstream.text();
					response
						.writeHead(upstream.status, { "content-type": "application/json" })
						.end(text);
				})
				.catch((error: unknown) => {
					options.log?.(
						`usage relay: ${error instanceof Error ? error.message : String(error)}`,
					);
					response.writeHead(502).end();
				});
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
