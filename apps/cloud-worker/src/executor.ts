import { createHash } from "node:crypto";
import { type AgentEvent, ReasoningEffort } from "@hitchquill/protocol";
import { summarizeApproval } from "./approval.js";
import type { BundleWorkspace, RepositoryOutputs } from "./bundle-workspace.js";
import { checkCommandList, commandLineOf } from "./command-list.js";
import {
	type ControlPlane,
	ControlPlaneError,
	type RunRecord,
} from "./control-plane.js";
import type { Workspace, WorkspaceProvider } from "./git.js";
import { LogWriter } from "./log-writer.js";
import { ProgressTracker } from "./progress.js";

export const DECLINED_DENIAL =
	"The person declined this action. Do not retry it; carry on without it, or say you could not do it.";
export const UNANSWERED_DENIAL =
	"Nobody answered this request in time. Do not retry it; carry on without it, or say you could not do it.";

export const ADMIN_DENIED =
	"Your administrator has switched off running commands in cloud tasks. Do not retry it; carry on without it, or say you could not do it.";

/** Why a program is refused when the administrator listed what is available. */
export function notAvailable(program: string, list: readonly string[]): string {
	const shown = list.slice(0, 20).join(", ");
	const more = list.length > 20 ? ` and ${list.length - 20} more` : "";
	return `${program === "?" ? "That command" : `"${program}"`} is not one of the commands your administrator has made available in cloud tasks (${shown}${more}). Do not retry it; use one of those, or say you could not do it.`;
}

export const NON_INTERACTIVE_DENIAL =
	"This run is non-interactive and its contract does not allow this action; do not retry it. Report that it needs approval.";

/** Something the agent, or one of its sub-agents, is waiting to be allowed. */
export type ApprovalInfo = {
	sessionId: string;
	runId: string;
	requestId: string;
	effect: string;
	reason?: string;
	command?: string;
	args?: string[];
	grantOptions?: Array<{ label: string; commandPattern: string }>;
};

export interface AgentRunHandle {
	sessionId: string;
	runId: string;
	events: AsyncIterable<AgentEvent>;
	cancel(): Promise<void>;
}

/** The slice of the daemon the executor drives. */
export interface AgentDriver {
	start(params: {
		sessionId: string;
		prompt: string;
		mode: "agent" | "ask";
		permissionMode: "acceptEdits" | "bypass" | "review";
		/** A specific model, when the run asks for one; otherwise the daemon chooses. */
		model?: string;
		/** How hard the model thinks on each turn, when the run asks. */
		reasoningEffort?: ReasoningEffort;
	}): Promise<AgentRunHandle>;
	deny(
		sessionId: string,
		runId: string,
		requestId: string,
		reason: string,
	): Promise<void>;
	/** Let the action go ahead. `grant` makes it "always for this task". */
	approve?(
		sessionId: string,
		runId: string,
		requestId: string,
		grant?: { commandPattern: string },
	): Promise<void>;
	/** Everything the daemon is waiting on, sub-agents' requests included. */
	pendingApprovals?(): Promise<ApprovalInfo[]>;
	/** Approves a plan the agent proposed. */
	approvePlan?(sessionId: string, requestId: string): Promise<void>;
	/** Answers a question the agent asked the person. */
	answerClarification?(
		sessionId: string,
		runId: string,
		requestId: string,
		answer: { answer?: string; answers?: Record<string, string> },
	): Promise<void>;
	close(): Promise<void>;
}

/** How long a request waits for the person before it is refused. */
const DEFAULT_APPROVAL_WAIT_SECONDS = 900;

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/** No event for this long while the agent waits for the model is a stall. */
const DEFAULT_IDLE_SECONDS = 600;

function describeIdle(seconds: number): string {
	return seconds >= 60
		? `${Math.round(seconds / 60)} minutes`
		: `${seconds} seconds`;
}

