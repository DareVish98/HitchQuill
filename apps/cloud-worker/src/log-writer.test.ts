import type { AgentEvent } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import { LogWriter } from "./log-writer.js";

const sent = () => {
	const texts: string[] = [];
	return {
		texts,
		send: async (text: string) => {
			texts.push(text);
			return { stored: true };
		},
	};
};
const ev = (event: unknown) => event as AgentEvent;

describe("the log writer", () => {
	it("writes the agent's words, each step and what a command printed, as lines", async () => {
		const out = sent();
		const writer = new LogWriter({ send: out.send });
		writer.observe(ev({ type: "text", text: "Looking at the par" }));
		writer.observe(ev({ type: "text", text: "ser.\nThen tests." }));
		writer.observe(
			ev({
				type: "tool_request",
				reason: "",
				request: { id: "t1", tool: "run", command: "npm", args: ["test"] },
			}),
		);
		writer.observe(
			ev({
				type: "tool_output",
				requestId: "t1",
				sequence: 0,
				stream: "stdout",
				data: "ok 1\nok 2\n",
			}),
		);
		writer.observe(
			ev({
				type: "tool_result",
				requestId: "t1",
				result: "exit 0",
				durationMs: 2500,
			}),
		);
		await writer.flush(true);
		expect(out.texts.join("")).toBe(
			"Looking at the parser.\nThen tests.\n▶ $ npm test\nok 1\nok 2\n◀ done in 2.5s\n",
		);
	});

	it("hides secrets, by shape and by the pod's own values, before sending", async () => {
		const out = sent();
		const writer = new LogWriter({
			send: out.send,
			secretValues: ["glpat-abcdef123456", "short"],
		});
		writer.observe(
			ev({ type: "text", text: "pushing with glpat-abcdef123456 now\n" }),
		);
		writer.observe(
			ev({ type: "text", text: "API_TOKEN=hunter2hunter2 short\n" }),
		);
		await writer.flush(true);
		const text = out.texts.join("");
		expect(text).not.toContain("glpat-abcdef123456");
		expect(text).not.toContain("hunter2");
		// Values shorter than 8 characters are too likely to be ordinary words.
		expect(text).toContain("short");
	});

	it("holds back a line until it is finished, and sends it on the last flush", async () => {
		const out = sent();
		const writer = new LogWriter({ send: out.send });
		writer.observe(ev({ type: "text", text: "half a li" }));
		await writer.flush();
		expect(out.texts).toEqual([]);
		await writer.flush(true);
		expect(out.texts).toEqual(["half a li\n"]);
	});

	it("keeps what it could not send for the next try", async () => {
		let fail = true;
		const texts: string[] = [];
		const writer = new LogWriter({
			send: async (text) => {
				if (fail) throw new Error("down");
				texts.push(text);
				return { stored: true };
			},
		});
		writer.observe(ev({ type: "text", text: "kept\n" }));
		await writer.flush();
		expect(texts).toEqual([]);
		fail = false;
		await writer.flush();
		expect(texts).toEqual(["kept\n"]);
	});

	it("stops for good when the control plane keeps no logs", async () => {
		let calls = 0;
		const writer = new LogWriter({
			send: async () => {
				calls++;
				return { stored: false };
			},
		});
		writer.observe(ev({ type: "text", text: "one\n" }));
		await writer.flush();
		writer.observe(ev({ type: "text", text: "two\n" }));
		await writer.flush(true);
		expect(calls).toBe(1);
		expect(writer.disabled).toBe(true);
	});

	it("splits a big batch into uploads under the limit, without cutting lines", async () => {
		const out = sent();
		const writer = new LogWriter({ send: out.send });
		for (let i = 0; i < 40; i++)
			writer.observe(ev({ type: "text", text: `${"word ".repeat(600)}\n` }));
		await writer.flush();
		expect(out.texts.length).toBeGreaterThan(1);
		for (const text of out.texts) {
			expect(Buffer.byteLength(text)).toBeLessThanOrEqual(48_000 + 1);
			expect(text.endsWith("\n")).toBe(true);
		}
		expect(out.texts.join("").split("\n").filter(Boolean)).toHaveLength(40);
	});

	it("does not keep more than a limit of one step's output", async () => {
		const out = sent();
		const writer = new LogWriter({ send: out.send });
		writer.observe(
			ev({
				type: "tool_request",
				reason: "",
				request: { id: "big", tool: "run", command: "yes", args: [] },
			}),
		);
		for (let i = 0; i < 30; i++)
			writer.observe(
				ev({
					type: "tool_output",
					requestId: "big",
					sequence: i,
					stream: "stdout",
					data: `${"word ".repeat(2_000)}\n`,
				}),
			);
		await writer.flush(true);
		const text = out.texts.join("");
		expect(Buffer.byteLength(text)).toBeLessThan(260_000);
		expect(text).toContain("more output from this step is not kept");
	});
});

