/**
 * People know models by family and version ("Opus 5.5", "GPT-6.2 Astra"), not
 * by the ids a provider lists ("databricks-claude-opus-5-5"). A copy of the
 * chat's rules in media/chat-ui.mjs, for menus the extension draws itself;
 * test/model-names.test.mjs keeps the two in step.
 */

export function modelDisplayName(value = ""): string {
	if (!value) return "Select model";
	if (/^auto$/i.test(value)) return "Auto";
	const match = value.match(
		/^(?:[a-z][a-z0-9_-]*?[_-](?=(?:claude|gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|meta-llama|qwen|mistral|mixtral)(?:[-_.\d]|$))|databricks-|hitchquill_)?gpt-(\d+)(?:[_.-](\d+))?-(sol|astra|luna|terra)$/i,
	);
	if (match)
		return `GPT-${match[1]}${match[2] ? `.${match[2]}` : ""} ${match[3][0].toUpperCase()}${match[3].slice(1)}`;
	// Claude family ids arrive in several spellings: "team_claude-opus-5-5",
	// "databricks-claude-sonnet-4-5", "claude-3-5-haiku". People know them by
	// family and version.
	const claude =
		value.match(
			/(?:^|[_/.-])claude-(opus|sonnet|haiku|fable)-(\d+)(?:[-._](\d+))?(?:$|[-_@])/i,
		) ??
		value.match(/(?:^|[_/.-])claude-(\d+)(?:[-._](\d+))?-(opus|sonnet|haiku)/i);
	if (claude) {
		const [family, major, minor] = /^\d/.test(claude[1])
			? [claude[3], claude[1], claude[2]]
			: [claude[1], claude[2], claude[3]];
		return `${family[0].toUpperCase()}${family.slice(1).toLowerCase()} ${major}${minor && minor.length < 3 ? `.${minor}` : ""}`;
	}
	return readableModelName(value) ?? value;
}

const NAME_WORDS: Record<string, string> = {
	gpt: "GPT",
	oss: "OSS",
	glm: "GLM",
	deepseek: "DeepSeek",
	llama: "Llama",
	meta: "",
	instruct: "Instruct",
};

/** "gemini-3-1-flash-lite" -> "Gemini 3.1 Flash Lite", "grok-4-7" -> "Grok 4.7",
 * "meta-llama-3-3-70b-instruct" -> "Llama 3.3 70B Instruct". Only for
 * the model families people know by name, so a custom id like "coder" stays
 * as written. */
function readableModelName(value: string): string | undefined {
	const id = String(value)
		.replace(
			/^(?:[a-z][a-z0-9_-]*?[_-](?=(?:claude|gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|meta-llama|qwen|mistral|mixtral)(?:[-_.\d]|$))|databricks-|hitchquill_)/i,
			"",
		)
		.toLowerCase();
	if (
		!/^(?:meta-)?(?:gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|qwen\d*|mistral|mixtral)(?:[-_.]|$)/.test(
			id,
		)
	)
		return undefined;
	const tokens = id.split(/[-_]/).filter(Boolean);
	const words: string[] = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		const previous = words.at(-1);
		// "3", "1" -> "3.1"; "v4", "1" -> "v4.1"; "k3", "1" -> "K3.1"; but
		// not a date like "0813".
		if (
			/^\d{1,2}$/.test(token) &&
			previous &&
			/^[vk]?\d+(\.\d+)*$/i.test(previous) &&
			!/\./.test(previous.slice(1))
		) {
			words[words.length - 1] = `${previous}.${token}`;
			continue;
		}
		const qwen = token.match(/^qwen(\d)(\d)$/);
		if (qwen) {
			words.push(`Qwen${qwen[1]}.${qwen[2]}`);
			continue;
		}
		if (token in NAME_WORDS) {
			if (NAME_WORDS[token]) words.push(NAME_WORDS[token]);
			continue;
		}
		if (/^\d+b$/.test(token) || /^a\d+b$/.test(token))
			words.push(token.toUpperCase());
		else if (/^v\d/.test(token) || /^k\d/.test(token))
			words.push(token.toUpperCase());
		else if (/^\d/.test(token)) words.push(token);
		else words.push(`${token[0].toUpperCase()}${token.slice(1)}`);
	}
	// "GPT" and its version read as one word: "GPT-5.1", not "GPT 5.1".
	if (words[0] === "GPT" && words[1] && /^(\d|OSS$)/.test(words[1]))
		words.splice(0, 2, `GPT-${words[1]}`);
	return words.join(" ");
}

/** A model's menu label: the provider's own name when it gave a real one,
 * otherwise the readable form of its id. */
export function modelLabel(model: {
	id: string;
	displayName?: string;
}): string {
	const given = model.displayName?.trim();
	return given && given !== model.id ? given : modelDisplayName(model.id);
}
