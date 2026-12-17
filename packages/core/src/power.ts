import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export type UnattendedRunKind = "agent" | "background" | "automation";

export type UnattendedPowerSettings = {
	enabled: boolean;
	acPowerOnly: boolean;
	maxDurationMs: number;
};

export type PowerWarnings = {
	onAcPower?: boolean;
	batteryPercent?: number;
	thermalState?: "normal" | "warm" | "hot" | "critical";
	networkAvailable?: boolean;
	vpnConnected?: boolean;
	screenLocked?: boolean;
};

export type PowerAssertionHandle = { release(): void | Promise<void> };

export interface PowerAssertionAdapter {
	readonly platform: NodeJS.Platform | "fake";
	readonly available: boolean;
	readonly limitation?: string;
	acquire(reason: string): Promise<PowerAssertionHandle>;
	readTelemetry?(): Promise<PowerWarnings>;
}

export type UnattendedPowerStatus = {
	enabled: boolean;
	assertionActive: boolean;
	eligibleRunCount: number;
	runIds: string[];
	platform: string;
	adapterAvailable: boolean;
	limitation?: string;
	warnings: string[];
};

type EligibleRun = {
	runId: string;
	kind: UnattendedRunKind;
	startedAt: number;
	timer: NodeJS.Timeout;
};

const DEFAULT_SETTINGS: UnattendedPowerSettings = {
	enabled: false,
	acPowerOnly: true,
	maxDurationMs: 60 * 60_000,
};

/**
 * Owns one process-lifetime OS assertion for any number of eligible runs.
 * Run timers and release paths are kept in the daemon so assertions disappear
 * immediately on completion, cancellation, timeout, shutdown, or daemon crash.
 */
export class UnattendedPowerManager {
	private readonly runs = new Map<string, EligibleRun>();
	private assertion?: PowerAssertionHandle;
	private settings: UnattendedPowerSettings;
	private warnings: PowerWarnings = {};
	private transition: Promise<void> = Promise.resolve();

	constructor(
		private readonly adapter: PowerAssertionAdapter,
		settings: Partial<UnattendedPowerSettings> = {},
		private readonly now: () => number = Date.now,
	) {
		this.settings = { ...DEFAULT_SETTINGS, ...settings };
	}

	async updateSettings(
		settings: Partial<UnattendedPowerSettings>,
	): Promise<UnattendedPowerStatus> {
		this.settings = { ...this.settings, ...settings };
		if (!this.settings.enabled || !this.powerPolicyAllows()) {
			await this.stopAll();
		}
		return this.status();
	}

	async updateTelemetry(
		warnings: PowerWarnings,
	): Promise<UnattendedPowerStatus> {
		this.warnings = { ...this.warnings, ...warnings };
		if (!this.powerPolicyAllows()) await this.stopAll();
		return this.status();
	}

	async begin(input: {
		runId: string;
		kind: UnattendedRunKind;
		approved: boolean;
		eligible: boolean;
	}): Promise<boolean> {
		if (!this.settings.enabled || !input.approved || !input.eligible) {
			return false;
		}
		if (
			this.settings.acPowerOnly &&
			this.warnings.onAcPower === undefined &&
			this.adapter.readTelemetry
		) {
			this.warnings = {
				...this.warnings,
				...(await this.adapter.readTelemetry()),
			};
		}
		if (!this.powerPolicyAllows()) return false;
		if (this.runs.has(input.runId)) return true;
		const timer = setTimeout(
			() => void this.end(input.runId),
			Math.max(1, this.settings.maxDurationMs),
		);
		timer.unref();
		this.runs.set(input.runId, {
			runId: input.runId,
			kind: input.kind,
			startedAt: this.now(),
			timer,
		});
		try {
			await this.serialize(async () => {
				if (!this.assertion && this.runs.size > 0) {
					if (!this.adapter.available) {
						throw new Error(
							this.adapter.limitation ?? "power assertion unavailable",
						);
					}
					this.assertion = await this.adapter.acquire(
						"HitchQuill approved unattended work is active",
					);
				}
			});
		} catch (error) {
			clearTimeout(timer);
			this.runs.delete(input.runId);
			throw error;
		}
		return true;
	}

	async end(runId: string): Promise<void> {
		const run = this.runs.get(runId);
		if (!run) return;
		clearTimeout(run.timer);
		this.runs.delete(runId);
		await this.serialize(async () => {
			if (this.runs.size === 0 && this.assertion) {
				const assertion = this.assertion;
				this.assertion = undefined;
				await assertion.release();
			}
		});
	}

	async stopAll(): Promise<void> {
		for (const run of this.runs.values()) clearTimeout(run.timer);
		this.runs.clear();
		await this.serialize(async () => {
			const assertion = this.assertion;
			this.assertion = undefined;
			await assertion?.release();
		});
	}

	status(): UnattendedPowerStatus {
		return {
			enabled: this.settings.enabled,
			assertionActive: Boolean(this.assertion),
			eligibleRunCount: this.runs.size,
			runIds: [...this.runs.keys()],
			platform: this.adapter.platform,
			adapterAvailable: this.adapter.available,
			limitation: this.adapter.limitation,
			warnings: warningMessages(this.warnings, this.settings),
		};
	}

