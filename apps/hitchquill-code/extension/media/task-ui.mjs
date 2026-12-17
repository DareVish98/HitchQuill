export function taskCardState(event = {}) {
	const task = event.event || event;
	const type = task.type || "started";
	return {
		taskId: task.taskId || "",
		title: task.title || task.taskId || "Task",
		status:
			type === "completed"
				? "complete"
				: type === "failed"
					? "failed"
					: "running",
		detail: task.message || task.result || task.error || "",
		canCancel: type === "started" || type === "progress",
		canView: type === "completed" || type === "failed",
	};
}

export function summarizeTaskList(tasks = []) {
	return tasks.map((task) => ({
		taskId: task.taskId,
		description: task.description,
		status: task.status,
		subagentType: task.subagentType,
	}));
}
