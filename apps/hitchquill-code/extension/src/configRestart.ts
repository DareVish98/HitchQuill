/**
 * What a settings change needs from the running daemons.
 *
 * A restart ends every running chat in every window, so it is the last resort:
 * model choice, routing, cost limits and the utility model are applied to a
 * running daemon in place, and the few settings that are only read when the
 * daemon starts wait until no chat is running anywhere.
 */

/** Read when the daemon starts; a change needs a restart (once idle). */
export const RESTART_SECTIONS = [
	"hitchquill.commandExecutionPolicy",
	"hitchquill.unattended",
	"hitchquill.harness",
	"hitchquill.opencode",
	"hitchquill.provider",
	"hitchquill.daemon",
] as const;

/** Model routing (Auto vs a chosen model, strategy, preferences): `config/modelRouting`. */
export const ROUTING_SECTIONS = [
	"hitchquill.modelSelection",
	"hitchquill.autoModel",
] as const;

/** Per-turn settings: `config/runtime`. */
export const RUNTIME_SECTIONS = [
	"hitchquill.models.utility",
	"hitchquill.cost",
	"hitchquill.subagents.exploreOnUtilityModel",
	"hitchquill.computerUse",
] as const;

/** The chosen model itself travels with each prompt, so it needs nothing from a daemon. */
export const MODEL_SECTIONS = [
	"hitchquill.model",
	"hitchquill.modelSelection",
	"hitchquill.autoModel.preferences",
] as const;

export type ConfigChange = {
	/** Sections that need a (deferred) restart. */
	restart: string[];
	routing: boolean;
	runtime: boolean;
	/** The chat windows should re-read the chosen model. */
	model: boolean;
};

export function classifyConfigChange(
	affects: (section: string) => boolean,
): ConfigChange {
	return {
		restart: RESTART_SECTIONS.filter((section) => affects(section)),
		routing: ROUTING_SECTIONS.some((section) => affects(section)),
		runtime: RUNTIME_SECTIONS.some((section) => affects(section)),
		model:
			MODEL_SECTIONS.some((section) => affects(section)) ||
			affects("hitchquill.opencode.model"),
	};
}

export type DeferredRestartOptions = {
	/** True when no chat is running in any daemon. */
	isIdle: () => Promise<boolean>;
	restart: () => Promise<void>;
	notify: (message: string) => void;
	/** Gather a burst of settings changes into one restart. */
	delayMs?: number;
	/** How often to look again while a chat is still running. */
	pollMs?: number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
};

/**
 * Restarts the daemons after a settings change, but never while a chat is
 * running: it waits (and says so once, in plain words) until they are all idle.
 */
export class DeferredRestart {
	private timer: unknown;
	private waiting = false;
	private told = false;
	private disposed = false;
	private checking = false;
	readonly reasons = new Set<string>();

	private readonly options: DeferredRestartOptions;

	constructor(options: DeferredRestartOptions) {
		this.options = options;
	}

	request(reasons: readonly string[]): void {
		if (this.disposed || reasons.length === 0) return;
		for (const reason of reasons) this.reasons.add(reason);
		this.schedule(this.options.delayMs ?? 400);
	}

	get pending(): boolean {
		return this.reasons.size > 0;
	}

	/** Drops a waiting restart, for a caller that restarts explicitly itself. */
	cancel(): void {
		this.reasons.clear();
		this.cancelTimer();
		this.waiting = false;
		this.told = false;
	}

	dispose(): void {
		this.disposed = true;
		this.cancelTimer();
	}

	private cancelTimer(): void {
		if (this.timer === undefined) return;
		(this.options.clearTimer ?? ((handle) => clearTimeout(handle as never)))(
			this.timer,
		);
		this.timer = undefined;
	}

	private schedule(ms: number): void {
		this.cancelTimer();
		const set = this.options.setTimer ?? ((fn, delay) => setTimeout(fn, delay));
		this.timer = set(() => {
			this.timer = undefined;
			void this.check();
		}, ms);
	}

	private async check(): Promise<void> {
		if (this.disposed || this.checking || !this.pending) return;
		this.checking = true;
		try {
			let idle = false;
			try {
				idle = await this.options.isIdle();
			} catch {
				// Cannot tell: treat as busy rather than end someone's chat.
				idle = false;
			}
			if (this.disposed) return;
			if (!idle) {
				if (!this.told) {
					this.told = true;
					this.options.notify(
						"HitchQuill saved your settings. It will apply them when your running chats finish, so nothing is stopped.",
					);
				}
				this.waiting = true;
				this.schedule(this.options.pollMs ?? 5_000);
				return;
			}
			this.reasons.clear();
			this.told = false;
			this.waiting = false;
			try {
				await this.options.restart();
			} catch {
				// The restart reports its own failure.
			}
		} finally {
			this.checking = false;
		}
	}

	/** True while a restart is waiting for running chats to finish. */
	get isWaiting(): boolean {
		return this.waiting;
	}
}
