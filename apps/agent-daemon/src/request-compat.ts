/**
 * Request fields some chat-completions endpoints do not accept. When an
 * endpoint names one in a 400, the request is retried without it and the
 * choice is remembered for that profile + model, so one rejected field costs a
 * single extra request instead of making the model unusable.
 *  - stream_options: Gemini endpoints reject it ("Unknown name stream_options").
 *  - strict tool schemas: some models reject numeric/string constraints such
 *    as `minimum` ("integer types do not support minimum").
 */

type Compat = { noStreamOptions?: boolean; plainSchemas?: boolean };

const compat = new Map<string, Compat>();
const key = (profileId: string, model: string | undefined) =>
	`${profileId}\0${model ?? ""}`;

export function requestCompat(
	profileId: string,
	model: string | undefined,
): Compat {
	return compat.get(key(profileId, model)) ?? {};
}

/** Test hook. */
export function resetRequestCompat(): void {
	compat.clear();
}

/** Called with a 400/422 body. True when it named a field that is now
 * dropped, so the caller should retry once. */
export function recordCompatRejection(
	profileId: string,
	model: string | undefined,
	status: number,
	body: string,
): boolean {
	if (status !== 400 && status !== 422) return false;
	const current = requestCompat(profileId, model);
	// A body about the size of the request is never about a field it should
	// drop: telling the two apart wrongly strips every tool's constraints for the
	// life of the process and wastes a retry on the same oversized request.
	if (
		/context[ _-]?(?:length|window)|maximum context|max(?:_completion)?_tokens|token limit|too many tokens|prompt is too long|reduce the length/i.test(
			body,
		)
	)
		return false;
	// The endpoint has to say the field is the problem ("Unknown name
	// stream_options", "stream_options is not supported"); a body that merely
	// mentions it (an echo of the request) is not an objection to it.
	if (
		!current.noStreamOptions &&
		/(?:unknown name|unrecognized|unsupported|not supported|not allowed|not permitted|invalid|unexpected|extra inputs?)[^.]{0,80}stream_options|stream_options[^.]{0,80}(?:unknown|unrecognized|unsupported|not supported|not allowed|not permitted|invalid|unexpected)/i.test(
			body,
		)
	) {
		compat.set(key(profileId, model), { ...current, noStreamOptions: true });
		return true;
	}
	const keywords =
		"minimum|maximum|minLength|maxLength|pattern|format|minItems|maxItems|exclusive(?:Minimum|Maximum)|multipleOf";
	if (
		!current.plainSchemas &&
		new RegExp(
			// "integer types do not support minimum"
			`(?:integer|number|string|array)s?\\s+types?\\s+(?:do(?:es)? not|don't|cannot)\\s+(?:support|allow)[^.]{0,40}\\b(?:${keywords})\\b` +
				// "schema/tool/parameter ... unsupported ... maximum"
				`|(?:schema|tools?|functions?|parameters?|propert(?:y|ies))[^.]{0,80}(?:do(?:es)? not support|unsupported|not supported|not allowed)[^.]{0,60}\\b(?:${keywords})\\b` +
				// "unsupported keyword maximum in the tool schema"
				`|(?:do(?:es)? not support|unsupported|not supported|not allowed)[^.]{0,40}\\b(?:${keywords})\\b[^.]{0,60}(?:schema|tool|function|parameter)` +
				// "In tools[0].function.parameters: 'format' is not supported"
				`|(?:schema|tools?|functions?|parameters?|propert(?:y|ies))[^.]{0,80}\\b(?:${keywords})\\b['"]?[^.]{0,20}(?:is|are) (?:not supported|unsupported|not allowed)` +
				`|invalid json schema`,
			"i",
		).test(body)
	) {
		compat.set(key(profileId, model), { ...current, plainSchemas: true });
		return true;
	}
	return false;
}

const CONSTRAINTS = new Set([
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"minLength",
	"maxLength",
	"pattern",
	"format",
	"minItems",
	"maxItems",
	"multipleOf",
]);

/** A copy of a JSON schema without validation-only keywords. */
export function plainSchema<T>(value: T): T {
	if (Array.isArray(value)) return value.map(plainSchema) as T;
	if (!value || typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const [name, item] of Object.entries(value)) {
		if (CONSTRAINTS.has(name) && typeof item !== "object") continue;
		out[name] = plainSchema(item);
	}
	return out as T;
}
