/**
 * The admin pages inside HitchQuill Code's Admin screen. A webview has no
 * server cookie, so every `/api` call goes to the app, which makes it with
 * the person's own HitchQuill sign-in. Imported before anything else, so the
 * pages' own `fetch` and `location` work as they do on the website.
 */
type VsCodeApi = { postMessage(message: unknown): void };
declare function acquireVsCodeApi(): VsCodeApi;

export const host: VsCodeApi = acquireVsCodeApi();

type Answer = {
	type: "adminResponse";
	id: number;
	status: number;
	contentType?: string;
	body: string;
};

const waiting = new Map<number, (answer: Answer) => void>();
let next = 0;

window.addEventListener("message", (event: MessageEvent) => {
	const answer = event.data as Answer | undefined;
	if (answer?.type !== "adminResponse") return;
	waiting.get(answer.id)?.(answer);
	waiting.delete(answer.id);
});

const pageFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
	const url =
		typeof input === "string"
			? input
			: input instanceof URL
				? input.pathname + input.search
				: input.url;
	if (!url.startsWith("/api/")) return pageFetch(input, init);
	if (init?.body !== undefined && typeof init.body !== "string")
		throw new Error("Only text can be sent from the Admin screen");
	const id = ++next;
	const headers = new Headers(init?.headers);
	const answer = await new Promise<Answer>((resolve) => {
		waiting.set(id, resolve);
		host.postMessage({
			type: "adminRequest",
			id,
			path: url.slice("/api".length),
			method: init?.method ?? "GET",
			contentType: headers.get("content-type") ?? undefined,
			body: init?.body ?? undefined,
		});
	});
	return new Response(answer.status === 204 ? null : answer.body, {
		status: answer.status,
		headers: answer.contentType ? { "content-type": answer.contentType } : {},
	});
};

// The pages choose their section from the path, as on the website.
if (!window.location.pathname.startsWith("/admin"))
	window.history.replaceState(null, "", "/admin");
document.documentElement.dataset.inApp = "on";
