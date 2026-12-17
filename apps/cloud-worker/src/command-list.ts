/**
 * The commands an administrator has made available in cloud-task pods.
 *
 * With a list, a task may run these programs and nothing else; a request for
 * any other program is refused (not put to the person: the admin has already
 * said what is available). The list says what is *available*, not what is safe:
 * `node`, `python` or `bash` on it can still run anything those can.
 */

/** Splits a command line into words, honouring quotes. Not a shell: enough to
 * read what a command is. */
export function shellWords(text: string): string[] {
	const words: string[] = [];
	let current = "";
	let quote: string | undefined;
	let started = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index] as string;
		if (quote) {
			if (char === quote) quote = undefined;
			else if (char === "\\" && quote === '"' && index + 1 < text.length)
				current += text[++index];
			else current += char;
		} else if (char === '"' || char === "'") {
			quote = char;
			started = true;
		} else if (char === "\\" && index + 1 < text.length) {
			current += text[++index];
			started = true;
		} else if (/\s/.test(char)) {
			if (started) words.push(current);
			current = "";
			started = false;
		} else {
			current += char;
			started = true;
		}
	}
	if (started) words.push(current);
	return words;
}

/** The commands joined by `;`, `&&`, `||`, `|`, `&`, a newline, `$(`, a backtick
 * or a bracket, each on its own. Quotes are respected. */
function segments(text: string): string[] {
	const out: string[] = [];
	let current = "";
	let quote: string | undefined;
	const push = () => {
		if (current.trim()) out.push(current.trim());
		current = "";
	};
	for (let index = 0; index < text.length; index++) {
		const char = text[index] as string;
		if (quote) {
			current += char;
			if (char === quote) quote = undefined;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			current += char;
		} else if (
			char === ";" ||
			char === "\n" ||
			char === "|" ||
			char === "&" ||
			char === "`" ||
			char === "(" ||
			char === ")" ||
			char === "{" ||
			char === "}"
		) {
			// `2>&1` and `&>` are redirections, not a new command.
			if (char === "&" && (text[index - 1] === ">" || text[index + 1] === ">"))
				current += char;
			else push();
		} else if (char === "$" && text[index + 1] === "(") {
			push();
			index++;
		} else current += char;
	}
	push();
	return out;
}

/** Shell builtins and syntax that start no program of their own. */
const BUILTINS = new Set([
	"cd",
	"echo",
	"printf",
	"pwd",
	"true",
	"false",
	"test",
	"[",
	"[[",
	":",
	"export",
	"unset",
	"exit",
	"return",
	"read",
	"shift",
	"wait",
	"local",
	"type",
	"set",
	"ulimit",
	"umask",
]);
const KEYWORDS = new Set([
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"for",
	"while",
	"until",
	"do",
	"done",
	"case",
	"esac",
	"in",
	"function",
	"select",
	"!",
	"time",
]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const WRAPPERS = new Set([
	"command",
	"exec",
	"nohup",
	"nice",
	"ionice",
	"timeout",
	"stdbuf",
	"xargs",
	"env",
	"builtin",
]);

const basename = (word: string) => word.replace(/^.*\//, "");
const isFlag = (word: string) => word.startsWith("-") && word.length > 1;
const isAssignment = (word: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
const isRedirect = (word: string) => /^\d*[<>]|^&>/.test(word);

/** The programs a command line runs, or undefined when it cannot be told (a
 * program named by a variable, or too deeply nested to follow). */
export function programsOf(line: string, depth = 0): string[] | undefined {
	if (depth > 4) return undefined;
	const found: string[] = [];
	for (const segment of segments(line)) {
		let words = shellWords(segment).filter((word) => !isRedirect(word));
		// A loop or function head names a variable, not a program.
		if (/^(for|select|case|function)$/.test(words[0] ?? "")) continue;
		for (let guard = 0; guard < 12 && words.length > 0; guard++) {
			const first = words[0] as string;
			if (isAssignment(first) || KEYWORDS.has(first)) {
				words = words.slice(1);
				continue;
			}
			const name = basename(first);
			if (!WRAPPERS.has(name)) break;
			let rest = words.slice(1);
			if (name === "timeout") {
				rest = rest.filter((word) => !isFlag(word));
				if (rest[0] && /^\d/.test(rest[0])) rest = rest.slice(1);
			} else if (name === "nice" || name === "ionice")
				rest = rest.filter(
					(word, at) => !(isFlag(word) || (at === 0 && /^-?\d+$/.test(word))),
				);
			else if (name === "env")
				rest = rest.filter((word) => !isFlag(word) && !isAssignment(word));
			else rest = rest.filter((word) => !isFlag(word));
			words = rest;
		}
		if (words.length === 0) continue;
		const first = words[0] as string;
		if (/[$`]/.test(first)) return undefined;
		const program = basename(first);
		if (BUILTINS.has(program)) continue;
		if (SHELLS.has(program)) {
			found.push(program);
			const args = words.slice(1);
			const at = args.findIndex((word) => /^-[a-z]*c$/.test(word));
			if (at >= 0 && args[at + 1]) {
				const inner = programsOf(args[at + 1] as string, depth + 1);
				if (!inner) return undefined;
				found.push(...inner);
			}
			continue;
		}
		if (program === "eval") {
			const inner = programsOf(words.slice(1).join(" "), depth + 1);
			if (!inner) return undefined;
			found.push(...inner);
			continue;
		}
		found.push(program);
	}
	return found;
}

/** The command line an approval is for, as the person would type it. */
export function commandLineOf(event: {
	command?: string;
	args?: string[];
}): string {
	if (!event.command) return "";
	const program = basename(event.command);
	const args = event.args ?? [];
	// `bash -c "..."`: the script is the command.
	if (SHELLS.has(program) && /^-[a-z]*c$/.test(args[0] ?? "") && args[1])
		return args[1];
	return [event.command, ...args]
		.map((word) =>
			/[\s"'`$&|;<>()*?]/.test(word) ? JSON.stringify(word) : word,
		)
		.join(" ");
}

/** Whether every program in the line is on the admin's list; if not, the first
 * that is not (or "?" when the line could not be read). */
export function checkCommandList(
	line: string,
	available: readonly string[],
): { ok: true } | { ok: false; program: string } {
	const programs = programsOf(line);
	if (!programs) return { ok: false, program: "?" };
	const allowed = new Set(available);
	const missing = programs.find((program) => !allowed.has(program));
	return missing === undefined ? { ok: true } : { ok: false, program: missing };
}

/** The administrator's list of commands, from the job's environment (a JSON
 * array of program names). Nothing when absent or unreadable: an unreadable
 * list must not silently become "everything is allowed", so it is an empty
 * list, which allows nothing. */
export function parseCommandList(
	value: string | undefined,
): string[] | undefined {
	if (value === undefined || value === "") return undefined;
	try {
		const parsed: unknown = JSON.parse(value);
		if (Array.isArray(parsed))
			return parsed.filter(
				(name): name is string =>
					typeof name === "string" && /^[A-Za-z0-9._+@-]{1,64}$/.test(name),
			);
	} catch {
		// fall through
	}
	return [];
}
