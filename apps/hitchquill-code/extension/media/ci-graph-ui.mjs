// The pipeline graph as GitLab draws it: a column per stage of job rows, then
// the child and downstream pipelines. Shared by the Review panel's card and
// the full pipeline tab. `act` receives the actions a job button asks for.

import {
	CI_ACTION_LABEL,
	ciDownstreamsOf,
	ciDuration,
	ciJobAction,
	ciJobIcon,
	ciJobLabel,
	ciStageProgress,
	ciStageSummary,
} from "./ci-graph.mjs";
import { icon } from "./icons.mjs";

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

export function createCiGraph({ act }) {
	/** One job's row: its status icon and full name (a link to its page on GitLab
	 * when it has one), and, for a failed job, a Retry button, or for a manual one
	 * a Play button, so it can be started without leaving the panel. `scope` is
	 * the GitLab host and project the job belongs to. */
	function ciJobItem(job, scope) {
		const item = el("li", "rv-ci-gjob-item");
		const label = ciJobLabel(job.status);
		const took = job.seconds === undefined ? "" : ciDuration(job.seconds);
		const url =
			typeof job.url === "string" && /^https?:\/\//.test(job.url)
				? job.url
				: undefined;
		const row = url ? el("a", "rv-ci-gjob") : el("div", "rv-ci-gjob");
		if (url) row.href = url;
		row.dataset.status = job.status;
		item.dataset.status = job.status;
		row.title = took ? `${label} · ${took}` : label;
		row.append(
			icon(ciJobIcon(job.status), { size: "sm", label }),
			el("span", "rv-ci-gjob-name", job.name),
		);
		if (url) {
			const open = icon("external", { size: "sm" });
			open.classList.add("rv-ci-gjob-open");
			row.append(open);
		}
		item.append(row);
		const op = scope ? ciJobAction(job) : undefined;
		if (op) {
			const button = el("button", "rv-ci-gjob-act");
			button.type = "button";
			button.dataset.op = op;
			button.append(
				icon(op === "retry" ? "refresh" : "ci-manual", { size: "sm" }),
				el("span", "", CI_ACTION_LABEL[op]),
			);
			button.title = `${CI_ACTION_LABEL[op]} ${job.name}`;
			button.setAttribute("aria-label", `${CI_ACTION_LABEL[op]} ${job.name}`);
			button.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				button.disabled = true;
				button.classList.add("is-busy");
				act({
					type: "ciJob",
					host: scope.host,
					project: scope.project,
					jobId: job.id,
					op,
				});
				// The panel redraws when the job has started; if GitLab refused,
				// the person is told, and the button is usable again.
				setTimeout(() => {
					button.disabled = false;
					button.classList.remove("is-busy");
				}, 8000);
			});
			item.append(button);
		}
		return item;
	}

	/** A pipeline started by a trigger job (a child pipeline, or one in another
	 * project): its stages one under another, each with its jobs, and the
	 * pipelines those trigger, indented below. */
	function ciDownstreamBlock(trigger, pipeline, scope, depth) {
		const block = el("div", "rv-ci-ds");
		block.dataset.status = pipeline.status;
		const label = ciJobLabel(pipeline.status);
		const head = el(
			pipeline.url && /^https?:\/\//.test(pipeline.url) ? "a" : "div",
			"rv-ci-ds-head",
		);
		if (head instanceof HTMLAnchorElement) head.href = pipeline.url;
		head.title = `${trigger.name}: ${label}`;
		head.append(
			icon(ciJobIcon(pipeline.status), { size: "sm", label }),
			el("span", "rv-ci-ds-name", trigger.name),
			el("span", "rv-ci-ds-id", `#${pipeline.id}`),
		);
		block.append(head);
		const inner =
			pipeline.projectId === undefined
				? scope
				: scope && { host: scope.host, project: String(pipeline.projectId) };
		for (const stage of pipeline.stages ?? []) {
			if (!stage.jobs?.length) continue;
			const group = el("div", "rv-ci-ds-stage");
			group.dataset.status = stage.status;
			group.append(
				el(
					"div",
					"rv-ci-ds-stage-name",
					`${stage.name} ${ciStageProgress(stage)}`,
				),
			);
			const jobs = el("ul", "rv-ci-stage-jobs");
			for (const job of stage.jobs) jobs.append(ciJobItem(job, inner));
			group.append(jobs);
			block.append(group);
		}
		if (depth < 4) {
			for (const nested of ciDownstreamsOf(pipeline.stages)) {
				const wrap = el("div", "rv-ci-ds-nested");
				wrap.append(
					ciDownstreamBlock(nested.trigger, nested.pipeline, inner, depth + 1),
				);
				block.append(wrap);
			}
		}
		return block;
	}

	/** The pipeline as GitLab's graph does: a column per stage (in pipeline
	 * order) of job rows, each with its status icon and full, wrapping name, then
	 * a column for the child and downstream pipelines its trigger jobs started.
	 * A job with a page on GitLab is a link to it. Scrolls sideways when wide. */
	function ciGraph(stages, scope) {
		const graph = el("div", "rv-ci-graph");
		graph.tabIndex = 0;
		graph.setAttribute("role", "group");
		graph.setAttribute("aria-label", "Pipeline stages");
		let columnIndex = 0;
		for (const stage of stages) {
			const column = el("div", "rv-ci-stage");
			column.dataset.status = stage.status;
			column.setAttribute("role", "group");
			column.setAttribute("aria-label", ciStageSummary(stage));
			const head = el("div", "rv-ci-stage-head");
			head.title = ciStageSummary(stage);
			head.append(
				icon(ciJobIcon(stage.status), { size: "sm" }),
				el("span", "rv-ci-stage-name", stage.name),
				el("span", "rv-ci-stage-count", ciStageProgress(stage)),
			);
			const jobs = el("ul", "rv-ci-stage-jobs");
			jobs.dataset.col = String(columnIndex++);
			for (const job of stage.jobs) jobs.append(ciJobItem(job, scope));
			column.append(head, jobs);
			graph.append(column);
		}
		const downstream = ciDownstreamsOf(stages);
		if (downstream.length) {
			const column = el("div", "rv-ci-stage rv-ci-downstream");
			column.setAttribute("role", "group");
			column.setAttribute("aria-label", "Downstream pipelines");
			const head = el("div", "rv-ci-stage-head");
			head.append(
				icon("ci-running", { size: "sm" }),
				el("span", "rv-ci-stage-name", "Downstream"),
				el("span", "rv-ci-stage-count", String(downstream.length)),
			);
			const body = el("div", "rv-ci-ds-list");
			body.dataset.col = "ds";
			for (const { trigger, pipeline } of downstream)
				body.append(ciDownstreamBlock(trigger, pipeline, scope, 1));
			column.append(head, body);
			graph.append(column);
		}
		return graph;
	}

	return { ciGraph };
}
