/**
 * The calls the Admin pages ask the app to make, made with the person's own
 * sign-in: HitchQuill Code's Admin screen and the HitchQuill app's both use
 * this, so the pages reach the server's API and nothing else.
 */

/** A call the Admin page asks the app to make. */
export type AdminRequest = {
	type: "adminRequest";
	id: number;
	path: string;
	method: string;
	contentType?: string;
	body?: string;
};

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

/** Whether the page may ask for this: the server's own API, nothing else. */
export function adminPathAllowed(path: unknown): path is string {
	if (typeof path !== "string" || !path.startsWith("/")) return false;
	if (path.startsWith("//") || path.includes("\\")) return false;
	const bare = path.split(/[?#]/, 1)[0] ?? "";
	if (bare.split("/").some((part) => part === ".." || part === "."))
		return false;
	return bare === "/auth/me" || bare.startsWith("/v1/");
}

/** Makes one call for the page, with the person's sign-in. */
export async function adminCall(
	item: Omit<Partial<AdminRequest>, "type">,
	options: {
		token(): Promise<string | undefined>;
		baseUrl: string;
		fetch?: typeof fetch;
	},
): Promise<{ status: number; contentType?: string; body: string }> {
	const method = String(item.method ?? "GET").toUpperCase();
	if (!adminPathAllowed(item.path) || !METHODS.has(method))
		return {
			status: 400,
			contentType: "application/json",
			body: JSON.stringify({ error: "Admin can't ask for that" }),
		};
	const token = await options.token();
	if (!token)
		return {
			status: 401,
			contentType: "application/json",
			body: JSON.stringify({ error: "Sign in to HitchQuill" }),
		};
	const response = await (options.fetch ?? fetch)(
		`${options.baseUrl}${item.path}`,
		{
			method,
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json",
				...(item.contentType ? { "content-type": item.contentType } : {}),
			},
			...(typeof item.body === "string" && method !== "GET"
				? { body: item.body }
				: {}),
			redirect: "manual",
			signal: AbortSignal.timeout(30_000),
		},
	);
	const body = await response.text();
	// A sign-in from before the app's token could reach the admin API: ask
	// for a fresh sign-in (Admin shows its sign-in), not a raw error.
	if (
		response.status === 403 &&
		body.includes("token scope does not permit this endpoint")
	)
		return {
			status: 401,
			contentType: "application/json",
			body: JSON.stringify({ error: "Sign in again to use Admin" }),
		};
	return {
		status: response.status,
		contentType: response.headers.get("content-type") ?? undefined,
		body,
	};
}
