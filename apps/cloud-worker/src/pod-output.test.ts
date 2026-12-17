import { describe, expect, it } from "vitest";
import { PodOutputTap } from "./pod-output.js";

function fakeStream() {
	const written: string[] = [];
	const stream = {
		write: (chunk: unknown) => {
			written.push(
				typeof chunk === "string"
					? chunk
					: Buffer.from(chunk as Uint8Array).toString(),
			);
			return true;
		},
	};
	return { stream, written };
}

describe("the pod output tap", () => {
	it("copies what is written without changing it, and holds start-up lines until attached", () => {
		const a = fakeStream();
		const b = fakeStream();
		const tap = new PodOutputTap();
		tap.install([a.stream, b.stream]);
		a.stream.write("[worker] first\n");
		const copied: string[] = [];
		tap.attach((text) => copied.push(text));
		b.stream.write(Buffer.from("[worker] second\n"));
		a.stream.write("[worker] third\n");
		expect(copied.join("")).toBe(
			"[worker] first\n[worker] second\n[worker] third\n",
		);
		// What was printed is exactly what was written.
		expect(a.written).toEqual(["[worker] first\n", "[worker] third\n"]);
		expect(b.written).toEqual(["[worker] second\n"]);
	});

	it("never lets copying break printing, and puts the streams back", () => {
		const a = fakeStream();
		const original = a.stream.write;
		const tap = new PodOutputTap();
		tap.install([a.stream]);
		tap.attach(() => {
			throw new Error("sink broke");
		});
		expect(a.stream.write("still printed\n")).toBe(true);
		expect(a.written).toEqual(["still printed\n"]);
		tap.uninstall();
		expect(a.stream.write).toBe(original);
	});

	it("holds only the newest of a very long start-up", () => {
		const a = fakeStream();
		const tap = new PodOutputTap();
		tap.install([a.stream]);
		for (let i = 0; i < 40; i++) a.stream.write(`${"y".repeat(10_000)}${i}\n`);
		const copied: string[] = [];
		tap.attach((text) => copied.push(text));
		const held = copied.join("");
		expect(held.length).toBeLessThanOrEqual(256_000);
		expect(held.endsWith("39\n")).toBe(true);
	});
});
