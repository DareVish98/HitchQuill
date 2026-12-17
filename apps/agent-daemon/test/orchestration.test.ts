import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptParams, ToolRequest } from "@hitchquill/protocol";
import { describe, expect, it, vi } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

describe("orchestration child chats", () => {
	it("creates isolated persistent children and rejects unrelated parents", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-orchestration-"));
		execFileSync("git", ["init", "-q", root]);
		await writeFile(join(root, "README.md"), "Orchestration test\n");
		execFileSync("git", ["-C", root, "add", "README.md"]);
		execFileSync("git", [
			"-C",
			root,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-qm",
			"initial",
		]);
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			() => undefined,
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		try {
			const sessions = Reflect.get(server, "sessions") as SessionStore;
			const parent = await sessions.create({
				title: "Account settings",
				contextMetadata: { orchestrationParent: true },
			});
			const unrelated = await sessions.create({ title: "Ordinary chat" });
			const execute = Reflect.get(server, "executeChatTaskTool") as (
				params: unknown,
				request: unknown,
			) => Promise<string>;
			const params = {
				...PromptParams.parse({
					sessionId: parent.id,
					prompt: "Coordinate account settings",
					context: [],
					images: [],
				}),
				runId: "parent-run",
			};
			const request = ToolRequest.parse({
				id: "child-request",
				tool: "chatTask",
				action: "create",
				title: "API changes",
				prompt: "Inspect the API and report findings.",
			});
			await expect(
				execute.call(server, { ...params, sessionId: unrelated.id }, request),
			).rejects.toThrow("orchestration parent");
			const created = JSON.parse(
				await execute.call(server, params, request),
			) as {
				chatId: string;
				worktreePath: string;
			};
			// Any chat can look at an orchestration and its steps.
			const seen = JSON.parse(
				await execute.call(
					server,
					{ ...params, sessionId: unrelated.id },
					ToolRequest.parse({
						id: "outside-status",
						tool: "chatTask",
						action: "status",
						chatId: parent.id,
					}),
				),
			) as { children: Array<{ chatId: string }> };
			expect(seen.children.map((item) => item.chatId)).toEqual([
				created.chatId,
			]);
			// Any chat can message any other chat; it is queued on that chat.
			const sent = JSON.parse(
				await execute.call(
					server,
					{ ...params, sessionId: unrelated.id },
					ToolRequest.parse({
						id: "outside-message",
						tool: "chatTask",
						action: "message",
						chatId: parent.id,
						prompt: "Please pause the API step.",
					}),
				),
			) as { chatId: string };
			expect(sent.chatId).toBe(parent.id);
			const bystander = await sessions.create({ title: "Bystander" });
			// Any chat can rename itself (no chat id) or another chat.
			const renamedSelf = JSON.parse(
				await execute.call(
					server,
					{ ...params, sessionId: unrelated.id },
					ToolRequest.parse({
						id: "rename-self",
						tool: "chatTask",
						action: "rename",
						title: "  Renamed chat  ",
					}),
				),
			) as { chatId: string; title: string };
			expect(renamedSelf).toEqual({
				chatId: unrelated.id,
				title: "Renamed chat",
			});
			await execute.call(
				server,
				{ ...params, sessionId: unrelated.id },
				ToolRequest.parse({
					id: "rename-other",
					tool: "chatTask",
					action: "rename",
					chatId: bystander.id,
					title: "Account settings v2",
				}),
			);
			expect((await sessions.get(bystander.id))?.title).toBe(
				"Account settings v2",
			);
			expect((await sessions.get(unrelated.id))?.title).toBe("Renamed chat");
			// Fork copies a chat; it never needs approval.
			const forked = JSON.parse(
				await execute.call(
					server,
					{ ...params, sessionId: unrelated.id },
					ToolRequest.parse({
						id: "fork-other",
						tool: "chatTask",
						action: "fork",
						chatId: bystander.id,
						title: "Fork of settings",
					}),
				),
			) as { chatId: string; title: string };
			expect(forked.title).toBe("Fork of settings");
			expect(forked.chatId).not.toBe(bystander.id);
			// Chats that are running cannot be deleted or changed from under
			// themselves, and permissions can only be tightened.
			await expect(
				execute.call(
					server,
					{ ...params, sessionId: unrelated.id },
					ToolRequest.parse({
						id: "delete-self",
						tool: "chatTask",
						action: "delete",
					}),
				),
			).rejects.toThrow("another chat");
			expect(() =>
				ToolRequest.parse({
					id: "mode-loose",
					tool: "chatTask",
					action: "set_permission_mode",
					chatId: bystander.id,
					permissionMode: "unrestricted",
				}),
			).toThrow();
			await expect(
				execute.call(
					server,
					{ ...params, sessionId: unrelated.id, permissionMode: "bypass" },
					ToolRequest.parse({
						id: "rewind-no-message",
						tool: "chatTask",
						action: "rewind",
						chatId: forked.chatId,
					}),
				),
			).rejects.toThrow("message_id");
			const mode = JSON.parse(
				await execute.call(
					server,
					{ ...params, sessionId: unrelated.id, permissionMode: "bypass" },
					ToolRequest.parse({
						id: "mode-strict",
						tool: "chatTask",
						action: "set_permission_mode",
						chatId: forked.chatId,
						permissionMode: "review",
					}),
				),
			) as { permissionMode: string };
			expect(mode.permissionMode).toBe("review");
			const removed = JSON.parse(
				await execute.call(
					server,
					{ ...params, sessionId: unrelated.id, permissionMode: "bypass" },
					ToolRequest.parse({
						id: "delete-fork",
						tool: "chatTask",
						action: "delete",
						chatId: forked.chatId,
					}),
				),
			) as { deleted: unknown };
			expect(removed.deleted).toBeTruthy();
			expect(await sessions.get(forked.chatId)).toBeUndefined();
			const child = await sessions.get(created.chatId);
			expect(child?.parentSessionId).toBe(parent.id);
			expect(child?.contextMetadata.workspaceRoot).toBe(created.worktreePath);
			expect(created.worktreePath).toContain("/.hitchquill/worktrees/");
			const status = JSON.parse(
				await execute.call(
					server,
					params,
					ToolRequest.parse({
						id: "status",
						tool: "chatTask",
						action: "status",
					}),
				),
			) as Array<{ chatId: string }>;
			expect(status.map((item) => item.chatId)).toEqual([created.chatId]);
			let woken = false;
			await waitFor(
				async () => {
					const latest = await sessions.get(parent.id);
					woken = Boolean(
						latest?.messages.some(
							(message) =>
								message.role === "user" &&
								message.content.includes(
									"All current orchestration child chats",
								),
						),
					);
					return woken;
				},
				{ intervalMs: 20 },
			);
			expect(woken).toBe(true);
		} finally {
			await server.shutdown();
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	});

	it("asks the app to change how the chat list shows a chat, and reports its answer", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-chat-list-"));
		const events: Array<{ type?: string; [key: string]: unknown }> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => events.push(message as { type?: string }),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		try {
			const sessions = Reflect.get(server, "sessions") as SessionStore;
			const caller = await sessions.create({ title: "Caller" });
			const execute = Reflect.get(server, "executeChatTaskTool") as (
				params: unknown,
				request: unknown,
				controller?: AbortController,
			) => Promise<string>;
			const params = {
				...PromptParams.parse({
					sessionId: caller.id,
					prompt: "Tidy the list",
					context: [],
					images: [],
				}),
				runId: "list-run",
			};
			// A folder name is needed before the app is asked anything.
			await expect(
				execute.call(
					server,
					params,
					ToolRequest.parse({
						id: "no-folder",
						tool: "chatTask",
						action: "move_to_folder",
					}),
					new AbortController(),
				),
			).rejects.toThrow("folder is required");
			const pending = execute.call(
				server,
				params,
				ToolRequest.parse({
					id: "pin-self",
					tool: "chatTask",
					action: "pin",
				}),
				new AbortController(),
			);
			await waitFor(() => JSON.stringify(events).includes("app_chat_request"), {
				intervalMs: 10,
			});
			const asked = JSON.stringify(events);
			expect(asked).toContain('"requestId":"pin-self"');
			expect(asked).toContain('"op":"pin"');
			expect(asked).toContain(`"chatId":"${caller.id}"`);
			const appViews = Reflect.get(server, "appViews") as Map<
				string,
				{ resolve: (text: string) => void }
			>;
			for (const waiting of appViews.values())
				waiting.resolve('Pinned "Caller".');
			expect(await pending).toBe('Pinned "Caller".');
		} finally {
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	});

	it("rewinds, compacts and deletes another chat, asking first and honouring a refusal", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-chat-manage-"));
		const events: unknown[] = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => events.push(message),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		try {
			const sessions = Reflect.get(server, "sessions") as SessionStore;
			const caller = await sessions.create({ title: "Caller" });
			const target = await sessions.create({ title: "Target" });
			const first = await sessions.addMessage(target.id, {
				role: "user",
				content: "first question",
			});
			const second = await sessions.addMessage(target.id, {
				role: "assistant",
				content: "first answer",
			});
			await sessions.addMessage(target.id, {
				role: "user",
				content: "second question",
			});
			const execute = Reflect.get(server, "executeChatTaskTool") as (
				params: unknown,
				request: unknown,
				controller?: AbortController,
			) => Promise<string>;
			const base = PromptParams.parse({
				sessionId: caller.id,
				prompt: "Tidy up",
				context: [],
				images: [],
			});
			const asked = (id: string, extra: Record<string, unknown>) =>
				ToolRequest.parse({
					id,
					tool: "chatTask",
					chatId: target.id,
					...extra,
				});
			const approvals = Reflect.get(server, "approvals") as Map<
				string,
				{ resolve: (outcome: { approved: boolean; sandbox: boolean }) => void }
			>;
			const decide = async (approved: boolean) => {
				await waitFor(() => approvals.size > 0, { intervalMs: 10 });
				for (const [key, pending] of [...approvals]) {
					approvals.delete(key);
					pending.resolve({ approved, sandbox: false });
				}
			};
			// Without bypass the user is asked, and a refusal changes nothing.
			const params = { ...base, runId: "manage-run", permissionMode: "review" };
			const refused = execute.call(
				server,
				params,
				asked("rewind-refused", {
					action: "rewind",
					messageId: second.id,
				}),
			);
			void decide(false);
			await expect(refused).rejects.toThrow("denied");
			expect((await sessions.get(target.id))?.messages).toHaveLength(3);
			// Once approved, the chat goes back to just before that message.
			const approvedRewind = execute.call(
				server,
				params,
				asked("rewind-ok", { action: "rewind", messageId: second.id }),
			);
			void decide(true);
			expect(JSON.parse(await approvedRewind)).toMatchObject({
				sessionId: target.id,
				removedMessages: 2,
			});
			expect(
				(await sessions.get(target.id))?.messages.map((m) => m.id),
			).toEqual([first.id]);
			// The user's question is in the approval that was shown.
			expect(JSON.stringify(events)).toContain('Rewind \\"Target\\"');
			// Deleting needs approval too, then removes the chat for good.
			const gone = execute.call(
				server,
				params,
				asked("delete-ok", { action: "delete" }),
			);
			void decide(true);
			expect(JSON.parse(await gone)).toMatchObject({ chatId: target.id });
			expect(await sessions.get(target.id)).toBeUndefined();
			await expect(
				execute.call(
					server,
					params,
					asked("delete-twice", { action: "delete" }),
				),
			).rejects.toThrow("Unknown chat");
		} finally {
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	});

	it("applies the user's child-model policy and refuses a pick that breaks it", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-orchestration-models-"),
		);
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			() => undefined,
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		try {
			const sessions = Reflect.get(server, "sessions") as SessionStore;
			const pick = Reflect.get(server, "orchestrationChildModel") as (
				parent: unknown,
				requested: string | undefined,
				fallback: string | undefined,
			) => string | undefined;
			const parentWith = async (policy?: { mode: string; model?: string }) =>
				sessions.create({
					title: "parent",
					model: "opus",
					contextMetadata: {
						orchestrationParent: true,
						...(policy ? { orchestrationChildModels: policy } : {}),
					},
				});
			const same = await parentWith({ mode: "same" });
			expect(pick.call(server, same, undefined, "x")).toBe("opus");
			expect(() => pick.call(server, same, "sonnet", "x")).toThrow(
				"your model",
			);
			const fixed = await parentWith({ mode: "fixed", model: "haiku" });
			expect(pick.call(server, fixed, undefined, "x")).toBe("haiku");
			expect(() => pick.call(server, fixed, "sonnet", "x")).toThrow("fixed");
			const picks = await parentWith({ mode: "parent-picks" });
			expect(pick.call(server, picks, "sonnet", "x")).toBe("sonnet");
			expect(pick.call(server, picks, undefined, "x")).toBe("opus");
		} finally {
			await server.shutdown();
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	});

	describe("waking the orchestrator", () => {
		async function setup() {
			const root = await mkdtemp(
				join(tmpdir(), "hitchquill-orchestration-wake-"),
			);
			const server = new AgentServer(
				new DeterministicFakeProvider(),
				() => undefined,
				new SessionStore(join(root, "sessions.json")),
				{ workspaceRoot: root },
			);
			const sessions = Reflect.get(server, "sessions") as SessionStore;
			const parent = await sessions.create({
				title: "parent",
				contextMetadata: { orchestrationParent: true },
			});
			const step = async (title: string) => {
				const child = await sessions.create({
					title,
					parentSessionId: parent.id,
					contextMetadata: { orchestrationChild: true },
				});
				await sessions.beginRun(child.id, `${title}-run`, "work", {
					model: "m",
					mode: "agent",
					contextMetadata: child.contextMetadata,
					criteria: [],
					messageId: `${title}-run`,
				});
				return child;
			};
			const watch = Reflect.get(server, "watchOrchestration") as (
				id: string,
			) => void;
			const check = Reflect.get(server, "checkOrchestration") as (
				id: string,
			) => Promise<void>;
			watch.call(server, parent.id);
			return {
				root,
				server,
				sessions,
				parent,
				step,
				check: () => check.call(server, parent.id),
				checkIns: async () =>
					(await sessions.get(parent.id))?.messages.filter(
						(message) =>
							message.role === "user" &&
							message.content.includes("Automatic check-in"),
					).length ?? 0,
				done: async () => {
					await server.shutdown();
					// A late chat write can land while the folder is going.
					await rm(root, {
						recursive: true,
						force: true,
						maxRetries: 10,
						retryDelay: 100,
					});
				},
			};
		}
		const quiet = () => new Promise((resolve) => setTimeout(resolve, 120));

		it("stays quiet while steps just work, however much they write", async () => {
			const t = await setup();
			try {
				const busy = await t.step("busy");
				await t.step("other");
				await t.check();
				for (let index = 0; index < 12; index++)
					await t.sessions.addMessage(busy.id, {
						role: "assistant",
						content: `working ${index}`,
					});
				await t.check();
				await quiet();
				expect(await t.checkIns()).toBe(0);
			} finally {
				await t.done();
			}
		});

		it("wakes it once for a step waiting on the person, and not again for the same", async () => {
			const t = await setup();
			try {
				const asking = await t.step("asking");
				await t.step("other");
				await t.sessions.updateRun(asking.id, "asking-run", "waiting_approval");
				await t.check();
				await waitFor(async () => (await t.checkIns()) === 1, {
					intervalMs: 20,
				});
				const [message] =
					(await t.sessions.get(t.parent.id))?.messages.filter((item) =>
						item.content.includes("Automatic check-in"),
					) ?? [];
				expect(message?.content).toContain("NEEDS YOU: asking");
				// The step that is fine is one short line, not its latest output.
				expect(message?.content).toMatch(/- other \(running, [^)]+\)\n?$/);
				await t.check();
				await quiet();
				expect(await t.checkIns()).toBe(1);
			} finally {
				await t.done();
			}
		});

		it("wakes it when a step fails while others are still running", async () => {
			const t = await setup();
			try {
				const broken = await t.step("broken");
				await t.step("fine");
				await t.sessions.updateRun(broken.id, "broken-run", "failed", "boom");
				await t.check();
				await waitFor(async () => (await t.checkIns()) === 1, {
					intervalMs: 20,
				});
			} finally {
				await t.done();
			}
		});

		it("hears at once of a step that needs the person, without waiting for the next look", async () => {
			const t = await setup();
			try {
				const asking = await t.step("asking");
				await t.step("other");
				await t.sessions.updateRun(asking.id, "asking-run", "waiting_approval");
				// No timer tick, no check(): the step itself tells the orchestrator.
				const nudge = Reflect.get(t.server, "nudgeOrchestrationParent") as (
					id: string,
				) => Promise<void>;
				await nudge.call(t.server, asking.id);
				await waitFor(async () => (await t.checkIns()) === 1, {
					intervalMs: 20,
				});
				// A step that is merely running does not.
				const busy = await t.step("busy");
				await nudge.call(t.server, busy.id);
				await quiet();
				expect(await t.checkIns()).toBe(1);
				// Nor does an ordinary chat that is not part of an orchestration.
				const plain = await t.sessions.create({ title: "plain" });
				await nudge.call(t.server, plain.id);
			} finally {
				await t.done();
			}
		});

		it("forgets earlier check-ins that came to 'No change' before adding the next", async () => {
			const t = await setup();
			try {
				const asking = await t.step("asking");
				await t.step("other");
				const note = (
					runId: string,
					text: string,
					role: "user" | "assistant",
				) => t.sessions.addMessage(t.parent.id, { role, content: text, runId });
				await note(
					"q1",
					"Automatic check-in on your child chats. Review them.\n\n- a",
					"user",
				);
				await note("q1", "No change.", "assistant");
				await note(
					"q2",
					"Automatic check-in on your child chats. Review them.\n\n- b",
					"user",
				);
				await note("q2", "I told W1 to skip the summary.", "assistant");
				await note("q3", "Please look at the plan", "user");
				await note("q3", "No change", "assistant");
				await t.sessions.updateRun(asking.id, "asking-run", "waiting_approval");
				await t.check();
				await waitFor(
					async () =>
						((await t.sessions.get(t.parent.id))?.messages ?? []).some(
							(message) => message.content.includes("NEEDS YOU: asking"),
						),
					{ intervalMs: 20 },
				);
				const texts = ((await t.sessions.get(t.parent.id))?.messages ?? []).map(
					(message) => message.content,
				);
				// The quiet exchange is gone; the one that steered, an ordinary
				// "No change" outside a check-in, and the new check-in remain.
				expect(texts.join("\n")).not.toContain("- a");
				expect(texts).toContain("I told W1 to skip the summary.");
				expect(texts).toContain("Please look at the plan");
				expect(texts.filter((text) => text === "No change")).toHaveLength(1);
				expect(texts.filter((text) => text === "No change.")).toHaveLength(0);
			} finally {
				await t.done();
			}
		});

		it("tells a step to keep its final report short, since the orchestrator reads it every turn", async () => {
			const t = await setup();
			try {
				const prompt = Reflect.get(t.server, "orchestrationChildPrompt") as (
					prompt: string,
					path: string,
					base: string | undefined,
				) => string;
				for (const base of ["abc123", undefined])
					expect(prompt.call(t.server, "Do it.", "/tmp/x", base)).toContain(
						"report of at most 150 words",
					);
			} finally {
				await t.done();
			}
		});

		it("wakes it for a step that has written nothing for ten minutes", async () => {
			const t = await setup();
			try {
				await t.step("stuck");
				await t.step("other");
				const realNow = Date.now.bind(Date);
				const spy = vi
					.spyOn(Date, "now")
					.mockImplementation(() => realNow() + 11 * 60_000);
				try {
					await t.check();
				} finally {
					spy.mockRestore();
				}
				await waitFor(async () => (await t.checkIns()) === 1, {
					intervalMs: 20,
				});
			} finally {
				await t.done();
			}
		});
	});

	it("runs the parent's check-ins and children in the permission mode the user chose", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-orchestration-perm-"),
		);
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			() => undefined,
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		try {
			const sessions = Reflect.get(server, "sessions") as SessionStore;
			const modeOf = Reflect.get(server, "orchestrationPermissionMode") as (
				parent: unknown,
			) => string;
			const chosen = await sessions.create({
				title: "parent",
				contextMetadata: {
					orchestrationParent: true,
					orchestrationPermissionMode: "acceptEdits",
				},
			});
			const unset = await sessions.create({
				title: "parent 2",
				contextMetadata: { orchestrationParent: true },
			});
			const junk = await sessions.create({
				title: "parent 3",
				contextMetadata: {
					orchestrationParent: true,
					orchestrationPermissionMode: "not-a-mode",
				},
			});
			expect(modeOf.call(server, chosen)).toBe("acceptEdits");
			expect(modeOf.call(server, unset)).toBe("review");
			expect(modeOf.call(server, junk)).toBe("review");
		} finally {
			await server.shutdown();
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	});

	describe("telling the chat that started an orchestration", () => {
		async function setup(origin: boolean | "self") {
			const root = await mkdtemp(
				join(tmpdir(), "hitchquill-orchestration-done-"),
			);
			const server = new AgentServer(
				new DeterministicFakeProvider(),
				() => undefined,
				new SessionStore(join(root, "sessions.json")),
				{ workspaceRoot: root },
			);
			const sessions = Reflect.get(server, "sessions") as SessionStore;
			const source = await sessions.create({
				title: "Where the plan was made",
			});
			const parent = await sessions.create({
				title: "Orchestrator",
				contextMetadata: {
					orchestrationParent: true,
					...(origin
						? {
								orchestrationOrigin: {
									sessionId: origin === "self" ? "self" : source.id,
								},
							}
						: {}),
				},
			});
			if (origin === "self")
				await sessions.mergeContextMetadata(parent.id, {
					orchestrationOrigin: { sessionId: parent.id },
				});
			await sessions.beginRun(parent.id, "wrap-run", "wrap up", {
				model: "m",
				mode: "agent",
				contextMetadata: parent.contextMetadata,
				criteria: [],
				messageId: "orchestration-0123456789abcdef0123",
			});
			await sessions.addMessage(parent.id, {
				role: "assistant",
				content: "Done: MR https://example.test/mr/1 is open.",
			});
			await sessions.updateRun(parent.id, "wrap-run", "completed");
			const report = Reflect.get(server, "reportOrchestrationDone") as (
				params: unknown,
			) => Promise<void>;
			const told = async () =>
				(await sessions.get(source.id))?.messages.filter(
					(message) =>
						message.role === "user" &&
						message.content.startsWith(
							"The orchestration you started has finished.",
						),
				) ?? [];
			return {
				root,
				server,
				parent,
				run: (clientMessageId?: string) =>
					report.call(server, {
						sessionId: parent.id,
						runId: "wrap-run",
						clientMessageId,
					}),
				told,
			};
		}

		it("wakes the origin chat with the orchestrator's final report, once", async () => {
			const t = await setup(true);
			try {
				await t.run("orchestration-0123456789abcdef0123");
				await waitFor(async () => (await t.told()).length === 1, {
					intervalMs: 20,
				});
				const [message] = await t.told();
				expect(message?.content).toContain("https://example.test/mr/1");
				expect(message?.content).toContain("Do not run tools");
				// The same wrap-up reported again does not wake it twice.
				await t.run("orchestration-0123456789abcdef0123");
				await new Promise((resolve) => setTimeout(resolve, 100));
				expect((await t.told()).length).toBe(1);
			} finally {
				await t.server.shutdown();
				await rm(t.root, {
					recursive: true,
					force: true,
					maxRetries: 10,
					retryDelay: 100,
				});
			}
		});

		it("says nothing for a check-in, a failed wrap-up, or an orchestration with no origin", async () => {
			const withOrigin = await setup(true);
			const without = await setup(false);
			const self = await setup("self");
			try {
				await withOrigin.run("orchestration-held-0123456789abcdef0123");
				await withOrigin.run(undefined);
				const sessions = Reflect.get(
					withOrigin.server,
					"sessions",
				) as SessionStore;
				await sessions.updateRun(withOrigin.parent.id, "wrap-run", "failed");
				await withOrigin.run("orchestration-0123456789abcdef0123");
				await without.run("orchestration-0123456789abcdef0123");
				await self.run("orchestration-0123456789abcdef0123");
				await new Promise((resolve) => setTimeout(resolve, 150));
				expect((await withOrigin.told()).length).toBe(0);
				expect((await without.told()).length).toBe(0);
				expect((await self.told()).length).toBe(0);
			} finally {
				for (const t of [withOrigin, without, self]) {
					await t.server.shutdown();
					await rm(t.root, {
						recursive: true,
						force: true,
						maxRetries: 10,
						retryDelay: 100,
					});
				}
			}
		});
	});

	describe("what an orchestration costs", () => {
		const usage = (inputTokens: number, outputTokens: number) => ({
			inputTokens,
			outputTokens,
			modelCalls: 1,
			model: "claude-sonnet-4-5",
		});

		it("adds up the orchestrator and every step, and counts the check-ins", async () => {
			const root = await mkdtemp(
				join(tmpdir(), "hitchquill-orchestration-cost-"),
			);
			const out: Array<Record<string, any>> = [];
			const server = new AgentServer(
				new DeterministicFakeProvider(),
				(message) => out.push(message as Record<string, any>),
				new SessionStore(join(root, "sessions.json")),
				{ workspaceRoot: root },
			);
			try {
				const sessions = Reflect.get(server, "sessions") as SessionStore;
				const parent = await sessions.create({
					title: "parent",
					contextMetadata: { orchestrationParent: true },
				});
				const child = await sessions.create({
					title: "W1 storage",
					parentSessionId: parent.id,
					contextMetadata: { orchestrationChild: true },
				});
				const note = { model: "m", mode: "agent" as const, criteria: [] };
				for (const [session, run, tokens] of [
					[parent, "p-run", usage(200_000, 1_000)],
					[child, "c-run", usage(50_000, 2_000)],
				] as const) {
					await sessions.beginRun(session.id, run, "work", {
						...note,
						contextMetadata: session.contextMetadata,
						messageId: run,
					});
					await sessions.recordRunUsage(session.id, run, tokens);
				}
				for (let index = 0; index < 3; index++)
					await sessions.addMessage(parent.id, {
						role: "user",
						content: `Automatic check-in on your child chats. Review them. ${index}`,
					});
				await server.receive({
					jsonrpc: "2.0",
					id: 7,
					method: "orchestration/cost",
					params: { sessionId: parent.id },
				});
				const reply = out.find((message) => message.id === 7);
				expect(reply?.error).toBeUndefined();
				const result = reply?.result;
				expect(result.checkIns).toBe(3);
				expect(result.parent.spentUsd).toBeGreaterThan(0);
				expect(result.children).toHaveLength(1);
				expect(result.children[0]).toMatchObject({
					id: child.id,
					title: "W1 storage",
				});
				expect(result.children[0].cost.spentUsd).toBeGreaterThan(0);
				// The total is the orchestrator plus the steps, and the orchestrator's
				// 200k tokens of input cost more than the step's 50k.
				expect(result.total.spentUsd).toBeCloseTo(
					result.parent.spentUsd + result.children[0].cost.spentUsd,
					3,
				);
				expect(result.parent.spentUsd).toBeGreaterThan(
					result.children[0].cost.spentUsd,
				);
				// A step still working counts what it has spent so far, not the total
				// saved when its run began.
				const before = result.children[0].cost.spentUsd;
				(
					server as unknown as { liveRunUsage: Map<string, unknown> }
				).liveRunUsage.set("c-run", {
					sessionId: child.id,
					usage: usage(500_000, 5_000),
				});
				await server.receive({
					jsonrpc: "2.0",
					id: 9,
					method: "orchestration/cost",
					params: { sessionId: parent.id },
				});
				const live = out.find((message) => message.id === 9)?.result;
				expect(live.children[0].cost.spentUsd).toBeGreaterThan(before * 5);
				expect(live.total.spentUsd).toBeGreaterThan(result.total.spentUsd);
				// The orchestrator's own chat says what the whole orchestration has
				// cost, so its cost popover is not just the orchestrator's part.
				const costFor = Reflect.get(server, "chatCostFor") as (params: {
					sessionId: string;
				}) => Promise<Record<string, number | undefined>>;
				Reflect.get(server, "orchestrationSpendAt").clear();
				const chatCost = await costFor.call(server, { sessionId: parent.id });
				expect(chatCost.orchestrationUsd).toBeCloseTo(live.total.spentUsd, 3);
				expect(chatCost.orchestrationSteps).toBe(1);
				expect(chatCost.orchestrationStepsUsd).toBeCloseTo(
					live.children[0].cost.spentUsd,
					3,
				);
				// The chat the orchestration was started from says the same, once the
				// orchestration is linked to it (as it is when it starts, or when its
				// tab first asks for its cost).
				const origin = await sessions.create({ title: "origin" });
				await sessions.mergeContextMetadata(parent.id, {
					orchestrationOrigin: { sessionId: origin.id },
				});
				const linkedParent = await sessions.get(parent.id);
				const link = Reflect.get(server, "linkOrchestrationToOrigin") as (
					session: unknown,
				) => Promise<void>;
				await link.call(server, linkedParent);
				await link.call(server, linkedParent);
				expect(
					(await sessions.get(origin.id))?.contextMetadata
						?.orchestrationsStarted,
				).toEqual([parent.id]);
				Reflect.get(server, "orchestrationSpendAt").clear();
				const originCost = await costFor.call(server, {
					sessionId: origin.id,
				});
				expect(originCost.orchestrationUsd).toBeCloseTo(live.total.spentUsd, 3);
				expect(originCost.orchestrationSteps).toBe(1);
				// Another chat has no such line.
				const other = await sessions.create({ title: "other" });
				expect(
					(await costFor.call(server, { sessionId: other.id }))
						.orchestrationUsd,
				).toBeUndefined();
				// Only an orchestrator has a cost to report.
				const plain = await sessions.create({ title: "plain" });
				await server.receive({
					jsonrpc: "2.0",
					id: 8,
					method: "orchestration/cost",
					params: { sessionId: plain.id },
				});
				expect(out.find((message) => message.id === 8)?.error).toBeDefined();
			} finally {
				await server.shutdown();
				await rm(root, {
					recursive: true,
					force: true,
					maxRetries: 10,
					retryDelay: 100,
				});
			}
		});
	});
});
