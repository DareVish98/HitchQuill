/**
 * The text of one string field of a JSON object that is still arriving, so far.
 * A model streams a tool call's arguments as pieces of one JSON object; this
 * lets the chat show a field (a mockup's html) before the object is complete.
 *
 * Reads only the field's own string, decoding escapes. A trailing, unfinished
 * escape (a lone backslash or half a \uXXXX) is left out until the next piece
 * completes it. Returns undefined until the field's opening quote has arrived.
 */
export function partialJsonString(
	source: string,
	key: string,
): string | undefined {
	const pattern = new RegExp(`"${key}"\\s*:\\s*"`, "g");
	let start = -1;
	for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
		// An escaped quote means this is inside another field's string value.
		if (source[match.index - 1] === "\\") continue;
		start = match.index + match[0].length;
		break;
	}
	if (start < 0) return undefined;
	let out = "";
	for (let i = start; i < source.length; i++) {
		const ch = source[i];
		if (ch === '"') return out;
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const next = source[i + 1];
		if (next === undefined) return out;
		if (next === "u") {
			const hex = source.slice(i + 2, i + 6);
			if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) return out;
			out += String.fromCharCode(Number.parseInt(hex, 16));
			i += 5;
			continue;
		}
		const simple: Record<string, string> = {
			n: "\n",
			t: "\t",
			r: "\r",
			b: "\b",
			f: "\f",
			'"': '"',
			"\\": "\\",
			"/": "/",
		};
		out += simple[next] ?? next;
		i += 1;
	}
	return out;
}
