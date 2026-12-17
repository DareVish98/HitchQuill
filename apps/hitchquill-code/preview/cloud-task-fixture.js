// A running scheduled task with three sub-agents: one still working, one done,
// one failed. The host's log answers are faked from the lines below.
const log = [
	"∴ I'll queue the MRs and hand each to a reviewer.",
	"▷ sub-agent: Review MR 4062",
	"▷ sub-agent: Review MR 4036",
	"▷ sub-agent: Review MR 4002",
	"↳▶ Review MR 4062: readFile: platform_tools_helpers.py",
	"↳∴ Review MR 4036: The diff moves the shared suite helpers, so I should check who imports them before judging the change.",
	"↳▶ Review MR 4036: grepSearch: ^def _in_shared_suite_process",
	"↳◀ Review MR 4036: grepSearch: ^def _in_shared_suite_process",
	"↳∴ Review MR 4036: Two callers, both updated. Nothing else depends on it.",
	"↳▶ Review MR 4002: run: git diff origin/master...HEAD",
	"↳◀ Review MR 4002: run: git diff origin/master...HEAD",
	"◁ sub-agent done: Review MR 4036",
	"◁ sub-agent failed: Review MR 4002: timed out",
	"Three review workers are running.",
].join("\n");
window.addEventListener("hitchquill-preview-post", (event) => {
	const message = event.detail;
	if (message.type !== "readLog") return;
	const chunks =
		message.stream === "activity" && !message.after
			? [{ seq: 1, at: "2026-12-07T10:20:54Z", text: `${log}\n` }]
			: [];
	window.hitchquillPreview.emit({
		type: "logPage",
		reqId: message.reqId,
		chunks,
		next: 1,
	});
});
window.hitchquillPreview.emit({
	type: "task",
	task: {
		id: "t1",
		title: "Beacon MR review sweep",
		status: "running",
		state: "running",
		label: "Running",
		live: true,
		branch: "",
		model: "databricks-claude-opus-5-5",
		spend: "$1.34 spent",
		startedAt: "2026-12-07T10:16:00Z",
		subAgents: { started: 3, running: 1, waiting: 0 },
	},
});
