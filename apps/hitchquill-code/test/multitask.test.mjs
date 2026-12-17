import assert from "node:assert/strict";
import test from "node:test";
import {
	summarizeTaskList,
	taskCardState,
} from "../extension/media/task-ui.mjs";

test("task card state reflects lifecycle", () => {
	assert.deepEqual(
		taskCardState({
			event: { type: "started", taskId: "task-1", title: "Explore auth" },
		}),
		{
			taskId: "task-1",
			title: "Explore auth",
			status: "running",
			detail: "",
			canCancel: true,
			canView: false,
		},
	);
	assert.deepEqual(
		taskCardState({
			event: {
				type: "completed",
				taskId: "task-1",
				result: "Found 3 callers",
			},
		}).status,
		"complete",
	);
});

test("summarizeTaskList projects daemon tasks for sidebar views", () => {
	assert.deepEqual(
		summarizeTaskList([
			{
				taskId: "task-1",
				description: "Explore",
				status: "running",
				subagentType: "explore",
			},
		]),
		[
			{
				taskId: "task-1",
				description: "Explore",
				status: "running",
				subagentType: "explore",
			},
		],
	);
});
