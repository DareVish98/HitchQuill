// Made-up data for the account requests. The account starts signed in with
// a work account; open the preview with #signed-out to start signed out and
// see the sign-in gate, or #no-server for a build with no team server.
import { emit, wait } from "./bus.js";

const flags = new Set(location.hash.slice(1).split(","));
const server = !flags.has("no-server");
const state = {
	signedIn: server && !flags.has("signed-out"),
	signingIn: false,
	provider: {
		kind: "databricks",
		baseUrl: "http://127.0.0.1:11434/v1",
		localServer: "ollama",
		databricksHost: "https://workspace.example.com",
		databricksAuth: "oauth-user",
		databricksCliProfile: "DEFAULT",
		hasApiKey: false,
		databricksSignedIn: true,
		setUp: true,
		fake: false,
	},
	themeColours: {},
	notifications: { style: "quiet" },
	connection: "connected",
};
let pendingSignIn = 0;

const status = () => ({
	workAccount: server,
	server,
	signedIn: state.signedIn,
	signingIn: state.signingIn,
	...(state.signedIn ? { name: "Alex Morgan", email: "alex@example.com" } : {}),
	admin: state.signedIn,
	edition: "business",
	status: state.signedIn
		? "Signed in with Azure AD"
		: server
			? "Not signed in"
			: "Working on this computer",
	provider: { ...state.provider },
	notifications: state.notifications,
	themeColours: state.themeColours,
	updates: server,
});

/** The preview's stand-in for copying in the main process. */
const copy = (text) => navigator.clipboard?.writeText(text).catch(() => {});

export const accountHandlers = {
	"account.status": () => status(),
	"account.signIn": () => {
		state.signingIn = true;
		const attempt = ++pendingSignIn;
		// The browser sign-in "lands" a moment later.
		setTimeout(() => {
			if (attempt !== pendingSignIn || !state.signingIn) return;
			state.signingIn = false;
			state.signedIn = true;
			emit({ topic: "account", change: "status", signIn: "done" });
		}, 1800);
		return { url: "https://server.example.com/auth/start?state=preview" };
	},
	"account.cancelSignIn": () => {
		state.signingIn = false;
		pendingSignIn++;
		emit({ topic: "account", change: "status", signIn: "ended" });
		return { ok: true };
	},
	"account.workingRuns": () => ({ count: 1 }),
	"account.signOut": async () => {
		await wait(400);
		state.signedIn = false;
		return { ok: true };
	},
	"account.databricksSignIn": async () => {
		await wait(1200);
		state.provider.databricksSignedIn = true;
		state.provider.databricksAuth = "oauth-user";
		return { ok: true };
	},
	"account.provider.save": async (fields) => {
		await wait(500);
		const { provider, apiKey, keepKey, ...rest } = fields;
		Object.assign(state.provider, rest, { kind: provider });
		if (apiKey) state.provider.hasApiKey = true;
		else if (
			!keepKey &&
			provider === "databricks" &&
			rest.databricksAuth !== "pat"
		)
			state.provider.hasApiKey = false;
		return { ok: true, restarted: 2, failed: [] };
	},
	"account.provider.test": async () => {
		await wait(700);
		if (
			state.provider.kind === "openai-compatible" &&
			!state.provider.hasApiKey
		)
			return {
				ok: false,
				message: "The endpoint refused the request (HTTP 401)",
				latencyMs: 210,
				issues: ["Add an API key for this endpoint."],
			};
		return {
			ok: true,
			message: "Ready",
			latencyMs: 340,
			model:
				state.provider.kind === "databricks"
					? "claude-sonnet"
					: "qwen2.5-coder",
			models: 6,
			issues: [],
		};
	},
	"account.provider.done": () => ({ ok: true }),
	"account.restartDaemons": async () => {
		state.connection = "disconnected";
		await wait(900);
		state.connection = "connected";
		return { restarted: 2, failed: [] };
	},
	"account.connection": () => ({ status: state.connection }),
	"account.copySupportDetails": () => {
		copy(
			"HitchQuill support details\nVersion: 2.0.0\nEdition: app (business view)\nSystem: darwin arm64\nState: ready\n\nRecent log (credentials removed):\n[daemon] ready",
		);
		return { ok: true };
	},
	"account.feedback.send": () => ({ ok: true }),
	"account.feedback.mine": () => ({ signedIn: state.signedIn, items: [] }),
	"account.feedback.reply": () => ({ ok: true }),
	"account.updates.check": async () => {
		await wait(600);
		return server
			? { status: "available", version: "0.2.0", notes: true, download: true }
			: { status: "no-source" };
	},
	"account.updates.open": () => ({ ok: true }),
	"account.openDashboard": () => {
		if (!server) throw new Error("This build has no team server");
		return { ok: true };
	},
	"account.reconcileUsage": async () => {
		await wait(500);
		return {
			checked: 42,
			differing: 0,
			sent: 0,
			failed: 0,
			signedOut: !state.signedIn,
		};
	},
	"account.notify": () => ({ shown: false, reason: "preview" }),
	"account.setThemeColours": ({ accent, grey }) => {
		state.themeColours = { accent, grey };
		return { ok: true };
	},
	"account.quit": () => {
		document.body.replaceChildren(
			Object.assign(document.createElement("p"), {
				textContent: "HitchQuill closed (preview).",
				style: "padding: 40px; font: 14px sans-serif; color: #999",
			}),
		);
		return { ok: true };
	},
};

// Hooks for clicking through: an expired Databricks sign-in, a lost agent,
// and a chat run's events (what the notifier reacts to).
window.hqPreviewAccount = {
	databricksExpired: () =>
		emit({ topic: "account", databricksNeeded: "expired" }),
	disconnect: () => {
		state.connection = "disconnected";
	},
	reconnect: () => {
		state.connection = "connected";
	},
	run: (sessionId, event, extra = {}) =>
		emit({
			topic: "run",
			sessionId,
			runId: `notice-${Date.now()}`,
			event,
			...extra,
		}),
};
