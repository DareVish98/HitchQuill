// Scripted checks for wait-check.html: each case (one per hash) replays the
// events a live or reopened chat sends into the real chat webview, then checks
// what the person would see. Results land in window.waitCheck and in the bar.
const { emit } = window.hitchquillPreview;

const CASES = [
	"fold-live",
	"fold-passed",
	"fold-failed",
	"fold-timeout",
	"fold-described",
	"curl-wait",
	"command-wait",
	"file-wait",
	"unknown-process",
	"reopened",
	"reopened-waiting",
	"reopened-waiting-process",
	"retry-after-refusal",
];
const name = location.hash.slice(1) || CASES[0];
addEventListener("hashchange", () => location.reload());

const bar = document.getElementById("scenario-bar");
for (const id of CASES) {
	const link = document.createElement("a");
	link.href = `#${id}`;
	link.textContent = id;
	if (id === name) link.setAttribute("aria-current", "page");
	bar.append(link);
}

emit({ type: "connectionState", state: "connected" });
emit({ type: "composerReady" });
emit({ type: "model", label: "team_claude-opus-5-5" });
emit({ type: "permissionModeChanged", mode: "unrestricted" });
emit({ type: "reset", loading: true });
emit({
	type: "metadata",
	sessionId: "session-preview",
	draftId: "draft-preview",
	bound: true,
	title: "Wait checks",
	model: "team_claude-opus-5-5",
	mode: "Agent",
});

const POLLER =
	"/Users/me/src/beacon-page-context/.hitchquill/poll_deploy.sh 53125701 /tmp/beacon_deploy.log";
const JOB = "projects/acme%2Fbeacon/jobs/53125701";
const runId = "run-check";
const live = (event) => emit({ type: "event", runId, event });
const started = (id) =>
	`Started in the background as process ${id}. Its output streams to the person as it runs. To wait for it, call wait_for with condition "process" and processId "${id}"; it gives up after 30 min.`;

/** The live chat: a background poller, then a wait on it with no
 * description of its own. */
function backgroundThenWait(waitExtra = {}) {
	live({ type: "run_started" });
	live({
		type: "tool_request",
		request: { id: "r1", tool: "readFile", path: "notes.md" },
		reason: "",
	});
	live({ type: "tool_result", requestId: "r1", result: "notes" });
	live({
		type: "tool_request",
		request: {
			id: "bg",
			tool: "run",
			command: "sh",
			args: POLLER.split(" "),
			description: "Waited for Beacon preview deploy",
			runInBackground: true,
		},
		reason: "",
	});
	live({
		type: "tool_process",
		requestId: "bg",
		processId: "proc-1",
		background: true,
	});
	live({
		type: "tool_output",
		requestId: "bg",
		sequence: 0,
		stream: "stdout",
		data: "deploy preview canary: running\n",
	});
	live({ type: "tool_result", requestId: "bg", result: started("proc-1") });
	live({
		type: "tool_request",
		request: {
			id: "w1",
			tool: "waitFor",
			condition: "process",
			processId: "proc-1",
			intervalSeconds: 30,
			timeoutSeconds: 1800,
			args: [],
		},
		reason: "",
	});
}

const finish = (exit, waitResult) => {
	live({
		type: "tool_process_exit",
		requestId: "bg",
		processId: "proc-1",
		...exit,
	});
	live({ type: "tool_result", requestId: "w1", result: waitResult });
};

const step = (requestId) =>
	document.querySelector(`[data-request-id="${requestId}"]`);
const title = (element) =>
	element?.querySelector(":scope > summary .card-title")?.textContent ?? "";
const groupTitle = () =>
	[...document.querySelectorAll(".step-group > summary")].at(-1)?.textContent ??
	"";
const liveLine = () =>
	document.querySelector(".running-indicator-label")?.textContent ?? "";
const spec = (element) =>
	element?.querySelector(".wait-spec")?.textContent ?? "";

const checks = [];
const check = (label, ok, actual) =>
	checks.push({ label, ok: Boolean(ok), actual: String(actual ?? "") });

