/**
 * Test runners that print TAP (node:test, tape, many others) list every
 * passing test with its timing. The model needs the failures and the totals;
 * the passing lines are re-sent, and re-read from the cache, on every later
 * model call. This keeps what a failing run is worth and drops the rest.
 */

const MIN_LENGTH = 3_000;
const MIN_TEST_LINES = 8;
const SUMMARY =
	/^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms|ok|time)\b/;
const OK_LINE = /^ok \d+\b/;
const NOT_OK_LINE = /^not ok \d+\b/;

/** Non-TAP text is returned unchanged, as is output too short to be worth it. */
export function condenseCommandOutput(text: string): string {
	if (text.length < MIN_LENGTH) return text;
	const lines = text.split("\n");
	let testLines = 0;
	for (const line of lines)
		if (OK_LINE.test(line.trimStart()) || NOT_OK_LINE.test(line.trimStart()))
			testLines++;
	if (testLines < MIN_TEST_LINES) return text;

	const kept: string[] = [];
	let dropped = 0;
	let failures = 0;
	let held: string[] = []; // group headings that belong to the next failure
	let skipIndent = -1; // inside the indented block of a passing test
	for (const line of lines) {
		const trimmed = line.trimStart();
		const indent = line.length - trimmed.length;
		if (skipIndent >= 0) {
			const continuation =
				trimmed === "" ||
				(indent > skipIndent &&
					!OK_LINE.test(trimmed) &&
					!NOT_OK_LINE.test(trimmed) &&
					!trimmed.startsWith("# "));
			if (continuation) continue;
			skipIndent = -1;
		}
		if (SUMMARY.test(trimmed)) {
			kept.push(line);
			continue;
		}
		if (OK_LINE.test(trimmed)) {
			dropped++;
			held = [];
			skipIndent = indent;
			continue;
		}
		if (NOT_OK_LINE.test(trimmed)) {
			failures++;
			kept.push(...held, line);
			held = [];
			continue;
		}
		if (trimmed.startsWith("# ")) {
			held.push(line);
			if (held.length > 3) held.shift();
			continue;
		}
		if (/^(TAP version|1\.\.\d+)/.test(trimmed)) continue;
		// Node's own stack frames and a failing test's timing say nothing about
		// the bug; everything else (diagnostics, banners, errors) is kept.
		if (
			/^\s+(at )?.*\(node:\S+\)$/.test(line) ||
			/^\s*(duration_ms|type): /.test(line)
		)
			continue;
		kept.push(line);
	}
	if (dropped === 0) return text;
	const note = `[${dropped} passing test${dropped === 1 ? "" : "s"} omitted${failures ? "; failing tests shown in full" : ""}]`;
	const body = kept
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return `${note}\n${body}`;
}
