/**
 * Checks for what the page sends. The page is a plain web page with no Node
 * access; each request names a handler and every field it carries is checked
 * here before it reaches the daemon. Unknown fields are dropped.
 */

const ID = /^[A-Za-z0-9_.:-]{1,200}$/;

export class RequestError extends Error {}

export function id(value: unknown, name: string): string {
	if (typeof value !== "string" || !ID.test(value))
		throw new RequestError(`${name} is not a valid id`);
	return value;
}

export function optionalId(value: unknown, name: string): string | undefined {
	return value === undefined || value === null ? undefined : id(value, name);
}

export function text(
	value: unknown,
	name: string,
	options: { max?: number; empty?: boolean } = {},
): string {
	const max = options.max ?? 10_000;
	if (typeof value !== "string") throw new RequestError(`${name} is not text`);
	if (!options.empty && !value.trim())
		throw new RequestError(`${name} is empty`);
	if (value.length > max) throw new RequestError(`${name} is too long`);
	return value;
}

export function optionalText(
	value: unknown,
	name: string,
	max = 10_000,
): string | undefined {
	return value === undefined || value === null
		? undefined
		: text(value, name, { max, empty: true });
}

export function oneOf<T extends string>(
	value: unknown,
	name: string,
	choices: readonly T[],
): T {
	if (
		typeof value !== "string" ||
		!(choices as readonly string[]).includes(value)
	)
		throw new RequestError(`${name} is not valid`);
	return value as T;
}

export function optionalOneOf<T extends string>(
	value: unknown,
	name: string,
	choices: readonly T[],
): T | undefined {
	return value === undefined || value === null
		? undefined
		: oneOf(value, name, choices);
}

export function flag(value: unknown, name: string): boolean {
	if (value === undefined) return false;
	if (typeof value !== "boolean")
		throw new RequestError(`${name} is not yes or no`);
	return value;
}

export function count(
	value: unknown,
	name: string,
	min = 0,
	max = Number.MAX_SAFE_INTEGER,
): number {
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < min ||
		value > max
	)
		throw new RequestError(`${name} is not a valid number`);
	return value;
}

export function list<T>(
	value: unknown,
	name: string,
	item: (entry: unknown, name: string) => T,
	max = 500,
): T[] {
	if (!Array.isArray(value)) throw new RequestError(`${name} is not a list`);
	if (value.length > max)
		throw new RequestError(`${name} has too many entries`);
	return value.map((entry, index) => item(entry, `${name}[${index}]`));
}

export function record(value: unknown, name: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new RequestError(`${name} is not valid`);
	return value as Record<string, unknown>;
}
