import { describe, expect, it } from "vitest";
import { palette } from "./text.js";
import { entryRows, StreamedAnswer } from "./view.js";

const ANSWER = `assistant: 
First line, long enough that it has to wrap over more than one row here.

\`\`\`ts
const a = 1;
# not a heading
\`\`\`
# Heading
- item
~~~
open fence
`;

describe("StreamedAnswer", () => {
	const options = { width: 30, paint: palette(true), expanded: false };

	it("adds up to the rows of the whole answer, however it is cut", () => {
		for (const text of [
			ANSWER,
			ANSWER.replace("\n", ""),
			"assistant: ```\nx\n",
		])
			for (const size of [1, 3, 17, 400]) {
				const answer = new StreamedAnswer(options);
				const rows: string[] = [];
				for (let end = 11; end < text.length + size; end += size) {
					const entry = text.slice(0, end);
					expect(answer.continues(entry, options)).toBe(true);
					rows.push(...answer.next(entry));
					expect(rows).toEqual(entryRows(entry, options, false));
				}
			}
	});

	it("knows another answer, or another width, from its own", () => {
		const answer = new StreamedAnswer(options);
		answer.next("assistant: one\ntwo");
		expect(answer.continues("assistant: one\ntwo more", options)).toBe(true);
		expect(answer.continues("assistant: other\ntwo", options)).toBe(false);
		expect(
			answer.continues("assistant: one\ntwo", { ...options, width: 40 }),
		).toBe(false);
	});
});