export type ExecutorOptions = {
	control: ControlPlane;
	workspaces: WorkspaceProvider;
	/** For a run with no repository: unpacks the files it brings. */
	bundles?: {
		/** `empty`: no files at all, just an empty folder. */
		prepare(input: {
			runId: string;
			empty?: boolean;
		}): Promise<BundleWorkspace>;
		/** Files brought along with a repository, unpacked outside what git tracks. */
		attach?(input: {
			runId: string;
			repositoryPath: string;
		}): Promise<{ files: number; note: string }>;
		/** A repository task's folder for what is not a change to the
		 * repository, saved as the run's results. */
		outputsFor?(input: {
			runId: string;
			repositoryPath: string;
		}): Promise<RepositoryOutputs>;
	};
	/** Whether the agent can publish artifacts from this pod (the daemon has
	 * an artifact server to publish to). Only changes what it is told. */
	canPublish?: boolean;
	createDriver: (workspacePath: string, run: RunRecord) => AgentDriver;
	workerId: string;
	runId: string;
	/** The task text. The control plane holds only its hash. */
	objective: string;
	leaseSeconds?: number;
	heartbeatMs?: number;
	cancelPollMs?: number;
	/** Seconds a request for approval waits for the person (0: refuse at once). */
	approvalWaitSeconds?: number;
	/** The commands the administrator made available. With a list, only these
	 * programs run and any other is refused, not put to the person. */
	commandList?: readonly string[];
	/** The administrator switched commands off: every one is refused. */
	commandsDenied?: boolean;
	approvalPollMs?: number;
	/** How often the daemon is asked what sub-agents are waiting for (2 seconds). */
	childApprovalMs?: number;
	pushMs?: number;
	progressMs?: number;
	/** The task's own time limit. The pod outlives it (so work that could not
	 * be pushed can be collected), so the worker stops the agent itself. */
	maxRunSeconds?: number;
	/** The longest the agent may go without a single event while it waits for
	 * the model (default 10 minutes; 0 turns the check off). A model request
	 * that is accepted and never answered otherwise holds the task until its
	 * time limit while the worker keeps sending heartbeats. A step that is
	 * running gets four times as long. */
	idleSeconds?: number;
	/** How often that is checked; mostly for tests. */
	idleCheckMs?: number;
	/** How often what the pod printed is sent to be kept (default 5 seconds). */
	logMs?: number;
	/** Values to hide wherever they appear in that text: the pod's own tokens. */
	secretValues?: readonly string[];
	/** What the worker process writes to its output (what `kubectl logs`
	 * shows), copied as it is written; kept as the task's pod log. */
	podOutput?: { attach(sink: (text: string) => void): void };
	/** Consecutive failed heartbeats before the worker gives up the lease. */
	maxHeartbeatFailures?: number;
	/** Whether the agent may run commands. A workspace-write task is always
	 * allowed to edit files; running anything also needs this, because "accept
	 * edits" still asks about every command and nobody is there to answer. */
	allowCommands?: boolean;
	/** Text added to the agent's prompt after the objective (what it has access
	 * to), never part of the objective whose hash is checked. */
	promptSuffix?: string;
	/** Opens a merge request for the finished task's branch, to the branch the
	 * person's chat was on. Best effort: it never changes the outcome. */
	openMergeRequest?: (input: {
		repository: string;
		sourceBranch: string;
		targetBranch: string;
		objective: string;
		model?: string;
		startBranch?: string;
		/** The agent's closing message, and the files it changed, to write the
		 * merge request from. */
		closingText?: string;
		files?: string[];
	}) => Promise<{ url?: string; error?: string }>;
	/** Asks the agent what to call the branch, before the work starts. Best
	 * effort: nothing it returns can stop the task. */
	nameBranch?: (driver: AgentDriver) => Promise<string | undefined>;
	/** Aborted when the pod is told to stop (eviction, node drain). The worker
	 * saves its work and reports the run as interrupted so it can be resumed. */
	signal?: AbortSignal;
	now?: () => number;
	log?: (message: string) => void;
};

export type Outcome =
	| { status: "completed"; commit: string; branch: string }
	| {
			status: "failed";
			error: string;
			/** The work could not be pushed: it exists only in this pod. */
			unsaved?: true;
	  }
	| { status: "cancelled" }
	| { status: "interrupted"; commit: string }
	| { status: "lease-lost" };

export function objectiveHash(objective: string): string {
	return createHash("sha256").update(objective).digest("hex");
}

export function branchForRun(runId: string): string {
	return `hitchquill/${runId}`;
}

/** An artifact link the run may keep: what the control plane accepts. */
const ARTIFACT_URL = /^https:\/\/[^\s]{1,500}$/;
export const MAX_ARTIFACT_URLS = 20;

/**
 * What the agent is told, before its instructions, about how its work comes
 * back. The agent decides: a task that only reports needs no branch, and one
 * that changes code needs no report file. A task with no repository is told
 * about `outputs/` with its files (`BUNDLE_OUTPUT_NOTE`), so this adds only
 * what that note does not say.
 */
export function deliveryNote(input: {
	repository: boolean;
	/** The branch changes go to (repository tasks). */
	branch?: string;
	/** The folder for files that are not changes to the repository. */
	outputsPath?: string;
	/** The agent can publish an artifact from here. */
	canPublish: boolean;
}): string {
	const parts: string[] = [];
	if (input.repository) {
		parts.push(
			"You decide how your work comes back to the person.",
			`Changes you leave in the repository are pushed to the branch ${input.branch || "of this task"} and offered to the person as a merge request, so only leave changes that are meant to be reviewed and merged, and undo any scratch edits before you finish.`,
		);
		if (input.outputsPath)
			parts.push(
				`Put reports, notes, data and other files that are not changes to the repository in ${input.outputsPath}: they are saved on the HitchQuill server for the person to download, and never committed.`,
			);
		parts.push(
			"If nothing needs saving, that is fine: change nothing and save nothing.",
		);
	}
	if (input.canPublish)
		parts.push(
			"To give the person a page to open in their browser (a report with charts, say), write it as HTML and publish it with the publish_artifact tool. It is private to them.",
		);
	// The closing report itself is asked for after the instructions
	// (CLOSING_REPORT_NOTE); this says who reads it.
	parts.push(
		"Your closing report is what the person reads first, so say plainly what you did or found and where it is.",
	);
	return parts.join(" ");
}

