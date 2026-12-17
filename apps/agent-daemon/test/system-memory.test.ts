import { describe, expect, it } from "vitest";
import {
	buildDaemonHealth,
	computerMemoryWarning,
} from "../src/daemon-health.js";
import {
	parseDarwinMemory,
	parseLinuxMemory,
	resetSystemMemory,
	systemMemory,
} from "../src/system-memory.js";

// A Mac with 36 GB had 34.5 GB of swap in use because a chat's step ran a whole
// test suite with a worker per core. HitchQuill's own processes were 1.3 GB.

const SWAP_FULL =
	"total = 35840.00M  used = 34489.69M  free = 1350.31M  (encrypted)";
const SWAP_EMPTY =
	"total = 2048.00M  used = 100.00M  free = 1948.00M  (encrypted)";

describe("how short of memory the computer is", () => {
	it("macOS: critical pressure, or nearly full swap, is critical, and says how full", () => {
		expect(parseDarwinMemory("4", SWAP_EMPTY).level).toBe("critical");
		const full = parseDarwinMemory("1", SWAP_FULL);
		expect(full.level).toBe("critical");
		expect(full.detail).toBe("swap is 33.7 of 35.0 GB full");
	});

	it("macOS: a warning level, or four fifths of swap, is low; otherwise fine", () => {
		expect(parseDarwinMemory("2", SWAP_EMPTY).level).toBe("low");
		expect(
			parseDarwinMemory("1", "total = 1000.00M  used = 850.00M  free = 150.00M")
				.level,
		).toBe("low");
		expect(parseDarwinMemory("1", SWAP_EMPTY)).toEqual({
			level: "ok",
			detail: "",
		});
		// Nothing readable is the same as fine.
		expect(parseDarwinMemory("", "")).toEqual({ level: "ok", detail: "" });
	});

	it("Linux: little available memory or full swap", () => {
		const meminfo = (available: number, swapFree: number) =>
			`MemTotal: 16000000 kB\nMemAvailable: ${available} kB\nSwapTotal: 4000000 kB\nSwapFree: ${swapFree} kB\n`;
		expect(parseLinuxMemory(meminfo(8_000_000, 4_000_000)).level).toBe("ok");
		expect(parseLinuxMemory(meminfo(1_200_000, 4_000_000)).level).toBe("low");
		expect(parseLinuxMemory(meminfo(500_000, 4_000_000)).level).toBe(
			"critical",
		);
		expect(parseLinuxMemory(meminfo(8_000_000, 100_000)).level).toBe(
			"critical",
		);
	});

	it("is read at most every 15 seconds", async () => {
		resetSystemMemory();
		let reads = 0;
		const read = async () => {
			reads++;
			return { level: "low" as const, detail: "x" };
		};
		await systemMemory(1_000, read);
		await systemMemory(10_000, read);
		expect(reads).toBe(1);
		await systemMemory(17_000, read);
		expect(reads).toBe(2);
		resetSystemMemory();
	});
});

describe("the daemon's health says when the computer is short of memory", () => {
	const base = {
		pid: 1,
		startedAt: 0,
		now: 1_000,
		memory: { rss: 100e6, heapUsed: 50e6 },
		heapLimit: 4e9,
		active: [],
		approvals: [],
		queued: new Map<string, number>(),
		problems: [],
	};

	it("adds a warning that points at what a chat started, not at HitchQuill", () => {
		const health = buildDaemonHealth({
			...base,
			computer: { level: "critical", detail: "swap is 34.5 of 35.8 GB full" },
		});
		expect(health.pressure).toBe("ok");
		expect(health.warnings).toHaveLength(1);
		expect(health.warnings[0]).toMatch(
			/almost out of memory \(swap is 34\.5 of 35\.8 GB full\)/,
		);
		expect(health.warnings[0]).toMatch(/test run or build that a chat started/);
		expect(health.warnings[0]).toMatch(/HitchQuill itself uses little/);
	});

	it("adds nothing when the computer is fine or unknown", () => {
		expect(buildDaemonHealth(base).warnings).toEqual([]);
		expect(
			buildDaemonHealth({ ...base, computer: { level: "ok", detail: "" } })
				.warnings,
		).toEqual([]);
		expect(computerMemoryWarning({ level: "low", detail: "" })).toMatch(
			/^This computer is short of memory\. /,
		);
	});
});