describe("the log writer, for the pod's own output", () => {
	it("keeps text as written, split into lines across chunks, masked", async () => {
		const out = sent();
		const writer = new LogWriter({
			send: out.send,
			secretValues: ["glpat-abcdef123456"],
		});
		writer.text("[worker] claimed run r1\n[worker] push with glpat-abc");
		writer.text("def123456 now\nSECRET_TOKEN=hunter2hunter2\n");
		await writer.flush(true);
		const text = out.texts.join("");
		expect(text).toContain("[worker] claimed run r1\n");
		expect(text).not.toContain("glpat-abcdef123456");
		expect(text).not.toContain("hunter2");
		// Nothing of the agent's activity format is added.
		expect(text).not.toContain("▶");
	});
});

describe("a streamed command that did not work", () => {
	const run = async (result: string) => {
		const out = sent();
		const writer = new LogWriter({ send: out.send });
		writer.observe(
			ev({
				type: "tool_request",
				reason: "",
				request: { id: "t", tool: "run", command: "make", args: [] },
			}),
		);
		writer.observe(
			ev({
				type: "tool_output",
				requestId: "t",
				sequence: 0,
				stream: "stderr",
				data: "boom\n",
			}),
		);
		writer.observe(
			ev({ type: "tool_result", requestId: "t", result, durationMs: 1500 }),
		);
		await writer.flush(true);
		return out.texts.join("");
	};
	it("says so on its result line", async () => {
		expect(await run("Command exited with 2\nboom")).toContain(
			"◀ failed: exited with 2 in 1.5s",
		);
		expect(await run("Tool failed: spawn make ENOENT")).toContain(
			"◀ failed: spawn make ENOENT in 1.5s",
		);
		expect(await run("The command timed out after 60s")).toContain(
			"◀ failed: timed out in 1.5s",
		);
	});
	it("still says done when it worked", async () => {
		expect(await run("Command exited with 0")).toContain("◀ done in 1.5s");
		expect(await run("ok")).toContain("◀ done in 1.5s");
	});
});