export async function executeRun(options: ExecutorOptions): Promise<Outcome> {
	const { control, runId, workerId } = options;
	const now = options.now ?? Date.now;
	const log = options.log ?? (() => undefined);
	const leaseSeconds = options.leaseSeconds ?? 300;

	const queued = await control.getRun(runId);
	if (objectiveHash(options.objective) !== queued.objectiveHash)
		return {
			status: "failed",
			error: "objective does not match the hash recorded for this run",
		};

	const claimed = await control.claimRun(runId, workerId, leaseSeconds);
	const leaseToken = claimed.leaseToken;
	log(`claimed run ${runId}`);

	let leaseLost = false;
	let cancelRequested = false;
	/** Why the control plane stopped the task (its budget, or the person's
	 * usage limit): it ends as failed with this reason, not as cancelled. */
	let stopReason: string | undefined;
	/** The model the agent is running with, and one the person has since asked
	 * for. The agent's turn is cut short and carried on with the new one. */
	let activeModel: string | undefined;
	let switchTo: string | undefined;
	let interrupted = false;
	/** When the agent last said anything, and how many steps it has started and
	 * not finished: a step that is running is not a stalled model request. */
	let lastActivityAt = now();
	let stepsRunning = 0;
	/** The artifacts the agent published, for the person to open; the run
	 * keeps the whole list (each report replaces the last). */
	const artifactUrls: string[] = [];
	const noteArtifact = (url: unknown): boolean => {
		if (
			typeof url !== "string" ||
			!ARTIFACT_URL.test(url) ||
			artifactUrls.includes(url) ||
			artifactUrls.length >= MAX_ARTIFACT_URLS
		)
			return false;
		artifactUrls.push(url);
		return true;
	};
	let handle: AgentRunHandle | undefined;
	const cancelAgent = () => void handle?.cancel().catch(() => undefined);
	const timers: NodeJS.Timeout[] = [];
	const every = (ms: number, tick: () => Promise<void>) => {
		let busy = false;
		const timer = setInterval(() => {
			if (busy) return;
			busy = true;
			tick()
				.catch((error: unknown) => log(`tick failed: ${describe(error)}`))
				.finally(() => {
					busy = false;
				});
		}, ms);
		timer.unref();
		timers.push(timer);
	};
	const post = async (
		type: Parameters<ControlPlane["appendEvent"]>[1],
		payload: Record<string, unknown> = {},
	) => {
		if (leaseLost) return;
		await control.appendEvent(runId, type, payload);
	};

	const onAbort = () => {
		interrupted = true;
		cancelAgent();
	};
	if (options.signal?.aborted) onAbort();
	options.signal?.addEventListener("abort", onAbort, { once: true });

	let failures = 0;
	every(options.heartbeatMs ?? 60_000, async () => {
		try {
			await control.heartbeat(workerId, leaseToken);
			failures = 0;
		} catch (error) {
			failures++;
			log(`heartbeat failed (${failures}): ${describe(error)}`);
			if (failures >= (options.maxHeartbeatFailures ?? 3)) {
				leaseLost = true;
				cancelAgent();
			}
		}
	});
	every(options.cancelPollMs ?? 5_000, async () => {
		const current = await control.getRun(runId);
		if (current.status === "cancelled" && !cancelRequested) {
			cancelRequested = true;
			cancelAgent();
		}
		// The control plane records a model change on the run. Cutting the
		// turn short is repeated each look until it takes, since the agent may
		// not have started yet.
		const wanted = (current as { modelId?: unknown }).modelId;
		if (
			typeof wanted === "string" &&
			wanted &&
			activeModel !== undefined &&
			wanted !== activeModel &&
			!cancelRequested
		) {
			if (switchTo !== wanted) log("switching the model to " + wanted);
			switchTo = wanted;
			cancelAgent();
		}
		const reason = (current as { stopReason?: unknown }).stopReason;
		if (typeof reason === "string" && reason && !stopReason) {
			stopReason = reason.slice(0, 500);
			log(`stopping: ${stopReason}`);
			cancelAgent();
		}
	});

	/** Waits for the person's answer to one request, which the control plane
	 * records on the run. Nothing (refused) when the wait runs out or the run is
	 * being stopped, "declined" when they say no. While it waits the task is
	 * not idle: it is waiting for a person. */
	const waitForApproval = async (
		requestId: string,
		waitSeconds: number,
	): Promise<{ always: boolean } | "declined" | undefined> => {
		const deadline = now() + waitSeconds * 1_000;
		while (now() < deadline) {
			if (stopReason || leaseLost || cancelRequested || interrupted)
				return undefined;
			lastActivityAt = now();
			try {
				const current = (await control.getRun(runId)) as {
					approvalAnswer?: {
						requestId?: unknown;
						decision?: unknown;
						always?: unknown;
					};
				};
				const given = current.approvalAnswer;
				if (given && given.requestId === requestId) {
					if (given.decision === "approve")
						return { always: given.always === true };
					return "declined";
				}
			} catch (error) {
				log(`could not look for an answer: ${describe(error)}`);
			}
			await sleep(options.approvalPollMs ?? 2_000);
		}
		return undefined;
	};

	let driver: AgentDriver | undefined;
	let progress: ProgressTracker | undefined;
	/** Approvals already taken up, so one is never decided twice (the stream and
	 * the look at what the daemon is waiting on can both see it). */
	const handledApprovals = new Set<string>();
	/** One question to the person at a time: the control plane keeps one
	 * pending request and one answer for a task. */
	let liveChain: Promise<unknown> = Promise.resolve();
	const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
		const next = liveChain.then(work, work);
		liveChain = next.catch(() => undefined);
		return next;
	};
	/** Decides one thing the agent, or one of its sub-agents, is waiting for.
	 * What the administrator decided comes first; then, for a sub-agent's
	 * command, the deployment allowing commands (the daemon asks about those
	 * even in bypass mode, and a sub-agent's request does not come through the
	 * main run's stream, so without this the task waits for ever); then the
	 * person, if their app can answer; otherwise it is refused. */
	const decideApproval = async (
		info: ApprovalInfo,
		fromSubAgent: boolean,
	): Promise<void> => {
		const agent = driver;
		if (!agent) return;
		const isCommand = info.effect === "execute" || info.effect === "git";
		let refusal: string | undefined;
		let granted = false;
		if (options.commandsDenied && isCommand) refusal = ADMIN_DENIED;
		else if (options.commandList) {
			if (info.effect === "network") granted = true;
			else if (isCommand) {
				const checked = checkCommandList(
					commandLineOf(info),
					options.commandList,
				);
				if (checked.ok) granted = true;
				else refusal = notAvailable(checked.program, options.commandList);
			}
		} else if (fromSubAgent && options.allowCommands && isCommand) {
			granted = true;
		}
		if (granted && typeof agent.approve === "function") {
			await agent.approve(info.sessionId, info.runId, info.requestId);
			return;
		}
		if (refusal) {
			await post("approval-requested", {
				approvalRequestId: info.requestId,
				effect: info.effect,
				decision: "denied",
			}).catch((error: unknown) => log(describe(error)));
			progress?.noteDenied();
			logs?.note(`refused: ${refusal}`);
			await agent.deny(info.sessionId, info.runId, info.requestId, refusal);
			return;
		}
		// The person can answer in their app when it started the task knowing how
		// (`liveApprovals`); otherwise nobody is attached, so it is refused at once
		// and the control plane is told, so the person sees what the contract
		// blocked.
		const waitSeconds =
			options.approvalWaitSeconds ?? DEFAULT_APPROVAL_WAIT_SECONDS;
		const live =
			(claimed as { liveApprovals?: unknown }).liveApprovals === true &&
			waitSeconds > 0 &&
			typeof agent.approve === "function";
		const always = info.grantOptions?.[0];
		await oneAtATime(async () => {
			await post("approval-requested", {
				approvalRequestId: info.requestId,
				effect: info.effect,
				decision: live ? "pending" : "denied",
				...(live
					? {
							approvalSummary: summarizeApproval(info),
							...(always ? { approvalAlways: always.label.slice(0, 120) } : {}),
						}
					: {}),
			}).catch((error: unknown) => log(describe(error)));
			const answer = live
				? await waitForApproval(info.requestId, waitSeconds)
				: undefined;
			if (live)
				logs?.note(
					`${fromSubAgent ? "a sub-agent's request: " : ""}${
						answer === "declined"
							? "you declined it"
							: answer
								? "you approved it"
								: "nobody answered in time"
					}`,
				);
			if (answer && answer !== "declined" && agent.approve) {
				await agent.approve(
					info.sessionId,
					info.runId,
					info.requestId,
					answer.always && always
						? { commandPattern: always.commandPattern }
						: undefined,
				);
			} else {
				progress?.noteDenied();
				await agent.deny(
					info.sessionId,
					info.runId,
					info.requestId,
					!live
						? NON_INTERACTIVE_DENIAL
						: answer === "declined"
							? DECLINED_DENIAL
							: UNANSWERED_DENIAL,
				);
			}
		});
	};
	/** The agent asked the person a question. Nobody can answer in a cloud task,
	 * and a question left open holds the run for ever, so the recommended option
	 * is taken and the agent is told that nobody was there. */
	const answerQuestion = async (
		sessionId: string,
		agentRunId: string,
		event: Extract<AgentEvent, { type: "clarification_request" }>,
	): Promise<void> => {
		if (typeof driver?.answerClarification !== "function") return;
		const answers: Record<string, string> = {};
		for (const question of event.questions ?? [])
			answers[question.id] =
				question.recommended ?? question.options[0]?.label ?? "";
		logs?.note(
			`the agent asked the person a question; nobody can answer in a cloud task, so it was given the recommended option: ${event.recommendedOption}`,
		);
		await driver.answerClarification(sessionId, agentRunId, event.requestId, {
			answer: `${event.recommendedOption} (Nobody can answer questions in a cloud task, so the recommended option was used. Carry on, and say in your final message what you assumed.)`,
			...(Object.keys(answers).length ? { answers } : {}),
		});
	};
	// What the pod prints is kept for its owner so it can be read after the pod
	// is gone. Best effort: it never changes what the task does.
	const logs = control.appendLog
		? new LogWriter({
				send: (text) =>
					(control.appendLog as NonNullable<ControlPlane["appendLog"]>)(
						runId,
						text,
					),
				...(options.secretValues ? { secretValues: options.secretValues } : {}),
				log,
			})
		: undefined;
	if (logs)
		every(options.logMs ?? 5_000, async () => {
			if (logs.waiting > 0) await logs.flush();
		});
	// The pod's own output, as `kubectl logs` shows it, is kept apart from what
	// the agent did. Its writer has no log of its own: reporting a failed send
	// would print a line, which would be copied here, and fail again.
	const podLogs =
		control.appendLog && options.podOutput
			? new LogWriter({
					send: (text) =>
						(control.appendLog as NonNullable<ControlPlane["appendLog"]>)(
							runId,
							text,
							"pod",
						),
					...(options.secretValues
						? { secretValues: options.secretValues }
						: {}),
				})
			: undefined;
	if (podLogs && options.podOutput) {
		options.podOutput.attach((text) => podLogs.text(text));
		every(options.logMs ?? 5_000, async () => {
			if (podLogs.waiting > 0) await podLogs.flush();
		});
	}
	try {
		// The name the app chose (the chat's branch plus what the task does),
		// else hitchquill/<id>.
		const wantedBranch = (claimed as { taskBranch?: unknown }).taskBranch;
		const startingBranch =
			typeof wantedBranch === "string" && wantedBranch
				? wantedBranch
				: branchForRun(runId);
		// A run with no repository has the files it brought, in a folder, and
		// no branch: what it writes under outputs/ is what comes back.
		const bundled = !claimed.repository;
		// A read-only task (a review, a report) changes nothing, so it has no
		// branch to name: it works on a local one that is never pushed.
		const readOnly = claimed.permissionMode === "read-only";
		/** What the agent said last (since its last step): its final answer. */
		let closingText = "";
		/** What the last save of outputs held, for the final events. */
		let savedOutputs = { files: 0, bytes: 0 };
		let reportFinal = false;
		let workspace: Workspace;
		/** What the task is told about its files, put before its instructions. */
		let filesNote = "";
		/** A repository task's results folder, when this worker can save one. */
		let repoOutputs: RepositoryOutputs | undefined;
		/** Saves a repository task's results folder; true when something new
		 * was uploaded. A failure is logged, never the run's failure. */
		const saveRepoOutputs = async (): Promise<boolean> => {
			if (!repoOutputs) return false;
			try {
				const saved = await repoOutputs.saveOutputs();
				savedOutputs = { files: saved.files, bytes: saved.bytes };
				return saved.uploaded;
			} catch (error) {
				log(`could not save the results folder: ${describe(error)}`);
				return false;
			}
		};
		if (bundled) {
			if (!options.bundles)
				throw new Error("this worker cannot run a task that brings files");
			await post("started", {});
			// With no files either, the control plane has been told so outright
			// (workspace "empty"): the task starts in an empty folder.
			const files = await options.bundles.prepare({
				runId,
				empty: !claimed.bundleId,
			});
			filesNote = files.note;
			workspace = {
				path: files.path,
				branch: "",
				commitAndPush: async () => {
					// The report is the agent's closing answer, and only when it
					// finished: a task that failed or was stopped has no answer.
					const saved = await files.saveOutputs(
						reportFinal ? closingText : undefined,
					);
					savedOutputs = { files: saved.files, bytes: saved.bytes };
					return { commit: "", committed: saved.uploaded };
				},
			};
		} else {
			// No branch is announced yet: it exists only locally until something
			// is pushed, and a task that only reads (a review sweep, a report)
			// pushes nothing. The first checkpoint or the finish names it.
			await post("started", {});
			workspace = await options.workspaces.prepare({
				repository: claimed.repository as string,
				baseRef: claimed.baseRef,
				branch: startingBranch,
			});
			// Extra files that came with the repository: beside the clone, never
			// part of it.
			if (claimed.bundleId) {
				if (!options.bundles?.attach)
					throw new Error("this worker cannot run a task that brings files");
				filesNote = (
					await options.bundles.attach({
						runId,
						repositoryPath: workspace.path,
					})
				).note;
			}
			// What is not a change to the repository (a report, data) has a
			// place of its own, saved as the run's results. Best effort: the
			// branch is what a repository task is for.
			if (options.bundles?.outputsFor)
				try {
					repoOutputs = await options.bundles.outputsFor({
						runId,
						repositoryPath: workspace.path,
					});
				} catch (error) {
					log(`no results folder: ${describe(error)}`);
				}
		}
		driver = options.createDriver(workspace.path, claimed);
		// The person's memory may say how their branches are named. The default
		// name stands unless the agent proposes a usable one nobody has.
		if (!bundled && !readOnly && options.nameBranch && workspace.rename) {
			try {
				const wanted = await options.nameBranch(driver);
				if (wanted && (await workspace.rename(wanted))) {
					// Shown once it is pushed, like the default name.
					log(`branch: ${workspace.branch}`);
				}
			} catch (error) {
				log(`keeping the default branch name: ${describe(error)}`);
			}
		}
		const tracker = new ProgressTracker(now(), now);
		progress = tracker;
		const flushProgress = async () => {
			const snapshot = tracker.take();
			if (snapshot) await post("progress", snapshot);
		};
		every(options.progressMs ?? 30_000, flushProgress);
		if (options.maxRunSeconds && options.maxRunSeconds > 0) {
			const limit = setTimeout(() => {
				if (!stopReason) {
					stopReason = "the task reached its time limit";
					log(`stopping: ${stopReason}`);
				}
				cancelAgent();
			}, options.maxRunSeconds * 1_000);
			limit.unref();
			timers.push(limit);
		}
		// The agent can stall without failing: heartbeats go on and nothing else
		// does. No event for this long, with no step running, is a stall.
		const idleSeconds = options.idleSeconds ?? DEFAULT_IDLE_SECONDS;
		if (idleSeconds > 0) {
			every(
				options.idleCheckMs ??
					Math.max(50, Math.min(30_000, idleSeconds * 250)),
				async () => {
					if (stopReason || leaseLost || cancelRequested || interrupted) return;
					const allowed = (stepsRunning > 0 ? 4 : 1) * idleSeconds * 1_000;
					if (now() - lastActivityAt < allowed) return;
					stopReason = `the task made no progress for ${describeIdle(idleSeconds)} (a model request or step stopped answering)`;
					log(`stopping: ${stopReason}`);
					cancelAgent();
				},
			);
		}
		// A sub-agent's request for approval does not come through the main
		// run's stream: the daemon holds it, and the sub-agent (and so the main
		// run, which waits for it) stops until someone answers. Look at what it
		// is waiting on, and decide those as the main run's own are decided.
		every(options.childApprovalMs ?? 2_000, async () => {
			if (
				typeof driver?.pendingApprovals !== "function" ||
				!handle ||
				stopReason ||
				leaseLost ||
				cancelRequested ||
				interrupted
			)
				return;
			const mainRunId = handle.runId;
			const pending = await driver.pendingApprovals();
			// How many sub-agents are stopped waiting right now, for the person to
			// see that the task is not hung but is waiting on its helpers.
			tracker.setSubAgentsWaiting(
				pending.filter((item) => item.runId !== mainRunId).length,
			);
			for (const item of pending) {
				if (item.runId === mainRunId || handledApprovals.has(item.requestId))
					continue;
				handledApprovals.add(item.requestId);
				void decideApproval(item, true).catch((error: unknown) =>
					log(`could not decide a sub-agent's request: ${describe(error)}`),
				);
			}
		});
		every(options.pushMs ?? 300_000, async () => {
			// While the task works its answer is not written yet: only what it
			// has put under outputs/ so far is kept, so a pod that dies loses
			// at most the last few minutes of that.
			if (await saveRepoOutputs())
				await post("checkpoint", {
					outputFiles: savedOutputs.files,
					outputBytes: savedOutputs.bytes,
				});
			const pushed = await workspace.commitAndPush(
				`hitchquill: checkpoint for run ${runId.slice(0, 8)}`,
			);
			if (pushed.committed)
				await post(
					"checkpoint",
					bundled
						? {
								outputFiles: savedOutputs.files,
								outputBytes: savedOutputs.bytes,
							}
						: {
								branch: workspace.branch,
								commit: pushed.commit,
								checkpointId: pushed.commit,
							},
				);
		});

		activeModel = claimed.modelId ?? "";
		// A value the daemon does not know is dropped, not sent.
		const parsedEffort = ReasoningEffort.safeParse(claimed.effort);
		const effort = parsedEffort.success ? parsedEffort.data : undefined;
		// What the person asked, after where their files are and what each was
		// called on their computer (the instructions may name one by that path),
		// plus what the pod adds about its access (sign-ins and secret names).
		// The objective itself stays as written: its hash is what the control
		// plane recorded.
		const promptSuffix = options.promptSuffix ?? "";
		// How the work comes back is the agent's to decide; it is told its
		// choices before the instructions.
		const delivery = deliveryNote({
			repository: !bundled,
			branch: workspace.branch,
			...(repoOutputs ? { outputsPath: repoOutputs.path } : {}),
			canPublish: options.canPublish === true,
		});
		const notes = [filesNote, delivery].filter(Boolean).join("\n\n");
		let prompt = `${notes ? `${notes}\n\n` : ""}${options.objective}${promptSuffix}`;
		let agentError: { message: string; cancelled: boolean } | undefined;
		for (;;) {
			handle = await driver.start({
				sessionId: "cloud-" + runId,
				prompt,
				mode: readOnly ? "ask" : "agent",
				permissionMode:
					// "auto" would still ask about every file the agent writes, and
					// nobody is there to answer. A workspace-write contract is the
					// approval to create and edit files in the pod's own workspace.
					claimed.permissionMode === "workspace-write"
						? options.allowCommands
							? "bypass"
							: "acceptEdits"
						: "review",
				...(activeModel ? { model: activeModel } : {}),
				...(effort ? { reasoningEffort: effort } : {}),
			});
			if (leaseLost || cancelRequested || interrupted || stopReason)
				cancelAgent();

			agentError = undefined;
			lastActivityAt = now();
			for await (const event of handle.events) {
				tracker.observe(event);
				logs?.observe(event);
				lastActivityAt = now();
				if (event.type === "tool_request") {
					stepsRunning++;
					// What it said before a step is not its answer.
					closingText = "";
				} else if (event.type === "tool_result")
					stepsRunning = Math.max(0, stepsRunning - 1);
				else if (event.type === "text") closingText += event.text ?? "";
				if (event.type === "approval_request") {
					handledApprovals.add(event.requestId);
					await decideApproval(
						{
							sessionId: handle.sessionId,
							runId: handle.runId,
							requestId: event.requestId,
							effect: event.effect,
							reason: event.reason,
							...(event.command ? { command: event.command } : {}),
							...(event.args ? { args: event.args } : {}),
							...(event.grantOptions
								? { grantOptions: event.grantOptions }
								: {}),
						},
						false,
					);
				}
				if (event.type === "clarification_request")
					await answerQuestion(handle.sessionId, handle.runId, event);
				// A proposed plan waits for an approval nobody can give in a cloud
				// task. Approving it only lets the agent start; each command and
				// edit is still decided on its own.
				if (event.type === "plan_proposal" && driver?.approvePlan) {
					logs?.note(
						"the agent proposed a plan; nobody can approve it in a cloud task, so it was approved",
					);
					await driver.approvePlan(event.sessionId, event.requestId);
				}
				if (event.type === "artifact" && noteArtifact(event.url))
					await post("progress", { artifactUrls: [...artifactUrls] }).catch(
						(error: unknown) => log(describe(error)),
					);
				if (event.type === "error")
					agentError = { message: event.message, cancelled: event.cancelled };
			}
			// The person changed the model while the agent worked (or after it
			// failed on the old one): carry on in the same session, which has what
			// it did so far, with the new model. If the agent had finished, it is
			// finished.
			if (
				switchTo &&
				switchTo !== activeModel &&
				agentError &&
				!leaseLost &&
				!cancelRequested &&
				!interrupted &&
				!stopReason
			) {
				activeModel = switchTo;
				switchTo = undefined;
				prompt =
					"The model for this task was changed to " +
					activeModel +
					". Carry on from where you stopped, using what you have already done in this conversation; do not start over. The task: " +
					options.objective +
					promptSuffix;
				log("continuing with " + activeModel);
				continue;
			}
			break;
		}
		for (const timer of timers) clearInterval(timer);
		timers.length = 0;

		if (leaseLost) return { status: "lease-lost" };
		await flushProgress().catch((error: unknown) => log(describe(error)));

		// Always save what the agent produced, even when it failed or was
		// cancelled: the pod is deleted when the Job ends.
		let pushed: Awaited<ReturnType<typeof workspace.commitAndPush>>;
		reportFinal =
			!agentError && !stopReason && !cancelRequested && !interrupted;
		try {
			pushed = await workspace.commitAndPush(
				`hitchquill: changes from run ${runId.slice(0, 8)}`,
			);
		} catch (error) {
			const message = bundled
				? `could not save the results: ${describe(error)}`
				: `could not push the branch: ${describe(error)}`;
			await post("failed", { error: message });
			return { status: "failed", error: message, unsaved: true };
		}
		// A repository task's results folder, saved last (beside the branch).
		await saveRepoOutputs();
		/** What else came back: saved files beside a branch, and artifacts. */
		const extras = {
			...(!bundled && savedOutputs.files > 0
				? {
						outputFiles: savedOutputs.files,
						outputBytes: savedOutputs.bytes,
					}
				: {}),
			...(artifactUrls.length ? { artifactUrls: [...artifactUrls] } : {}),
		};
		// Where the work went: a branch and a commit, or the saved outputs.
		const where = bundled
			? {
					outputFiles: savedOutputs.files,
					outputBytes: savedOutputs.bytes,
					...extras,
				}
			: {
					// A branch only when one was pushed: a task that changed nothing
					// leaves none, so none is shown (an empty one clears the start's).
					branch: pushed.unpushed ? "" : workspace.branch,
					commit: pushed.commit,
					...extras,
				};

		if (interrupted && !cancelRequested) {
			await post("interrupted", where).catch((error: unknown) =>
				log(describe(error)),
			);
			return { status: "interrupted", commit: pushed.commit };
		}
		if (stopReason && !cancelRequested) {
			await post("failed", { error: stopReason, ...where });
			return { status: "failed", error: stopReason };
		}
		if (cancelRequested || agentError?.cancelled) {
			await post("cancelled", where).catch((error: unknown) => {
				// The control plane already marked the run cancelled; that is how
				// the worker learned of it, so the refusal is not worth a line.
				if (!(error instanceof ControlPlaneError && error.status === 409))
					log(describe(error));
			});
			return { status: "cancelled" };
		}
		if (agentError) {
			const error = agentError.message.slice(0, 500);
			await post("failed", { error, ...where });
			return { status: "failed", error };
		}
		if (bundled) {
			// No branch, no merge request: the report and what was written
			// under outputs/ were saved above, and the answer is there.
			await post("completed", {
				changed: savedOutputs.files > 0,
				...where,
			});
			return { status: "completed", commit: "", branch: "" };
		}
		// Did the task change anything? The commit it ends on against the one it
		// started from (the snapshot is a commit, so the two are comparable);
		// where it started from a name, whether this run committed.
		const startedFrom = String(
			(claimed as { baseRef?: unknown }).baseRef ?? "",
		);
		const changed = /^[0-9a-f]{40}$/i.test(startedFrom)
			? pushed.commit.toLowerCase() !== startedFrom.toLowerCase()
			: pushed.committed;
		// The task's work comes back as a merge request into the branch the
		// person's chat was on, for them (and the chat) to look at. A task that
		// changed nothing has nothing to review: its merge request would hold
		// only what the person already had.
		const mergeTarget = (claimed as { mergeTarget?: unknown }).mergeTarget;
		let mergeRequest: { url?: string; error?: string } | undefined;
		if (
			options.openMergeRequest &&
			changed &&
			typeof mergeTarget === "string" &&
			mergeTarget &&
			mergeTarget !== workspace.branch
		) {
			try {
				mergeRequest = await options.openMergeRequest({
					repository: claimed.repository as string,
					sourceBranch: workspace.branch,
					targetBranch: mergeTarget,
					objective: options.objective,
					...(activeModel ? { model: activeModel } : {}),
					...(closingText.trim() ? { closingText: closingText.trim() } : {}),
					...(pushed.files?.length ? { files: pushed.files } : {}),
					...((claimed as { startBranch?: unknown }).startBranch
						? {
								startBranch: String(
									(claimed as { startBranch?: unknown }).startBranch,
								),
							}
						: {}),
				});
			} catch (error) {
				mergeRequest = { error: describe(error).slice(0, 400) };
			}
			if (mergeRequest.url) log("merge request: " + mergeRequest.url);
			else log("no merge request: " + (mergeRequest.error ?? "unknown"));
		}
		await post("completed", {
			...where,
			changed,
			...(mergeRequest?.url ? { mergeRequestUrl: mergeRequest.url } : {}),
			...(mergeRequest?.error
				? { mergeRequestError: mergeRequest.error.slice(0, 400) }
				: {}),
		});
		return {
			status: "completed",
			commit: pushed.commit,
			branch: pushed.unpushed ? "" : workspace.branch,
		};
	} catch (error) {
		if (leaseLost) return { status: "lease-lost" };
		const message = describe(error).slice(0, 500);
		await post("failed", { error: message }).catch((postError: unknown) =>
			log(describe(postError)),
		);
		return { status: "failed", error: message };
	} finally {
		options.signal?.removeEventListener("abort", onAbort);
		for (const timer of timers) clearInterval(timer);
		await logs?.flush(true);
		await podLogs?.flush(true);
		await driver?.close().catch(() => undefined);
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
