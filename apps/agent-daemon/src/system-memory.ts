import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { platform } from "node:os";

/**
 * How short of memory the computer is, not the daemon. HitchQuill's own processes
 * are small; what fills a laptop is the work an agent starts (a whole test
 * suite with a worker per core, several steps of an orchestration at once). A
 * computer at 34 of 36 GB of swap crawls, and every chat on it with it.
 */
export type SystemMemory = {
	level: "ok" | "low" | "critical";
	/** For a person: "swap is 34.5 of 35.8 GB full". Empty when ok. */
	detail: string;
};

const OK: SystemMemory = { level: "ok", detail: "" };
const GB = 1024;

/** macOS: `kern.memorystatus_vm_pressure_level` (1 normal, 2 warning, 4
 * critical) and `vm.swapusage` ("total = 35840.00M  used = 34489.69M ..."). */
export function parseDarwinMemory(
	pressureLevel: string,
	swapUsage: string,
): SystemMemory {
	const level = Number.parseInt(pressureLevel.trim(), 10);
	const total = Number(/total = ([\d.]+)M/.exec(swapUsage)?.[1]);
	const used = Number(/used = ([\d.]+)M/.exec(swapUsage)?.[1]);
	const swapKnown = total > 0 && Number.isFinite(used);
	const swapRatio = swapKnown ? used / total : 0;
	const swapText = swapKnown
		? `swap is ${(used / GB).toFixed(1)} of ${(total / GB).toFixed(1)} GB full`
		: "";
	if (level >= 4 || swapRatio >= 0.95)
		return {
			level: "critical",
			detail: swapText || "the system reports critical memory pressure",
		};
	if (level >= 2 || swapRatio >= 0.8)
		return {
			level: "low",
			detail: swapText || "the system reports memory pressure",
		};
	return OK;
}

/** Linux: /proc/meminfo, by how much is available and how full swap is. */
export function parseLinuxMemory(meminfo: string): SystemMemory {
	const kb = (name: string) =>
		Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(meminfo)?.[1]);
	const total = kb("MemTotal");
	const available = kb("MemAvailable");
	const swapTotal = kb("SwapTotal");
	const swapFree = kb("SwapFree");
	const swapUsed = swapTotal > 0 ? swapTotal - swapFree : 0;
	const swapRatio = swapTotal > 0 ? swapUsed / swapTotal : 0;
	const availableRatio = total > 0 ? available / total : 1;
	const detail =
		swapTotal > 0
			? `swap is ${(swapUsed / 1024 / GB).toFixed(1)} of ${(swapTotal / 1024 / GB).toFixed(1)} GB full`
			: `only ${(available / 1024 / GB).toFixed(1)} GB of memory is free`;
	if (availableRatio < 0.05 || swapRatio >= 0.95)
		return { level: "critical", detail };
	if (availableRatio < 0.1 || swapRatio >= 0.8) return { level: "low", detail };
	return OK;
}

function sysctl(name: string): Promise<string> {
	return new Promise((resolve) =>
		execFile("sysctl", ["-n", name], { timeout: 2_000 }, (error, stdout) =>
			resolve(error ? "" : String(stdout)),
		),
	);
}

async function readComputer(): Promise<SystemMemory> {
	try {
		if (platform() === "darwin")
			return parseDarwinMemory(
				await sysctl("kern.memorystatus_vm_pressure_level"),
				await sysctl("vm.swapusage"),
			);
		if (platform() === "linux")
			return parseLinuxMemory(await readFile("/proc/meminfo", "utf8"));
	} catch {
		// Not knowing is the same as not being short.
	}
	return OK;
}

let cached: { at: number; value: SystemMemory } | undefined;
const CACHE_MS = 15_000;

/** The computer's memory state, looked at no more than every 15 seconds. */
export async function systemMemory(
	now: number = Date.now(),
	read: () => Promise<SystemMemory> = readComputer,
): Promise<SystemMemory> {
	if (cached && now - cached.at < CACHE_MS) return cached.value;
	const value = await read();
	cached = { at: now, value };
	return value;
}

/** Test hook: forget the last reading. */
export function resetSystemMemory(): void {
	cached = undefined;
}