	private powerPolicyAllows(): boolean {
		return !this.settings.acPowerOnly || this.warnings.onAcPower === true;
	}

	private async serialize(operation: () => Promise<void>): Promise<void> {
		const next = this.transition.then(operation, operation);
		this.transition = next.catch(() => undefined);
		await next;
	}
}

class ChildProcessAssertion implements PowerAssertionHandle {
	constructor(private readonly child: ChildProcess) {}
	release(): void {
		if (this.child.exitCode === null) this.child.kill("SIGTERM");
	}
}

function commandAvailable(command: string): boolean {
	const probe = spawnSync(
		process.platform === "win32" ? "where.exe" : "sh",
		process.platform === "win32"
			? [command]
			: ["-c", `command -v "$1"`, "sh", command],
		{ stdio: "ignore" },
	);
	return probe.status === 0;
}

export function createPlatformPowerAdapter(): PowerAssertionAdapter {
	if (process.platform === "darwin") {
		const available = commandAvailable("caffeinate");
		return {
			platform: "darwin",
			available,
			limitation: available
				? undefined
				: "caffeinate is unavailable; HitchQuill will not inhibit sleep",
			async acquire() {
				// -i prevents idle system sleep; -w ties cleanup to the daemon PID.
				// Deliberately omit -d so the display may lock and turn off normally.
				return new ChildProcessAssertion(
					spawn("caffeinate", ["-i", "-w", String(process.pid)], {
						stdio: "ignore",
					}),
				);
			},
			async readTelemetry() {
				const result = spawnSync("pmset", ["-g", "batt"], {
					encoding: "utf8",
				});
				const percent = result.stdout.match(/(\d+)%/)?.[1];
				return {
					onAcPower: /AC Power/i.test(result.stdout),
					...(percent ? { batteryPercent: Number(percent) } : {}),
				};
			},
		};
	}
	if (process.platform === "linux") {
		const available = commandAvailable("systemd-inhibit");
		return {
			platform: "linux",
			available,
			limitation: available
				? undefined
				: "systemd-inhibit is unavailable; no unsafe fallback is attempted",
			async acquire(reason) {
				return new ChildProcessAssertion(
					spawn(
						"systemd-inhibit",
						[
							"--what=idle:sleep",
							"--mode=block",
							"--who=HitchQuill",
							`--why=${reason}`,
							"sh",
							"-c",
							'while kill -0 "$1" 2>/dev/null; do sleep 5; done',
							"sh",
							String(process.pid),
						],
						{ stdio: "ignore" },
					),
				);
			},
			async readTelemetry() {
				for (const path of [
					"/sys/class/power_supply/AC/online",
					"/sys/class/power_supply/ACAD/online",
				]) {
					try {
						return { onAcPower: readFileSync(path, "utf8").trim() === "1" };
					} catch {
						// Try the next standard power-supply name.
					}
				}
				return {};
			},
		};
	}
	if (process.platform === "win32") {
		const available =
			commandAvailable("powershell.exe") || commandAvailable("pwsh.exe");
		const shell = commandAvailable("pwsh.exe") ? "pwsh.exe" : "powershell.exe";
		return {
			platform: "win32",
			available,
			limitation: available
				? undefined
				: "PowerShell execution-state helper is unavailable",
			async acquire() {
				const script = `$parentId=${process.pid}; Add-Type -Namespace HitchQuill -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint e);'; while(Get-Process -Id $parentId -ErrorAction SilentlyContinue){[HitchQuill.Power]::SetThreadExecutionState(0x80000001)|Out-Null; Start-Sleep 30}`;
				return new ChildProcessAssertion(
					spawn(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
						stdio: "ignore",
						windowsHide: true,
					}),
				);
			},
			async readTelemetry() {
				const result = spawnSync(
					shell,
					[
						"-NoProfile",
						"-NonInteractive",
						"-Command",
						"$b=Get-CimInstance Win32_Battery; if($null -eq $b){'ac'} elseif($b.BatteryStatus -in 2,6,7,8,9){'ac'} else {'battery'}",
					],
					{ encoding: "utf8", windowsHide: true },
				);
				return { onAcPower: result.stdout.trim() === "ac" };
			},
		};
	}
	return {
		platform: process.platform,
		available: false,
		limitation: `sleep inhibition is unsupported on ${process.platform}`,
		async acquire() {
			throw new Error("power assertion unavailable");
		},
	};
}

function warningMessages(
	state: PowerWarnings,
	settings: UnattendedPowerSettings,
): string[] {
	const warnings: string[] = [];
	if (state.screenLocked)
		warnings.push("Screen is locked; OS authentication remains required");
	if (state.onAcPower === false)
		warnings.push(
			settings.acPowerOnly
				? "On battery; AC-only policy stopped unattended wake"
				: `Running on battery${state.batteryPercent === undefined ? "" : ` (${state.batteryPercent}%)`}`,
		);
	if (state.thermalState === "hot" || state.thermalState === "critical")
		warnings.push(`Device thermal state is ${state.thermalState}`);
	if (state.networkAvailable === false) warnings.push("Network is unavailable");
	if (state.vpnConnected === false) warnings.push("VPN is disconnected");
	return warnings;
}
