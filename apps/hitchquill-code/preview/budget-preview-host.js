// Preview only. Stands in for the extension host and the control plane so the
// REAL chat and Library webviews can be driven in a browser: it sends the same
// `budgetStatus` message the host sends, and answers `budgetRequest`,
// `budgetDismiss`, `budgetCancel` and `budgetRefresh` the way the server does
// (a request below 40% is refused, a new limit within the edition's ceiling is
// approved at once, anything above waits for approvers).
//
// Query: ?edition=business  ?used=<percent>  ?limit=<dollars>  ?pending=1
//        ?dismissed=1  ?auto=open|submit  &pick=<amount index>
import { EDITIONS } from "./budget-config.js";

const MICROS = 1_000_000;
const params = new URLSearchParams(location.search);

export function previewEdition() {
	return params.get("edition") === "business" ? "business" : "developer";
}

export function previewState(defaults = {}) {
	const edition = previewEdition();
	const config = EDITIONS[edition];
	return {
		edition,
		limit: Number(params.get("limit") ?? defaults.limit ?? config.base),
		used: Number(params.get("used") ?? defaults.used ?? 85),
		pending: params.has("pending") || Boolean(defaults.pending),
		dismissed: params.has("dismissed") || Boolean(defaults.dismissed),
	};
}

/** The status the control plane would send for this state. */
export function toStatus(state) {
	const config = EDITIONS[state.edition];
	const now = new Date();
	const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
	const end = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
	);
	const percent = Math.floor(state.used);
	const level =
		percent >= 100 ? 100 : percent >= 95 ? 95 : percent >= 85 ? 85 : null;
	const usedDollars = (state.limit * state.used) / 100;
	const second = config.amounts[Math.min(1, config.amounts.length - 1)];
	return {
		enabled: true,
		edition: state.edition,
		limitMicros: String(Math.round(state.limit * MICROS)),
		startingLimitMicros: String(config.base * MICROS),
		usedMicros: String(Math.round(usedDollars * MICROS)),
		usedPercent: percent,
		level,
		dismissed: state.dismissed,
		periodStart: start.toISOString(),
		resetsAt: end.toISOString(),
		showRequestAction: true,
		minRequestPercent: config.minUsagePercent,
		pendingRequest: state.pending
			? {
					id: "request-1",
					amountMicros: String(second * MICROS),
					newLimitMicros: String((state.limit + second) * MICROS),
					createdAt: new Date(now.getTime() - 3_600_000).toISOString(),
					version: 1,
				}
			: null,
		amounts: config.amounts.map((amount) => ({
			amountMicros: String(amount * MICROS),
			newLimitMicros: String((state.limit + amount) * MICROS),
			instant: state.limit + amount <= config.ceiling,
		})),
	};
}

/** Sends the status now and plays the host for everything the webview asks. */
export function attachPreviewHost({ emit, state }) {
	const config = EDITIONS[state.edition];
	const send = () => emit({ type: "budgetStatus", status: toStatus(state) });
	window.addEventListener("hitchquill-preview-post", (event) => {
		const message = event.detail ?? {};
		if (message.type === "budgetRefresh") return send();
		if (message.type === "budgetDismiss") {
			state.dismissed = true;
			return;
		}
		if (message.type === "budgetCancel") {
			state.pending = false;
			emit({
				type: "budgetRequestResult",
				requestId: message.requestId,
				result: { status: 200, body: {} },
			});
			return send();
		}
		if (message.type !== "budgetRequest") return;
		const amount = Number(message.amountMicros) / MICROS;
		let result;
		if (!config.amounts.includes(amount))
			result = { status: 422, body: { error: "amount_not_offered" } };
		else if (Math.floor(state.used) < config.minUsagePercent)
			result = {
				status: 422,
				body: {
					error: "usage_too_low",
					usedPercent: Math.floor(state.used),
					minPercent: config.minUsagePercent,
					remainingMicros: String(
						Math.round(
							(state.limit - (state.limit * state.used) / 100) * MICROS,
						),
					),
				},
			};
		else if (state.pending)
			result = { status: 200, body: { existingPending: true, instant: false } };
		else if (state.limit + amount <= config.ceiling) {
			const usedDollars = (state.limit * state.used) / 100;
			state.limit += amount;
			state.used = (usedDollars / state.limit) * 100;
			state.dismissed = false;
			result = {
				status: 201,
				body: { instant: true, newLimitMicros: String(state.limit * MICROS) },
			};
		} else {
			state.pending = true;
			result = {
				status: 201,
				body: {
					instant: false,
					newLimitMicros: String((state.limit + amount) * MICROS),
				},
			};
		}
		// The server takes a moment; so does the preview.
		setTimeout(() => {
			emit({
				type: "budgetRequestResult",
				requestId: message.requestId,
				result,
			});
			send();
		}, 350);
	});
	send();
}

/** ?auto=open clicks Request usage; ?auto=submit also picks an amount and sends. */
export function autoDrive(requestButton) {
	const auto = params.get("auto");
	if (!auto) return;
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	(async () => {
		await wait(600);
		const button = document.querySelector(requestButton);
		if (!(button instanceof HTMLElement)) return;
		button.click();
		if (auto !== "submit") return;
		await wait(250);
		const pick = Number(params.get("pick") ?? 1);
		document.querySelectorAll('input[name="budget-amount"]')[pick]?.click();
		await wait(150);
		const area = document.getElementById("budget-reason");
		if (area instanceof HTMLTextAreaElement && area.value.trim().length < 3) {
			area.value = "Finishing the Nova migration this week.";
			area.dispatchEvent(new Event("input", { bubbles: true }));
		}
		await wait(150);
		document.querySelector(".budget-dialog .t-primary")?.click();
	})();
}
