import { RequestError } from "./check.js";
import type { Handlers, HostContext } from "./types.js";

/** Runs one request from the page, or refuses it. */
export async function dispatch(
	handlers: Handlers,
	input: unknown,
	context: HostContext,
): Promise<unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new RequestError("Not a request");
	const { kind, ...fields } = input as Record<string, unknown>;
	const entry =
		typeof kind === "string" && Object.hasOwn(handlers, kind)
			? handlers[kind]
			: undefined;
	if (!entry) throw new RequestError("That request is not allowed");
	const params = (entry.check as (input: Record<string, unknown>) => never)(
		fields,
	);
	return (entry.run as (params: never, context: HostContext) => unknown)(
		params,
		context,
	);
}