const cases = {
	async "fold-live"() {
		backgroundThenWait();
		await new Promise((resolve) => setTimeout(resolve, 50));
		const wait = step("w1");
		check("wait has no row of its own", wait?.hidden === true, wait?.hidden);
		check(
			"command row reads as running",
			title(step("bg")) === "Waiting for Beacon preview deploy",
			title(step("bg")),
		);
		check(
			"group leads with the running command, not a wait step",
			/^Waiting for Beacon preview deploy, read a file/.test(groupTitle()) &&
				!/took|other step/.test(groupTitle()),
			groupTitle(),
		);
		check(
			"live line is named after the command",
			liveLine().startsWith("Waiting on Beacon preview deploy"),
			liveLine(),
		);
		check("no 'Waiting on for'", !/on for/.test(document.body.textContent));
		const card = step("bg");
		card.open = false;
		document.querySelector(".running-indicator-label").click();
		check(
			"clicking the live line opens the command's card",
			card.open,
			card.open,
		);
		// Counted outside hidden rows (a folded wait keeps its body, unseen).
		const shown = [
			...document.querySelectorAll("pre, code, .wait-spec-command"),
		]
			.filter((element) => !element.closest("[hidden]"))
			.filter((element) =>
				element.textContent.includes("poll_deploy.sh 53125701"),
			)
			.filter(
				(element, _i, all) =>
					!all.some((other) => other !== element && other.contains(element)),
			);
		check("the command shows once", shown.length === 1, shown.length);
	},
	"fold-passed"() {
		backgroundThenWait();
		finish(
			{ exitCode: 0 },
			"Condition met after 4m waiting on process proc-1 (polls: 9, every 30s).",
		);
		check("wait stays folded", step("w1")?.hidden === true, step("w1")?.hidden);
		check(
			"command row back in the past tense",
			title(step("bg")) === "Waited for Beacon preview deploy",
			title(step("bg")),
		);
		check(
			"command card says Complete",
			step("bg")?.querySelector(".card-meta")?.textContent === "Complete",
			step("bg")?.querySelector(".card-meta")?.textContent,
		);
	},
	"fold-failed"() {
		backgroundThenWait();
		finish(
			{ exitCode: 1 },
			"Stopped: failure detected after 2m waiting on process proc-1 (polls: 5, every 30s).",
		);
		check("wait stays folded", step("w1")?.hidden === true, step("w1")?.hidden);
		check(
			"command card says how it failed",
			step("bg")?.querySelector(".card-meta")?.textContent ===
				"Failed (exit 1)",
			step("bg")?.querySelector(".card-meta")?.textContent,
		);
		check(
			"command step is marked failed",
			step("bg")?.dataset.state === "failed",
			step("bg")?.dataset.state,
		);
	},
	"fold-timeout"() {
		backgroundThenWait();
		live({
			type: "tool_result",
			requestId: "w1",
			result:
				"Timed out before the condition was met after 30m waiting on process proc-1 (polls: 60, every 30s).",
		});
		check(
			"a wait that gave up shows after all",
			step("w1")?.hidden === false,
			step("w1")?.hidden,
		);
		check(
			"the command is still running",
			step("bg")?.dataset.state === "background",
			step("bg")?.dataset.state,
		);
	},
	"fold-described"() {
		// The pre-push gate: the wait carries a description of its own.
		backgroundThenWait({ description: "Pre-push gate" });
		const wait = step("w1");
		check("wait still folds", wait?.hidden === true, wait?.hidden);
		check(
			"command row reads as running",
			/^Waiting/.test(title(step("bg"))),
			title(step("bg")),
		);
		check(
			"live line says what it waits on",
			/^Waiting on (Beacon preview deploy|Pre-push gate)/.test(liveLine()),
			liveLine(),
		);
		finish(
			{ exitCode: 0 },
			"Condition met after 4m waiting on process proc-1 (polls: 9, every 30s).",
		);
		check(
			"and reads as done when it ends",
			step("bg")?.querySelector(".card-meta")?.textContent === "Complete",
			step("bg")?.querySelector(".card-meta")?.textContent,
		);
	},
	"curl-wait"() {
		live({ type: "run_started" });
		live({
			type: "tool_request",
			request: {
				id: "w6",
				tool: "waitFor",
				condition: "command",
				description: "Preview health check",
				command: "curl",
				args: [
					"-s",
					"-o",
					"/dev/null",
					"-w",
					"%{http_code}",
					"https://preview.example.com/health",
				],
				successPattern: "^200$",
				intervalSeconds: 10,
				timeoutSeconds: 600,
			},
			reason: "",
		});
		check(
			"named by the agent",
			title(step("w6")) === "Waiting on Preview health check",
			title(step("w6")),
		);
		check(
			"shows the curl it polls",
			spec(step("w6")).includes(
				"$ curl -s -o /dev/null -w %{http_code} https://preview.example.com/health",
			),
			spec(step("w6")),
		);
		live({
			type: "tool_output",
			requestId: "w6",
			sequence: 0,
			stream: "stdout",
			data: "503\n",
		});
		check(
			"latest status on the live line",
			liveLine().includes("503"),
			liveLine(),
		);
		live({
			type: "tool_result",
			requestId: "w6",
			result:
				"Condition met after 1m waiting on curl (polls: 6, every 10s).\n200",
		});
		check(
			"past tense when done",
			/^Waited/.test(title(step("w6"))),
			title(step("w6")),
		);
	},
	"command-wait"() {
		live({ type: "run_started" });
		live({
			type: "tool_request",
			request: {
				id: "w2",
				tool: "waitFor",
				condition: "command",
				description: "Beacon preview canary deploy",
				command: "glab",
				args: ["api", JOB],
				successPattern: '"status":"success"',
				failurePattern: '"status":"(failed|canceled)"',
				intervalSeconds: 30,
				timeoutSeconds: 1500,
			},
			reason: "",
		});
		const wait = step("w2");
		check("a command wait has its row", wait && !wait.hidden, wait?.hidden);
		check(
			"row named by the agent",
			title(wait) === "Waiting on Beacon preview canary deploy",
			title(wait),
		);
		check(
			"opening it shows the exact command",
			spec(wait).includes(`$ glab api ${JOB}`),
			spec(wait),
		);
		check(
			"and what ends it",
			spec(wait).includes(
				'Done when its output matches /"status":"success"/',
			) &&
				spec(wait).includes("fails early on") &&
				spec(wait).includes("checks every 30s") &&
				spec(wait).includes("gives up after 25 min"),
			spec(wait),
		);
		live({
			type: "tool_output",
			requestId: "w2",
			sequence: 0,
			stream: "stdout",
			data: '{"status":"running"}\n',
		});
		check(
			"the latest status is on the live line",
			liveLine().includes('{"status":"running"}'),
			liveLine(),
		);
	},
	"file-wait"() {
		live({ type: "run_started" });
		live({
			type: "tool_request",
			request: {
				id: "w3",
				tool: "waitFor",
				condition: "file",
				path: "/tmp/beacon_deploy.log",
				successPattern: "DONE=",
				intervalSeconds: 20,
				timeoutSeconds: 900,
			},
			reason: "",
		});
		check(
			"named after the file",
			title(step("w3")) === "Waiting on beacon_deploy.log",
			title(step("w3")),
		);
		check(
			"says it waits for the content",
			spec(step("w3")).includes("Done when it contains /DONE=/"),
			spec(step("w3")),
		);
	},
	"unknown-process"() {
		live({ type: "run_started" });
		live({
			type: "tool_request",
			request: {
				id: "w4",
				tool: "waitFor",
				condition: "process",
				processId: "elsewhere",
				intervalSeconds: 30,
				timeoutSeconds: 600,
			},
			reason: "",
		});
		check(
			"a process not in this chat keeps its row",
			step("w4") && !step("w4").hidden,
			step("w4")?.hidden,
		);
		check(
			"named generically",
			title(step("w4")) === "Waiting on a background process",
			title(step("w4")),
		);
	},
	reopened() {
		const at = new Date(Date.now() - 10 * 60_000).toISOString();
		const history = (message) =>
			emit({ type: "history", createdAt: at, ...message });
		history({ role: "user", id: "u", text: "Redeploy the preview" });
		history({
			role: "assistant",
			id: "a1",
			text: "",
			toolRequest: {
				id: "bg",
				tool: "run",
				arguments: {
					command: "sh",
					args: POLLER.split(" "),
					description: "Waited for Beacon preview deploy",
					runInBackground: true,
				},
			},
		});
		history({
			role: "tool",
			id: "t1",
			toolCallId: "bg",
			text: started("proc-9"),
		});
		history({
			role: "assistant",
			id: "a2",
			text: "",
			toolRequest: {
				id: "w5",
				tool: "waitFor",
				arguments: { condition: "process", processId: "proc-9", args: [] },
			},
		});
		history({
			role: "tool",
			id: "t2",
			toolCallId: "w5",
			text: "Condition met after 4m waiting on process proc-9 (polls: 9, every 30s).",
		});
		emit({
			type: "historyComplete",
			plans: {},
			checkpoints: {},
			activeRunIds: [],
		});
		check(
			"reopened: the wait folds into its command",
			step("w5")?.hidden === true,
			step("w5")?.hidden,
		);
		check(
			"reopened: the command row is there",
			step("bg") && !step("bg").hidden,
			step("bg")?.hidden,
		);
		check("no 'Waiting on for'", !/on for/.test(document.body.textContent));
	},
};

