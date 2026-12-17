/**
 * The models an administrator has switched off, applied on the person's computer.
 *
 * The control plane keeps a deny list for the organisation (`GET /v1/model-controls`).
 * This reads it with the person's sign-in, keeps the last list it was given (also
 * on disk, so a restart while offline does not lift it), and does two things:
 *
 *  - hides switched-off models from every list the app builds a picker from, and
 *    from the automatic choices (the cheap utility model, auto-routing), so
 *    nothing picks one for the person;
 *  - refuses a model request for one, in front of the provider's `fetch`, so a
 *    chat, a title, a subagent or an orchestration child can never reach it.
 *
 * Like the usage-limit gate this runs on the person's own computer, which sends
 * model requests straight to the provider: it is a guard rail against choosing
 * the wrong model, not a security boundary against someone determined to reach
 * the provider another way. Cloud tasks are different: they go through the
 * control plane's model proxy, which enforces the same list server-side.
 *
 * It errs towards letting work continue when it cannot know: before the first
 * successful read (not signed in, control plane unreachable) nothing is blocked;
 * after one, the last list keeps applying. `HITCHQUILL_MODEL_CONTROLS=off` turns it off.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
	type DisabledBy,
	filterEnabledModels,
	type ModelControls,
	modelDisabledBy,
	modelDisabledMessage,
	normalizeModelControls,
} from "@hitchquill/core";

type Fetch = typeof globalThis.fetch;

/** Thrown instead of sending a request for a model an admin switched off. */
export class ModelDisabledError extends Error {
	readonly code = "model_disabled";
	constructor(
		message: string,
		readonly model: string,
	) {
		super(message);
		this.name = "ModelDisabledError";
	}
}

export type ModelControlsSource = {
	/** False when the person is not signed in to the control plane. */
	signedIn(): boolean;
	/** The control plane's address, so a list kept for another one is not used. */
	serverUrl(): string | undefined;
	/** One read of `/v1/model-controls`. Resolves to the answer whatever its status. */
	get(timeoutMs: number): Promise<{ status: number; body: unknown }>;
};

export type ModelControlsGateOptions = {
	source: ModelControlsSource;
	/** Where the last list is kept between runs. Unset: not kept. */
	cachePath?: string;
	/** How often a fresh list is read once one has been. */
	refreshMs?: number;
	/** How often to try before the first successful read. */
	retryMs?: number;
	enabled?: boolean;
	log?(message: string): void;
	now?(): number;
};

const COMPLETION_PATH = /\/(?:chat\/completions|responses|invocations)$/;

/** The model a completion request is for, whether or not it belongs to a run. */
export function modelOfCompletion(
	input: Parameters<Fetch>[0],
	init?: RequestInit,
): string | undefined {
	const method = (
		init?.method ?? (input instanceof Request ? input.method : "GET")
	).toUpperCase();
	if (method !== "POST" || typeof init?.body !== "string") return undefined;
	let url: URL;
	try {
		url = new URL(
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url,
		);
	} catch {
		return undefined;
	}
	if (!COMPLETION_PATH.test(url.pathname)) return undefined;
	let body: unknown;
	try {
		body = JSON.parse(init.body);
	} catch {
		return undefined;
	}
	const named =
		body && typeof body === "object" && "model" in body
			? (body as { model?: unknown }).model
			: undefined;
	if (typeof named === "string" && named) return named;
	const endpoint = /\/serving-endpoints\/([^/]+)\/invocations$/.exec(
		url.pathname,
	)?.[1];
	return endpoint ? decodeURIComponent(endpoint) : undefined;
}

type Known = {
	controls: ModelControls;
	version: number;
	fetchedAt: number;
};

export class ModelControlsGate {
	private known: Known | undefined;
	private lastAttempt = 0;
	private timer: ReturnType<typeof setInterval> | undefined;
	private readonly refreshMs: number;
	private readonly retryMs: number;
	private readonly enabled: boolean;