describe("sub-agents in the log", () => {
	it("writes when each starts and ends, and now and then what it is doing", async () => {
		const out = sent();
		const writer = new LogWriter({ send: out.send });
		const t = (event: Record<string, unknown>) => ev({ type: "task", event });
		writer.observe(
			t({ type: "started", taskId: "t1", title: "Check finding P2-04" }),
		);
		writer.observe(
			t({ type: "started", taskId: "t2", title: "Check finding P2-05" }),
		);
		writer.observe(
			t({
				type: "progress",
				taskId: "t1",
				message: "Reading the audit report",
			}),
		);
		// Progress is chatty: a second line inside 30 seconds is not written.
		writer.observe(
			t({ type: "progress", taskId: "t1", message: "Reading it again" }),
		);
		writer.observe(
			t({
				type: "progress",
				taskId: "t2",
				message: "thinking",
				kind: "thinking",
			}),
		);
		writer.observe(t({ type: "completed", taskId: "t1" }));
		writer.observe(t({ type: "failed", taskId: "t2", error: "timed out" }));
		await writer.flush(true);
		expect(out.texts.join("")).toBe(
			[
				"▷ sub-agent: Check finding P2-04",
				"▷ sub-agent: Check finding P2-05",
				"↳ Check finding P2-04: Reading the audit report",
				"↳∴ Check finding P2-05: thinking",
				"◁ sub-agent done: Check finding P2-04",
				"◁ sub-agent failed: Check finding P2-05: timed out",
				"",
			].join("\n"),
		);
	});

	it("writes a sub-agent's own thinking and steps, under its name, a line each", async () => {
		const out = sent();
		const writer = new LogWriter({ send: out.send });
		const t = (event: Record<string, unknown>) => ev({ type: "task", event });
		writer.observe(t({ type: "started", taskId: "t1", title: "Review !4062" }));
		writer.observe(
			t({
				type: "progress",
				taskId: "t1",
				kind: "thinking",
				message: "The diff touches\nthe queue.",
			}),
		);
		writer.observe(
			t({
				type: "progress",
				taskId: "t1",
				message: "Running readFile: /tmp/a.py",
			}),
		);
		writer.observe(
			t({
				type: "progress",
				taskId: "t1",
				message: "Finished readFile: /tmp/a.py::lots of\noutput",
			}),
		);
		await writer.flush(true);
		expect(out.texts.join("")).toBe(
			[
				"▷ sub-agent: Review !4062",
				"↳∴ Review !4062: The diff touches the queue.",
				"↳▶ Review !4062: readFile: /tmp/a.py",
				"↳◀ Review !4062: readFile: /tmp/a.py",
				"",
			].join("\n"),
		);
	});

	it("keeps each sub-agent line on one line, whatever its message holds", async () => {
		const out = sent();
		const writer = new LogWriter({ send: out.send });
		const t = (event: Record<string, unknown>) => ev({ type: "task", event });
		writer.observe(
			t({ type: "started", taskId: "t1", title: "Review\n!3953" }),
		);
		writer.observe(
			t({
				type: "progress",
				taskId: "t1",
				message:
					'Finished grepSearch: {\n  "pattern": "x",\n  "matchCount": 23\n}',
			}),
		);
		writer.observe(
			t({ type: "failed", taskId: "t1", error: "stopped:\nno progress" }),
		);
		await writer.flush(true);
		expect(out.texts.join("")).toBe(
			[
				"▷ sub-agent: Review !3953",
				'↳◀ Review !3953: grepSearch: { "pattern": "x", "matchCount": 23 }',
				"◁ sub-agent failed: Review !3953: stopped: no progress",
				"",
			].join("\n"),
		);
	});

	it("writes a thought whole before the step it led to, and says what a wait waits on", async () => {
		const out = sent();
		const writer = new LogWriter({ send: out.send });
		writer.observe(ev({ type: "reasoning", text: "The queue is long;" }));
		writer.observe(
			ev({ type: "reasoning", text: " classify first.\nThen lock." }),
		);
		writer.observe(
			ev({
				type: "tool_request",
				reason: "",
				request: {
					id: "w1",
					tool: "waitFor",
					condition: "command",
					command: "sh",
					args: ["-c", "pgrep -c python3"],
					until: "stable",
					intervalSeconds: 30,
					timeoutSeconds: 1800,
				},
			}),
		);
		writer.observe(
			ev({
				type: "tool_request",
				reason: "",
				request: {
					id: "w2",
					tool: "waitFor",
					condition: "file",
					path: "/w/out.txt",
					timeoutSeconds: 90,
				},
			}),
		);
		await writer.flush(true);
		expect(out.texts.join("")).toBe(
			[
				"∴ The queue is long; classify first.",
				"∴ Then lock.",
				"▶ waitFor $ sh -c pgrep -c python3 · until its output stops changing · every 30s, up to 30m",
				"▶ waitFor file /w/out.txt · every 30s, up to 90s",
				"",
			].join("\n"),
		);
	});
});
