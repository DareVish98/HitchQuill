// Preview fixture for wait.html: a run sitting in a wait_for, in the real
// chat webview. One scenario per hash; the bar at the top switches between
// them (each reloads the page so the chat starts clean).
const { emit } = window.hitchquillPreview;

const SCENARIOS = [
	[
		"pipeline",
		"Agent named it",
		"wait_for with a description: the row uses the agent's own words.",
	],
	[
		"inferred",
		"Pipeline (inferred)",
		"No description; a glab ci status poll reads as the pipeline.",
	],
	["job", "One job", "Following one job's log: named after the job."],
	[
		"status-check",
		"Status check",
		"Your screenshot's case: a grep for DONE= with no description. No command on the row.",
	],
	[
		"just-started",
		"Just started",
		"Nothing checked yet: only how it checks and when it stops.",
	],
	[
		"broken",
		"Broken check",
		"The polled command prints usage: the wait fails at once and the agent fixes it.",
	],
	[
		"stop",
		"Stop waiting",
		"Clicks Stop waiting: only the wait ends, the run carries on.",
	],
	[
		"ping",
		'"You there?"',
		"A ping during the wait steers the run: the wait ends and the agent answers.",
	],
	[
		"side-task",
		"Side task",
		'"Also bump the chart" goes to a sub-agent; the wait keeps going.',
	],
	["subagent", "Sub-agent", "Waiting on a sub-agent the run started."],
	[
		"background",
		"Background: running",
		"run_in_background: its output streams into its card while the run waits on it.",
	],
	[
		"bg-unnamed",
		"Background: no wait label",
		'Your screenshot: "Ran the V3 test suite" runs in the background, then a read and an edit, then a wait with no description of its own.',
	],
	[
		"bg-done",
		"Background: passed",
		"The command exits 0: the card settles on Complete, the wait ends and the agent carries on.",
	],
	[
		"bg-failed",
		"Background: failed",
		"Jest fails: the card shows Failed (exit 1) with the output, and the agent reads why.",
	],
	[
		"bg-stopped",
		"Background: stopped",
		"Stop on the card ends only that command; the agent is told and carries on.",
	],
];
const variant = location.hash.slice(1) || "pipeline";
addEventListener("hashchange", () => location.reload());

const bar = document.getElementById("scenario-bar");
for (const [id, label] of SCENARIOS) {
	const link = document.createElement("a");
	link.href = `#${id}`;
	link.textContent = label;
	if (id === variant) link.setAttribute("aria-current", "page");
	bar.append(link);
}
const note = document.createElement("span");
note.className = "scenario-note";
note.textContent = SCENARIOS.find(([id]) => id === variant)?.[2] ?? "";
bar.append(note);

// Host messages ChatView posts on open.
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
emit({ type: "permissionModeChanged", mode: "unrestricted" });
emit({
	type: "chatCapabilities",
	capabilities: {
		checkpointPaths: true,
		midTurnSteering: true,
		followUpRouting: true,
		interruptSteering: true,
	},
});
emit({
	type: "workspaceInfo",
	branch: "jdoe-PROJ-1968-page-context",
	folder: "frontends-page-context",
});
emit({ type: "reset", loading: true });
emit({
	type: "metadata",
	sessionId: "session-preview",
	draftId: "draft-preview",
	bound: true,
	title: "Eval Harness 2.0",
	model: "team_claude-opus-5-5",
	mode: "Agent",
});
emit({ type: "historyComplete", plans: {}, checkpoints: {}, activeRunIds: [] });
emit({
	type: "user",
	id: "m-user",
	text: "Monitor the deploy and spin up Nova if you haven't already",
});

// The run started 14 minutes ago; each step lands at its own time.
const realNow = Date.now.bind(Date);
let clock = realNow() - 14 * 60_000;
const at = (seconds) => {
	clock += seconds * 1000;
	const now = clock;
	Date.now = () => now;
};
const runId = "run-wait";
const live = (event) => emit({ type: "event", runId, event });
let ids = 0;
const step = (request, result, seconds = 2) => {
	const id = `s-${++ids}`;
	at(1);
	live({ type: "tool_request", request: { id, ...request }, reason: "" });
	if (result === undefined) return id;
	at(seconds);
	live({ type: "tool_result", requestId: id, result });
	return id;
};
const run = (command, args, result, description) =>
	step({ tool: "run", command, args, description }, result);
