import { describe, expect, it } from "vitest";
import { idleBounded } from "../src/idle-events.js";

type Event = { type: string };

/** Yields the given events, then goes silent for good. */
async function* thenSilent(events: Event[]): AsyncGenerator<Event> {
	for (const event of events) yield event;
	await new Promise(() => undefined);
}

async function collect(source: AsyncIterable<Event>): Promise<string[]> {
	const seen: string[] = [];
	for await (const event of source) seen.push(event.type);
	return seen;
}

describe("idleBounded", () => {
	it("fails a source that goes silent", async () => {
		const seen: string[] = [];
		const run = (async () => {
			for await (const event of idleBounded(thenSilent([{ type: "a" }]), {
				idleMs: 50,
				message: "went quiet",
			}))
				seen.push(event.type);
		})();
		await expect(run).rejects.toThrow("went quiet");
		expect(seen).toEqual(["a"]);
	});

	it("passes a source that keeps talking and ends", async () => {
		async function* steady(): AsyncGenerator<Event> {
			for (const type of ["a", "b", "c"]) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				yield { type };
			}
		}
		expect(
			await collect(idleBounded(steady(), { idleMs: 50, message: "quiet" })),
		).toEqual(["a", "b", "c"]);
	});

	it("does not count time spent waiting on the person", async () => {
		async function* approval(): AsyncGenerator<Event> {
			yield { type: "approval.requested" };
			await new Promise((resolve) => setTimeout(resolve, 120));
			yield { type: "approval.resolved" };
			yield { type: "done" };
		}
		let waiting = false;
		expect(
			await collect(
				idleBounded(approval(), {
					idleMs: 50,
					message: "quiet",
					paused: (event) => {
						if (event.type === "approval.requested") waiting = true;
						if (event.type === "approval.resolved") waiting = false;
						return waiting;
					},
				}),
			),
		).toEqual(["approval.requested", "approval.resolved", "done"]);
	});

	it("does not count time the caller spends on an event", async () => {
		async function* two(): AsyncGenerator<Event> {
			yield { type: "a" };
			yield { type: "b" };
		}
		const seen: string[] = [];
		for await (const event of idleBounded(two(), {
			idleMs: 50,
			message: "quiet",
		})) {
			seen.push(event.type);
			await new Promise((resolve) => setTimeout(resolve, 120));
		}
		expect(seen).toEqual(["a", "b"]);
	});
});
