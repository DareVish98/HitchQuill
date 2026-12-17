import { createInterface } from "node:readline";

let pendingChildApproval;
const lines = createInterface({ input: process.stdin, terminal: false });

lines.on("line", (line) => {
	const request = JSON.parse(line);
	if (request.method === "initialize") {
		process.stdout.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} })}\n`,
		);
		return;
	}
	if (request.method === "approval/list") {
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: request.id,
				result: {
					items: pendingChildApproval
						? [
								{
									requestId: "child-request",
									sessionId: pendingChildApproval.sessionId,
									runId: "child-run",
									parentRunId: pendingChildApproval.parentRunId,
									effect: "execute",
									reason: "execute requires approval",
									permissionMode: "review",
									permissionSource: "inherited",
									createdAt: new Date().toISOString(),
								},
							]
						: [],
				},
			})}\n`,
		);
		return;
	}
	if (request.method === "approval/decide") {
		// The run only finishes once its sub-agent's approval was answered under
		// the child's run id, with a reason the model can act on.
		const { sessionId, runId, decision, reason } = request.params;
		const parentRunId = pendingChildApproval?.parentRunId;
		process.stdout.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { accepted: true } })}\n`,
		);
		const send = (sequence, event) =>
			process.stdout.write(
				`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, runId: parentRunId, sequence, event } })}\n`,
			);
		send(0, {
			type: "text",
			text: `child=${runId} decision=${decision} reason=${reason ?? ""}`,
		});
		send(1, { type: "done" });
		return;
	}
	if (
		request.method === "session/prompt" &&
		/child approval/.test(request.params.prompt)
	) {
		const { sessionId, runId } = request.params;
		pendingChildApproval = { sessionId, parentRunId: runId };
		process.stdout.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { accepted: true, sessionId, runId } })}\n`,
		);
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					runId: "child-run",
					sequence: 0,
					event: {
						type: "approval_request",
						requestId: "child-request",
						reason: "execute requires approval",
						effect: "execute",
						parentRunId: runId,
					},
				},
			})}\n`,
		);
		return;
	}
	if (request.method === "session/prompt") {
		const { sessionId, runId } = request.params;
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: request.id,
				result: { accepted: true, sessionId, runId },
			})}\n`,
		);
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					runId,
					sequence: 0,
					event: { type: "text", text: "fixture response" },
				},
			})}\n`,
		);
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					runId,
					sequence: 1,
					event: { type: "done" },
				},
			})}\n`,
		);
	}
});