/** Delayed steps happen now, not on the replay clock. */
const later = (ms, fn) =>
	setTimeout(() => {
		clock = realNow() - 1000;
		fn();
		Date.now = realNow;
	}, ms);
const say = (text) => {
	at(1);
	live({ type: "text", text });
};
/** Starts a wait and replays the status lines it reported. */
const wait = (request, outputs = []) => {
	const id = `w-${++ids}`;
	at(1);
	live({
		type: "tool_request",
		request: {
			id,
			tool: "waitFor",
			intervalSeconds: 30,
			timeoutSeconds: 1800,
			args: [],
			...request,
		},
		reason: "",
	});
	for (const [sequence, data] of outputs.entries()) {
		at(30);
		live({
			type: "tool_output",
			requestId: id,
			sequence,
			stream: "stdout",
			data: `${data}\n`,
		});
	}
	return id;
};
/** A message sent while the run works, as the router delivered it. */
const routed = (messageId, text, route, extra = {}) => {
	emit({ type: "pendingUser", id: messageId, text, showInTranscript: false });
	live({
		type: "followup_routed",
		sessionId: "session-preview",
		runId,
		messageId,
		route,
		reason: "",
		...extra,
	});
};

at(0);
live({ type: "run_started" });
emit({ type: "status", text: "Working…", state: "working" });
run(
	"sh",
	["-c", "pgrep -fl 'Acme.Api.Host|make run-nova' | cut -c1-120"],
	"48213 Acme.Api.Host --urls http://localhost:5080",
	"Checked whether NOVA is running",
);
say("NOVA is up. Checking the deploy job in the new pipeline.");
run(
	"glab",
	["ci", "get", "--branch", "jdoe-PROJ-1968-page-context"],
	"Pipeline #6131180 · build: running · deploy: manual",
	"Read the pipeline",
);
say("The deploy job is manual; starting it, then waiting for it.");
run(
	"glab",
	["ci", "run-trig", "deploy"],
	"Started job deploy (#88412337)",
	"Started the deploy job",
);
at(4 * 60);

const ANCHOR = {
	condition: "command",
	command: "glab",
	args: ["ci", "status", "--branch", "jdoe-PROJ-1968-page-context"],
};
const DONE_GREP = {
	condition: "command",
	command: "grep",
	args: ["-E", "DONE=|FAILED=", ".hitchquill/deploy-watch.log"],
	successPattern: "DONE=",
	failurePattern: "FAILED=",
};

if (variant === "pipeline")
	wait({ ...ANCHOR, description: "the Anchor build pipeline" }, [
		"build: running · test: pending · deploy: created",
		"build: passed · test: running · deploy: created",
	]);
else if (variant === "inferred")
	wait(ANCHOR, [
		"build: running · test: pending",
		"build: passed · test: running",
	]);
else if (variant === "job")
	wait(
		{
			condition: "command",
			command: "glab",
			args: ["ci", "trace", "deploy"],
			successPattern: "Job succeeded",
		},
		[
			"Pulling image acme/anchor:6131180",
			"Rolling out anchor-preview (2/3 ready)",
		],
	);
else if (variant === "status-check")
	wait(DONE_GREP, ["waiting for rollout… (2 of 3 pods ready)"]);
else if (variant === "just-started")
	wait({ ...ANCHOR, description: "the deploy job", timeoutSeconds: 1200 });