	constructor(private readonly options: ModelControlsGateOptions) {
		this.refreshMs = options.refreshMs ?? 5 * 60_000;
		this.retryMs = options.retryMs ?? 30_000;
		this.enabled = options.enabled !== false;
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	/** The list in force, or undefined while none has been read. */
	get controls(): ModelControls | undefined {
		return this.known?.controls;
	}

	get version(): number | undefined {
		return this.known?.version;
	}

	/** Reads the list kept from last time, then keeps it fresh. */
	async start(): Promise<void> {
		if (!this.enabled) return;
		await this.loadCache();
		this.timer = setInterval(() => void this.tick(), 30_000);
		this.timer.unref?.();
		void this.tick();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	private async tick(): Promise<void> {
		if (!this.options.source.signedIn()) return;
		const due = this.known ? this.refreshMs : this.retryMs;
		if (this.now() - this.lastAttempt < due) return;
		await this.refresh();
	}

	/** One read. Keeps the list already held when it fails. Returns whether it changed. */
	async refresh(): Promise<boolean> {
		if (!this.enabled) return false;
		this.lastAttempt = this.now();
		let answer: { status: number; body: unknown };
		try {
			answer = await this.options.source.get(5_000);
		} catch (error) {
			this.options.log?.(
				`model controls: could not read the list (${error instanceof Error ? error.message : String(error)}); keeping the last one`,
			);
			return false;
		}
		const body = answer.body as
			| {
					disabledGroups?: unknown;
					disabledModels?: unknown;
					version?: unknown;
			  }
			| undefined;
		if (
			answer.status !== 200 ||
			!body ||
			!Array.isArray(body.disabledGroups) ||
			!Array.isArray(body.disabledModels)
		) {
			// An older control plane has no such route (404), or the person's
			// token cannot read it: keep what is held.
			if (answer.status !== 404)
				this.options.log?.(
					`model controls: the control plane answered ${answer.status}; keeping the last list`,
				);
			return false;
		}
		const strings = (value: unknown[]) =>
			value.filter((item): item is string => typeof item === "string");
		const controls = normalizeModelControls({
			disabledGroups: strings(body.disabledGroups),
			disabledModels: strings(body.disabledModels),
		});
		const version = typeof body.version === "number" ? body.version : 0;
		const changed =
			JSON.stringify(controls) !== JSON.stringify(this.known?.controls);
		this.known = { controls, version, fetchedAt: this.now() };
		await this.saveCache().catch(() => undefined);
		if (changed)
			this.options.log?.(
				`model controls: ${controls.disabledGroups.length} families and ${controls.disabledModels.length} models are switched off`,
			);
		return changed;
	}

	private async loadCache(): Promise<void> {
		const path = this.options.cachePath;
		if (!path) return;
		try {
			const saved = JSON.parse(await readFile(path, "utf8")) as {
				serverUrl?: string;
				version?: number;
				disabledGroups?: string[];
				disabledModels?: string[];
				fetchedAt?: number;
			};
			const here = this.options.source.serverUrl();
			// A list kept for a different control plane is someone else's policy.
			if (saved.serverUrl && here && saved.serverUrl !== here) return;
			if (
				!Array.isArray(saved.disabledGroups) ||
				!Array.isArray(saved.disabledModels)
			)
				return;
			this.known = {
				controls: normalizeModelControls(saved),
				version: saved.version ?? 0,
				fetchedAt: saved.fetchedAt ?? 0,
			};
		} catch {
			// No list kept yet: nothing is blocked until the first read.
		}
	}

	private async saveCache(): Promise<void> {
		const path = this.options.cachePath;
		if (!path || !this.known) return;
		await mkdir(dirname(path), { recursive: true });
		const temporary = `${path}.${process.pid}.tmp`;
		await writeFile(
			temporary,
			JSON.stringify({
				serverUrl: this.options.source.serverUrl(),
				version: this.known.version,
				fetchedAt: this.known.fetchedAt,
				...this.known.controls,
			}),
			{ mode: 0o600 },
		);
		await rename(temporary, path);
	}

	disabledBy(model: string | undefined): DisabledBy | undefined {
		return this.enabled ? modelDisabledBy(this.controls, model) : undefined;
	}

	/** Throws a `ModelDisabledError` for a switched-off model. */
	check(model: string | undefined): void {
		const why = this.disabledBy(model);
		if (why && model)
			throw new ModelDisabledError(modelDisabledMessage(model, why), model);
	}

	/** The models people may choose: the list without the switched-off ones. */
	filter<T extends { id: string }>(models: T[]): T[] {
		return this.enabled ? filterEnabledModels(this.controls, models) : models;
	}

	/** The provider's fetch, with the check in front of every completion request. */
	wrap(inner: Fetch): Fetch {
		if (!this.enabled) return inner;
		return async (input, init) => {
			const model = modelOfCompletion(input, init);
			if (model) this.check(model);
			return inner(input, init);
		};
	}
}
