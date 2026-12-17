import * as vscode from "vscode";
import { discoverCandidateRepoRoots } from "./crossRepoSessions";
import {
	DATABRICKS_SIGN_IN_ERROR,
	promptDatabricksSignIn,
} from "./databricksSignInPrompt";
import {
	AUTO_MODEL_ID,
	configuredChatModel,
	setConfiguredChatModel,
} from "./modelConfiguration";
import type { RepoWorkspaceRegistry } from "./repoWorkspaces";
import type { DaemonClient } from "./rpc";

/**
 * Vendor id HitchQuill's models are registered under (see `HITCHQUILL_VENDOR_ID`'s
 * uses below). Purely a namespace within `vscode.lm`'s own registry --
 * unrelated to (and not required to match) `HITCHQUILL_PROVIDER_ID` in core's
 * `hitchquillSessionsProvider.ts`, though it happens to be the same string.
 */
export const HITCHQUILL_VENDOR_ID = "hitchquill";

export type HitchQuillLanguageModelProviderRegistration = vscode.Disposable & {
	refresh(): void;
};

/**
 * Registers HitchQuill's models with `vscode.lm`'s built-in model-picker
 * registry (`ILanguageModelsService`), the same mechanism Copilot's own
 * Claude Code integration uses (see `extensions/copilot/.../claudeCodeModels.ts`,
 * which this mirrors) -- so the standard chat composer's "Models" button,
 * which reads from that registry directly and knows nothing about
 * `ISessionsProvider`/`HitchQuillSessionsProvider`, actually shows HitchQuill's
 * models instead of falling back to its generic "no models" state.
 *
 * `provideLanguageModelChatResponse` is intentionally a no-op: a selected
 * model is only ever actually used via `request.model` inside
 * `nativeChat.ts`'s own chat participant (which drives requests through the
 * daemon directly, exactly as before) -- nothing ever invokes a model
 * through `vscode.lm.sendRequest` for this vendor, mirroring the Claude
 * Code provider's own "Implemented via chat participants" comment.
 */