else if (variant === "broken") {
	const id = wait({ ...DONE_GREP, args: ["-E"] });
	at(1);
	live({
		type: "tool_result",
		requestId: id,
		result:
			"wait_for: failed after 1 poll (0s)\nThe status command itself failed, so waiting cannot succeed. Check its arguments.\nusage: grep [-abcdDEFGHhIiJLlMmnOopqRSsUVvwXxZz] [-A num] [-B num] [-C[num]] [-e pattern] [-f file] [--binary-files=value] [--color=when] [--context[=num]] [--directories=action] [--label] [--line-buffered] [--null] [pattern] [file ...]",
	});
	say("The grep was missing its file. Fixed it and waiting again.");
	wait({ ...DONE_GREP, description: "the deploy to finish" }, [
		"waiting for rollout… (1 of 3 pods ready)",
	]);
} else if (variant === "stop") {
	const id = wait({ ...ANCHOR, description: "the Anchor build pipeline" }, [
		"build: running · test: pending",
	]);
	Date.now = realNow;
	// Press the button, as you would; the host answers by ending the wait.
	addEventListener("hitchquill-preview-post", (event) => {
		if (event.detail?.type !== "endWait") return;
		later(1200, () => {
			live({
				type: "tool_result",
				requestId: id,
				result:
					"Stopped waiting: the person pressed Stop waiting. What you were waiting on (the Anchor build pipeline) may still be going, but do not wait on it again unless they ask.",
			});
			live({
				type: "text",
				text: "Stopped waiting on the Anchor build. It's still running in GitLab; I haven't checked the deploy. Carrying on with the Nova setup.",
			});
			step(
				{
					tool: "run",
					command: "make",
					args: ["nova-status"],
					description: "Checking Nova's health endpoint",
				},
				undefined,
			);
		});
	});
	setTimeout(
		() => document.querySelector(".running-indicator-stop-wait")?.click(),
		1500,
	);
} else if (variant === "ping") {
	const id = wait({ ...ANCHOR, description: "the Anchor build pipeline" }, [
		"build: running · test: pending",
	]);
	Date.now = realNow;
	later(1200, () => {
		routed("f-ping", "you there?", "steer", {
			reason: "It was waiting, so it stops to answer you",
			wokeWait: true,
		});
		later(900, () => {
			live({
				type: "tool_result",
				requestId: id,
				result:
					"Stopped waiting early: the person sent a new message, which comes next.",
			});
			live({
				type: "steering_delivered",
				sessionId: "session-preview",
				runId,
				steeringId: "f-ping",
			});
			live({
				type: "text",
				text: "Yes, still here. I'm waiting on the Anchor build: build is running, test hasn't started. Going back to waiting.",
			});
			wait({ ...ANCHOR, description: "the Anchor build pipeline" });
		});
	});
} else if (variant === "side-task") {
	wait({ ...ANCHOR, description: "the Anchor build pipeline" }, [
		"build: passed · test: running",
	]);
	Date.now = realNow;
	later(1200, () => {
		live({
			type: "task",
			event: {
				type: "started",
				taskId: "task-chart",
				title: "Bump the chart version",
				model: "team_claude-sonnet-5-5",
			},
		});
		routed(
			"f-side",
			"While that runs, can you also bump the chart version in deploy/Chart.yaml?",
			"subagent",
			{
				subagentId: "task-chart",
				taskTitle: "Bump the chart version",
				reason: "A separate file, so a sub-agent does it beside the wait",
			},
		);
	});
} else if (variant === "background" || variant.startsWith("bg-")) {
	const unnamed = variant === "bg-unnamed";
	const runStep = `s-${++ids}`;
	at(1);
	live({
		type: "tool_request",
		request: {
			id: runStep,
			tool: "run",
			command: "sh",
			args: [".hitchquill/fe_checks.sh"],
			description: unnamed
				? "Ran the Search API v3 test suite"
				: "Started frontend checks in background",
			runInBackground: true,
		},
		reason: "",
	});
	live({
		type: "tool_process",
		requestId: runStep,
		processId: "proc-7",
		background: true,
	});
	let sequence = 0;
	const print = (data) =>
		live({
			type: "tool_output",
			requestId: runStep,
			sequence: sequence++,
			stream: "stdout",
			data,
		});
	print(
		"$ npx biome check --write …/reports/export\nChecked 14 files in 212ms. No fixes applied.\n",
	);
	at(1);
	live({
		type: "tool_result",
		requestId: runStep,
		result:
			'Started in the background as process proc-7. Its output streams to the person as it runs. To wait for it, call wait_for with condition "process" and processId "proc-7"; it gives up after 60 min.',
	});
	if (unnamed) {
		step(
			{ tool: "readFile", path: "docs/design/page-context/page-context.md" },
			"25 lines",
		);
		step(
			{
				tool: "searchReplace",
				path: "docs/design/page-context/page-context.md",
				search: "a",
				replace: "b",
			},
			"Edited",
		);
	}
	const id = wait({
		condition: "process",
		processId: "proc-7",
		...(unnamed ? {} : { description: "frontend checks" }),
		intervalSeconds: 10,
		timeoutSeconds: 1200,
	});
	Date.now = realNow;
	const failing = variant === "bg-failed";
	const lines = [
		"$ npx eslint src/components/reports/export\n✔ No problems found\n",
		"$ npx tsc --noEmit -p tsconfig.json\nFound 0 errors.\n",
		"$ yarn test --testPathPattern 'reports/(export/|ReportTable)'\n PASS  export/csv.spec.ts\n",
		failing
			? " FAIL  ReportTable.spec.tsx\n  ● ReportTable › exports the filtered rows\n    expect(received).toHaveLength(expected)\n    Expected length: 2\n    Received length: 0\nTests:       1 failed, 161 passed, 162 total\n"
			: " PASS  ReportTable.spec.tsx\nTests:       162 passed, 162 total\n",
	];
	const shown = variant === "bg-stopped" ? lines.slice(0, 2) : lines;
	for (const [index, line] of shown.entries())
		later(500 * (index + 1), () => {
			print(line);
			live({
				type: "tool_output",
				requestId: id,
				sequence: index,
				stream: "stdout",
				data: `${line.trim().split("\n").at(-1)}\n`,
			});
		});
	const finish = (exit, waitResult, text) => {
		live({
			type: "tool_process_exit",
			requestId: runStep,
			processId: "proc-7",
			...exit,
		});
		live({ type: "tool_result", requestId: id, result: waitResult });
		live({ type: "text", text });
	};
	if (variant === "bg-done")
		later(500 * shown.length + 700, () =>
			finish(
				{ exitCode: 0 },
				"Condition met after 4m waiting on process proc-7 (polls: 25, every 10s).\n\nLast output:\nexited (exit 0)\nTests:       162 passed, 162 total",
				"All checks pass: biome, eslint, tsc and 162 tests. Committing and pushing.",
			),
		);
	else if (failing)
		later(500 * shown.length + 700, () =>
			finish(
				{ exitCode: 1 },
				"Stopped: failure detected after 4m waiting on process proc-7 (polls: 25, every 10s).\n\nLast output:\nexited (exit 1)\nTests:       1 failed, 161 passed, 162 total",
				"One test failed: ReportTable expects two exported rows and got none. The table test renders before the filter applies; fixing the test setup.",
			),
		);
	else if (variant === "bg-stopped") {
		addEventListener("hitchquill-preview-post", (event) => {
			if (event.detail?.type !== "chatProcessStop") return;
			later(600, () =>
				finish(
					{ exitCode: null, cancelled: true },
					"Stopped: failure detected after 2m waiting on process proc-7 (polls: 12, every 10s).\n\nLast output:\ncancelled\nFound 0 errors.",
					"You stopped the frontend checks after tsc (0 errors); jest didn't run. Committing what's checked, and I'll leave the tests for you to run.",
				),
			);
		});
		setTimeout(
			() => document.querySelector(".chat-process-stop")?.click(),
			500 * shown.length + 900,
		);
	}
} else if (variant === "subagent") {
	live({
		type: "task",
		event: {
			type: "started",
			taskId: "task-review",
			title: "Review the page-context diff",
			model: "team_claude-sonnet-5-5",
		},
	});
	wait({ condition: "task", taskId: "task-review", intervalSeconds: 10 }, [
		"running: read 6 files",
	]);
}
Date.now = realNow;