/** A chat closed and reopened while its run sits in a wait: the history has
 * the wait's call but no result, and the run is still active. */
function reopenWhileWaiting(steps) {
	const at = new Date(Date.now() - 7 * 60_000).toISOString();
	const history = (message) =>
		emit({ type: "history", createdAt: at, runId: "run-live", ...message });
	history({ role: "user", id: "u", text: "Deploy the preview and wait" });
	steps(history);
	emit({
		type: "historyComplete",
		plans: {},
		checkpoints: {},
		activeRunIds: ["run-live"],
	});
	emit({ type: "resumeRunning", runId: "run-live", startedAt: at });
}

const stopWaitButton = () =>
	document.querySelector(".running-indicator-stop-wait");

Object.assign(cases, {
	"reopened-waiting"() {
		reopenWhileWaiting((history) =>
			history({
				role: "assistant",
				id: "a1",
				text: "",
				toolRequest: {
					id: "w7",
					tool: "waitFor",
					arguments: {
						condition: "command",
						description: "Beacon deploy preview test for e593b301",
						command: "glab",
						args: ["api", JOB],
						successPattern: '"status":"success"',
						intervalSeconds: 30,
						timeoutSeconds: 3000,
					},
				},
			}),
		);
		check(
			"the wait row is there and running",
			step("w7") &&
				!step("w7").hidden &&
				step("w7").dataset.state === "running",
			`${step("w7")?.hidden} ${step("w7")?.dataset.state}`,
		);
		check(
			"live line says what it waits on, not Thinking",
			liveLine().startsWith("Waiting on Beacon deploy preview test"),
			liveLine(),
		);
		check(
			"Stop waiting is offered",
			stopWaitButton() && !stopWaitButton().hidden,
			stopWaitButton()?.hidden,
		);
		check(
			"the clock counts from when the wait began",
			/7 of 50 min/.test(liveLine()),
			liveLine(),
		);
		liveIn("run-live", {
			type: "tool_output",
			requestId: "w7",
			sequence: 0,
			stream: "stdout",
			data: '{"status":"running"}\n',
		});
		check(
			"live status updates still land",
			liveLine().includes('{"status":"running"}'),
			liveLine(),
		);
		liveIn("run-live", {
			type: "tool_result",
			requestId: "w7",
			result:
				'Condition met after 9m waiting on glab api (polls: 18, every 30s).\n{"status":"success"}',
		});
		check(
			"and the result finishes it",
			/^Waited for/.test(title(step("w7"))) &&
				step("w7").dataset.state === "done",
			`${title(step("w7"))} ${step("w7")?.dataset.state}`,
		);
		check(
			"Stop waiting goes away",
			!stopWaitButton() || stopWaitButton().hidden,
			stopWaitButton()?.hidden,
		);
	},
	"reopened-waiting-process"() {
		reopenWhileWaiting((history) => {
			history({
				role: "assistant",
				id: "a1",
				text: "",
				toolRequest: {
					id: "bg",
					tool: "run",
					arguments: {
						command: "sh",
						args: POLLER.split(" "),
						description: "Waited for Beacon preview deploy",
						runInBackground: true,
					},
				},
			});
			history({
				role: "tool",
				id: "t1",
				toolCallId: "bg",
				text: started("proc-3"),
			});
			history({
				role: "assistant",
				id: "a2",
				text: "",
				toolRequest: {
					id: "w8",
					tool: "waitFor",
					arguments: {
						condition: "process",
						processId: "proc-3",
						intervalSeconds: 30,
						timeoutSeconds: 1800,
						args: [],
					},
				},
			});
		});
		check(
			"the wait still folds",
			step("w8")?.hidden === true,
			step("w8")?.hidden,
		);
		check(
			"live line is named after the command",
			liveLine().startsWith("Waiting on Beacon preview deploy"),
			liveLine(),
		);
		check(
			"Stop waiting is offered",
			stopWaitButton() && !stopWaitButton().hidden,
			stopWaitButton()?.hidden,
		);
	},
});