export function registerHitchQuillLanguageModelProvider(
	daemon: DaemonClient,
	repoWorkspaces: RepoWorkspaceRegistry,
	output: vscode.OutputChannel,
	/** Settles when the organisation's defaults (the Databricks host) are written. */
	defaultsReady: Promise<unknown> = Promise.resolve(),
): HitchQuillLanguageModelProviderRegistration {
	const onDidChange = new vscode.EventEmitter<void>();
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let lastShownModelError: string | undefined;
	let retryAttempt = 0;
	let disposed = false;
	let fallbackRepoRoot: string | undefined;

	function clearRetry(): void {
		if (retryTimer) clearTimeout(retryTimer);
		retryTimer = undefined;
		retryAttempt = 0;
	}

	function scheduleRetry(): void {
		if (disposed || retryTimer) return;
		const delays = [500, 1_500, 3_000, 5_000, 10_000];
		const delay = delays[Math.min(retryAttempt, delays.length - 1)];
		retryAttempt += 1;
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			onDidChange.fire();
		}, delay);
	}

	function targetDaemon(): DaemonClient {
		const repoRoot = repoWorkspaces.lastActiveRepoRoot ?? fallbackRepoRoot;
		return repoRoot ? repoWorkspaces.pool.get(repoRoot) : daemon;
	}

	const provider: vscode.LanguageModelChatProvider = {
		onDidChangeLanguageModelChatInformation: onDidChange.event,
		async provideLanguageModelChatInformation(options, _token) {
			// Started before the defaults are in, a new user's first daemon has no
			// provider to reach, fails with "fetch failed" and is restarted.
			await defaultsReady;
			const client = targetDaemon();
			let models: Awaited<ReturnType<typeof client.listModels>> | undefined;
			try {
				await client.start();
				models = await client.listModels();
			} catch (error) {
				// An Agents window has no workspace until a chat is selected. Its
				// default daemon can point at unrelated, undecryptable home history;
				// model discovery is global, so use an available repository daemon.
				if (
					!repoWorkspaces.lastActiveRepoRoot &&
					String(error).includes("SESSION_STORE_KEY_MISMATCH")
				) {
					fallbackRepoRoot = undefined;
					for (const repoRoot of await discoverCandidateRepoRoots()) {
						try {
							const fallback = repoWorkspaces.pool.get(repoRoot);
							await fallback.start();
							models = await fallback.listModels();
							fallbackRepoRoot = repoRoot;
							break;
						} catch {
							// Try another existing repository without hiding the original
							// key-mismatch diagnostic if none can list models.
						}
					}
					if (models) {
						output.appendLine(
							`[languageModelProvider] using ${fallbackRepoRoot} for global model discovery.`,
						);
					}
				}
				if (!models) {
					const message =
						error instanceof Error ? error.message : String(error);
					output.appendLine(
						`[languageModelProvider] listModels failed: ${message}`,
					);
					// The Agents window can activate while several repository daemons
					// are still negotiating their shared registries. Returning an empty
					// list makes the native picker fall back to its generic Copilot
					// sign-in row, and the host does not ask this provider again on its
					// own. Re-fire the provider event with bounded backoff so HitchQuill's
					// Databricks models replace that transient fallback as soon as the
					// selected repository daemon is ready.
					if (!message.includes("SESSION_STORE_KEY_MISMATCH")) scheduleRetry();
					// Mirrors chat.js's own textual detection of the same daemon
					// error strings (see hitchquillSessionsBridge.ts's ListModels
					// handler) -- there's no structured "auth expired" signal to
					// check instead. `options.silent` distinguishes a background
					// resolution attempt (e.g. on startup) from the user actually
					// opening the picker; only prompt for the latter, and even
					// then only once (the shared prompt holds one dialog and goes
					// quiet after Cancel), since the picker can re-request this on
					// every keystroke/hover.
					if (DATABRICKS_SIGN_IN_ERROR.test(message) && !options.silent)
						void promptDatabricksSignIn().then(() => onDidChange.fire());
					else if (!options.silent && message !== lastShownModelError) {
						// Any other failure: say why once, instead of the picker
						// showing an unrelated generic sign-in row.
						lastShownModelError = message;
						void vscode.window
							.showWarningMessage(
								`HitchQuill couldn't load models: ${message.split("\n")[0]}`,
								"Open Diagnostics",
							)
							.then((choice) => {
								if (choice === "Open Diagnostics")
									void vscode.commands.executeCommand(
										"hitchquill.openDaemonDiagnostics",
									);
							});
					}
					return [];
				}
			}
			clearRetry();
			lastShownModelError = undefined;
			// `chatInputPart.ts`'s `isModelSupportedForMode` requires
			// `capabilities.toolCalling` to be truthy for a model to be
			// usable in Agent mode (the Agents window's own default mode)
			// -- an unset/falsy `toolCalling` silently excludes the model
			// from the picker with no error, no warning, nothing (this is
			// exactly why every model, including "Auto", disappeared even
			// after resolving successfully). Every model the daemon can
			// actually run a HitchQuill session with supports tool calling in
			// practice, so default it to `true` unless the daemon
			// explicitly says otherwise.
			// The daemon doesn't always know a model's real context/output
			// limits (`contextWindow`/`outputLimit` are optional on
			// `ProviderModel` -- see `limitsSource`), so these are only a
			// fallback for whichever model is missing them, not a value
			// every model actually has.
			const FALLBACK_INPUT_TOKENS = 128_000;
			const FALLBACK_OUTPUT_TOKENS = 8_192;
			const auto: vscode.LanguageModelChatInformation = {
				id: AUTO_MODEL_ID,
				name: "Auto",
				family: "hitchquill",
				version: "1",
				maxInputTokens: FALLBACK_INPUT_TOKENS,
				maxOutputTokens: FALLBACK_OUTPUT_TOKENS,
				capabilities: { toolCalling: true },
			};
			return [
				auto,
				...models.map((model): vscode.LanguageModelChatInformation => {
					// The picker's own "Context Size" column is
					// `maxInputTokens + maxOutputTokens` (see
					// `chatModelsWidget.ts`'s `TokenLimitsColumnRenderer`),
					// but `contextWindow` from the daemon is already the
					// model's *total* budget (input+output share it), and
					// `outputLimit` is carved out of that same total -- not
					// additional to it (this is also how the daemon's own
					// `resolveContextLimits` computes the "Available
					// window" the regular window's webview shows). Passing
					// `contextWindow` straight through as `maxInputTokens`
					// double-counted the output budget and inflated the
					// picker's column (e.g. 200k+64k shown as 264k for a
					// model with a real 200k total).
					const outputLimit = model.outputLimit ?? FALLBACK_OUTPUT_TOKENS;
					const inputLimit = model.contextWindow
						? Math.max(1, model.contextWindow - outputLimit)
						: FALLBACK_INPUT_TOKENS;
					return {
						id: model.id,
						name: model.displayName ?? model.id,
						family: model.ownedBy ?? "hitchquill",
						version: "1",
						maxInputTokens: inputLimit,
						maxOutputTokens: outputLimit,
						capabilities: { toolCalling: model.supportsTools !== false },
					};
				}),
			];
		},
		async provideLanguageModelChatResponse(
			_model,
			_messages,
			_options,
			_progress,
			_token,
		) {
			// Implemented via nativeChat.ts's chat participant -- see this
			// file's own doc comment above.
		},
		async provideTokenCount(_model, _text, _token) {
			// Token counting isn't wired up for the HitchQuill provider today.
			return 0;
		},
	};

	const registration = vscode.lm.registerLanguageModelChatProvider(
		HITCHQUILL_VENDOR_ID,
		provider,
	);
	// `ILanguageModelsService` never calls `provideLanguageModelChatInformation`
	// just because a provider registered -- resolution only happens once
	// something calls `selectLanguageModels()`, or the provider's own change
	// event fires at least once. Mirrors the Claude Code provider's own
	// `void this._getEndpoints().then(() => this._onDidChange.fire())` (see
	// this file's own doc comment) -- without it, the vendor sits registered
	// but never actually resolved, and the composer keeps showing its
	// generic empty-model-list state forever. Firing synchronously right
	// after `registerLanguageModelChatProvider` isn't enough: that call
	// dispatches an async RPC to the main thread, so a same-tick `fire()`
	// races ahead of the main side actually subscribing to this event and
	// is lost. `.then()`-ing off an actual async operation first (matching
	// Claude Code's own `_getEndpoints()` pre-fetch, not just an arbitrary
	// delay) guarantees the registration has landed by the time this fires.
	void targetDaemon()
		.start()
		.catch(() => undefined)
		.then(() => onDidChange.fire());
	const disposable = vscode.Disposable.from(onDidChange, registration);
	return {
		dispose: () => {
			disposed = true;
			clearRetry();
			disposable.dispose();
		},
		refresh: () => onDidChange.fire(),
	};
}

/**
 * If `request.model` is one of HitchQuill's own registered models (see
 * `registerHitchQuillLanguageModelProvider` above), persists it to the same
 * setting `configuredChatModel()` reads and returns the id to use for this
 * turn's actual request. Otherwise (no HitchQuill model selected -- the common
 * case before this file existed, and for any window/session that never
 * opened the picker) falls back to `configuredChatModel()` unchanged, so
 * behavior for anyone not using the new picker is untouched.
 */
export function resolveRequestedModel(request: vscode.ChatRequest): string {
	if (request.model.vendor !== HITCHQUILL_VENDOR_ID) {
		return configuredChatModel();
	}
	if (request.model.id !== (configuredChatModel() || AUTO_MODEL_ID)) {
		void setConfiguredChatModel(request.model.id);
	}
	return request.model.id === AUTO_MODEL_ID ? "" : request.model.id;
}
