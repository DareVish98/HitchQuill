// Preview fixture for budget.html: the REAL chat webview (chat.js, chat.css,
// budget.css) showing the usage limit banner above the text box. A stand-in
// plays the host and the control plane (budget-preview-host.js). Variants:
//   #b85       the first warning (85% of the limit)
//   #b95       the second warning (96%)
//   #limit     at the limit: new runs are paused
//   #pending   a request is with approvers: the strip is a status line
//   #dismissed the person dismissed this level: nothing shows
//   #off       limits are off (no status): nothing shows
//   #stopped   the person dismissed the 95% banner, then a run was stopped at the
//              limit (the daemon's budget_exhausted error): the limit banner returns
// Query: ?edition=business, ?auto=open (open the dialog), ?auto=submit&pick=0|1|2
// (also send it), ?limit=<dollars> (e.g. 800 so every amount needs approval).
import {
	attachPreviewHost,
	autoDrive,
	previewState,
} from "./budget-preview-host.js";

const { emit } = window.hitchquillPreview;
const variant = location.hash.slice(1) || "b85";

emit({ type: "connectionState", state: "connected" });
emit({ type: "composerReady" });
emit({ type: "model", label: "team_claude-opus-5-5" });
emit({
	type: "effort",
	supported: true,
	levels: ["low", "medium", "high", "xhigh"],
	value: "medium",
});
emit({ type: "harness", label: "HitchQuill native" });
emit({ type: "permissionModeChanged", mode: "review" });
emit({ type: "workspaceInfo", branch: "nova-opener-rename", folder: "nova" });
emit({ type: "reset", loading: true });
emit({
	type: "metadata",
	sessionId: "session-preview",
	draftId: "draft-preview",
	bound: true,
	title: "Rename LinkPath",
	folder: "Nova",
	model: "team_claude-opus-5-5",
	mode: "Agent",
});
emit({ type: "historyComplete", plans: {}, checkpoints: {}, activeRunIds: [] });
// A finished turn, restored as history, so the page is at rest.
const earlier = new Date(Date.now() - 4 * 60_000).toISOString();
emit({
	type: "history",
	role: "user",
	id: "m1",
	text: "Rename LinkPath to WithPortalUrl everywhere and run the linker tests.",
	createdAt: earlier,
});
emit({
	type: "history",
	role: "assistant",
	id: "m2",
	text: "Renamed `LinkPath` to `WithPortalUrl` in 2 files. The opener tests pass (38 of 38).",
	createdAt: earlier,
	model: "team_claude-opus-5-5",
});
emit({ type: "status", text: "Idle", state: "idle" });

const used = {
	b85: 85,
	b95: 96,
	limit: 100,
	pending: 100,
	dismissed: 96,
	stopped: 97,
};
if (variant === "off") emit({ type: "budgetStatus", status: null });
else
	attachPreviewHost({
		emit,
		state: previewState({
			used: used[variant] ?? 85,
			pending: variant === "pending",
			dismissed: variant === "dismissed" || variant === "stopped",
		}),
	});
// A run stopped at the limit: the host tells the chat after the status arrives.
if (variant === "stopped")
	setTimeout(() => emit({ type: "budgetRefused" }), 300);
autoDrive(".budget-banner .t-primary");