const liveIn = (run, event) => emit({ type: "event", runId: run, event });
Object.assign(cases, {
	async "retry-after-refusal"() {
		const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
		// The comparison chat: a foreground run with `&` refused, then the
		// same step re-run in the background and waited on.
		const COMPARE =
			"mkdir -p /tmp/ariacmp; cd ~/src/beacon-page-context/.hitchquill; sh compare.sh 1351361112 before 2 | tee /tmp/ariacmp/before.jsonl & sh compare.sh 1351361116 after 2 | tee /tmp/ariacmp/after.jsonl; wait";
		live({ type: "run_started" });
		live({
			type: "tool_request",
			request: {
				id: "c1",
				tool: "run",
				command: "sh",
				args: ["-c", COMPARE],
				description: "Timed questions on int-sb and preview",
			},
			reason: "",
		});
		live({
			type: "tool_result",
			requestId: "c1",
			result:
				"Tool failed: This command starts a process it does not wait for. Use run_in_background.",
		});
		live({
			type: "tool_request",
			request: {
				id: "c2",
				tool: "run",
				command: "sh",
				args: ["-c", COMPARE],
				description: "Timed questions on int-sb and preview",
				runInBackground: true,
			},
			reason: "",
		});
		live({
			type: "tool_process",
			requestId: "c2",
			processId: "p-cmp",
			background: true,
		});
		live({ type: "tool_result", requestId: "c2", result: started("p-cmp") });
		live({
			type: "tool_request",
			request: {
				id: "c3",
				tool: "waitFor",
				condition: "process",
				processId: "p-cmp",
				description: "comparison runs",
				intervalSeconds: 30,
				timeoutSeconds: 1800,
				args: [],
			},
			reason: "",
		});
		await settle();
		check(
			"the step is named once, with the refused try as 1 failed",
			groupTitle() === "Timing questions on int-sb and preview, 1 failed",
			groupTitle(),
		);
		check("the wait folds into the command", step("c3")?.hidden === true);
		check(
			"Stop waiting is offered",
			stopWaitButton() && !stopWaitButton().hidden,
		);
		live({
			type: "tool_process_exit",
			requestId: "c2",
			processId: "p-cmp",
			exitCode: 0,
		});
		live({
			type: "tool_result",
			requestId: "c3",
			result: "Condition met after 6m waiting on process p-cmp.",
		});
		await settle();
		check(
			"once it ends, both tries are counted",
			groupTitle() === "Ran 2 commands, 1 failed",
			groupTitle(),
		);
	},
});

if (!name.startsWith("reopened"))
	emit({
		type: "historyComplete",
		plans: {},
		checkpoints: {},
		activeRunIds: [],
	});
setTimeout(async () => {
	try {
		await cases[name]();
	} catch (error) {
		check("case ran", false, error?.stack || error);
	}
	const passed = checks.every((item) => item.ok);
	window.waitCheck = { name, passed, checks };
	const note = document.createElement("span");
	note.className = "scenario-note";
	note.textContent = `${passed ? "PASS" : "FAIL"}: ${checks.filter((item) => item.ok).length}/${checks.length}`;
	bar.append(note);
}, 300);
