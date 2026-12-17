// The full pipeline view (an editor tab): the pipeline as GitLab draws it, with
// its child and downstream pipelines, Retry on failed jobs and Play on manual
// ones. The extension sends the pipeline whenever it changes.

import { ciGraphStages, ciJobIcon, ciJobLabel } from "./ci-graph.mjs";
import { createCiGraph } from "./ci-graph-ui.mjs";
import { icon } from "./icons.mjs";
import { installUiSnapshot } from "./ui-snapshot.mjs";

const vscode = acquireVsCodeApi();
installUiSnapshot(vscode);
const root = document.getElementById("pipeline");
const { ciGraph } = createCiGraph({
	act: (action) => vscode.postMessage({ type: "action", action }),
});

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

const STATUS_TEXT = {
	passed: "Passed",
	running: "Running",
	failed: "Failed",
	warnings: "Passed with warnings",
	manual: "Waiting for a manual job",
	none: "No status",
};
const STATUS_JOB = {
	passed: "passed",
	running: "running",
	failed: "failed",
	warnings: "warning",
	manual: "manual",
	none: "created",
};

function render(state) {
	if (!state?.ci) {
		root.replaceChildren(
			el("p", "pv-empty", "This pipeline is no longer available."),
		);
		return;
	}
	const { ci, label, title, host, project, url } = state;
	const scrollX = root.querySelector(".pv-scroll")?.scrollLeft ?? 0;
	const scrollY = document.scrollingElement?.scrollTop ?? 0;
	const status = STATUS_JOB[ci.status] ?? "created";
	const head = el("header", "pv-head");
	const badge = el("span", "pv-badge");
	badge.dataset.status = status;
	badge.append(
		icon(ciJobIcon(status), { size: "sm", label: ciJobLabel(status) }),
		el("span", "", STATUS_TEXT[ci.status] ?? ci.status),
	);
	const heading = el(
		"h1",
		"",
		ci.pipelineId ? `Pipeline #${ci.pipelineId}` : "Pipeline",
	);
	const sub = el("div", "pv-sub");
	sub.append(el("span", "", label));
	if (title) sub.append(" · ", title);
	if (typeof ci.total === "number" && ci.total > 0)
		sub.append(
			" · ",
			ci.status === "running"
				? `${ci.unfinished} of ${ci.total} jobs left`
				: `${ci.total} jobs`,
		);
	head.append(heading, badge);
	if (typeof ci.approved === "boolean") {
		const approval = el("span", "pv-badge pv-approval");
		approval.dataset.status = ci.approved ? "passed" : "warning";
		approval.append(
			icon(ci.approved ? "ci-passed" : "clock", { size: "sm" }),
			el("span", "", ci.approved ? "Approved" : "Not approved"),
		);
		head.append(approval);
	}
	head.append(sub);
	const stages = ciGraphStages(ci);
	const body = el("div", "pv-scroll");
	if (stages) body.append(ciGraph(stages, { host, project }));
	else
		body.append(
			el("p", "pv-empty", "No jobs have been read for this pipeline yet."),
		);
	const foot = el("footer", "pv-foot");
	if (typeof url === "string" && /^https?:\/\//.test(url)) {
		const link = el("a", "pv-open", "Open pipeline in GitLab");
		link.href = url;
		foot.append(link);
	}
	root.replaceChildren(head, body, ...(foot.childNodes.length ? [foot] : []));
	body.scrollLeft = scrollX;
	if (document.scrollingElement) document.scrollingElement.scrollTop = scrollY;
}

window.addEventListener("message", (event) => {
	if (event.data?.type === "pipeline") render(event.data.state);
});
vscode.postMessage({ type: "ready" });
