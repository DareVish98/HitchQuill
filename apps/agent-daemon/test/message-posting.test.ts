import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	channelNameFrom,
	describeMessagePost,
	isMessagePostingTool,
} from "../src/message-posting.js";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

type Pending = {
	reason: string;
	guarded?: boolean;
	resolve: (o: unknown) => void;
};
type Internals = {
	mcp: unknown;
	approvals: Map<string, Pending>;
	rememberMessagePosting(runId: string, allowed?: boolean): void;
	executeMcpTool(
		params: Record<string, unknown>,
		request: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<string>;
	invokeMcpTool(request: Record<string, unknown>): Promise<unknown>;
};

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-message-posting-"));
	const server = new AgentServer(
		new DeterministicFakeProvider(),
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	) as unknown as Internals;
	const calls: string[] = [];
	const sent: Array<Record<string, unknown>> = [];
	server.mcp = {
		get: () => ({
			callTool: async (name: string, args: Record<string, unknown>) => {
				calls.push(name);
				sent.push(args);
				return { ok: true };
			},
		}),
	};
	const params = (runId: string, permissionMode: string) => ({
		sessionId: "s1",
		runId,
		prompt: "",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode,
	});
	const call = (name: string, args: Record<string, unknown> = {}) => ({
		id: `req-${name}`,
		tool: "mcpTool",
		serverId: "catalog-slack",
		name,
		arguments: args,
	});
	/** Waits until the daemon is asking, then answers. */
	const answer = async (approved: boolean, editedMessage?: string) => {
		for (let i = 0; i < 50 && server.approvals.size === 0; i++)
			await new Promise((resolve) => setTimeout(resolve, 5));
		const [pending] = [...server.approvals.values()];
		if (!pending) throw new Error("the daemon did not ask");
		server.approvals.clear();
		pending.resolve({ approved, sandbox: false, editedMessage });
		return pending;
	};
	return { server, calls, sent, params, call, answer };
}

describe("posting a message needs the person's approval", () => {
	it("knows which tools post, and leaves reads and drafts alone", () => {
		for (const name of [
			"slack_send_message",
			"slack_schedule_message",
			// A comment on a list is read by other people, like a message.
			"slack_add_list_comment",
			"slack_update_list_comment",
		])
			expect(isMessagePostingTool(name)).toBe(true);
		for (const name of [
			"slack_read_channel",
			"slack_read_thread",
			"slack_send_message_draft",
			"slack_add_list_record",
		])
			expect(isMessagePostingTool(name)).toBe(false);
	});

	it("shows where, and the message in a box the person can edit", () => {
		expect(
			describeMessagePost("catalog-slack", "slack_send_message", {
				channel_id: "C123",
				message: "Deploy done",
			}),
		).toEqual({
			reason: "Post to Slack in C123",
			post: { message: "Deploy done", where: "C123" },
		});
		expect(
			describeMessagePost("catalog-slack", "slack_add_list_comment", {
				list_id: "F1",
				record_id: "Rec1",
				comment_text: "Looks good",
			}),
		).toEqual({
			reason: "Comment on a Slack list",
			post: { message: "Looks good" },
		});
		// A channel name found by a lookup is shown beside the id.
		expect(
			describeMessagePost(
				"catalog-slack",
				"slack_send_message",
				{ channel_id: "C0C715H1R9A", message: "hi" },
				"dev-ai-assistant-ux",
			).post?.where,
		).toBe("#dev-ai-assistant-ux (C0C715H1R9A)");
		expect(channelNameFrom('{"channel":{"name":"dev-ai-assistant-ux"}}')).toBe(
			"dev-ai-assistant-ux",
		);
		// MCP content wraps the JSON in a text part; plain text names it too.
		const wrapped = {
			content: [{ type: "text", text: '{"channel":{"name":"beacon-dev"}}' }],
		};
		expect(channelNameFrom(wrapped)).toBe("beacon-dev");
		expect(
			channelNameFrom({
				content: [
					{ type: "text", text: "Messages in #infra-alerts:\n- a: hi" },
				],
			}),
		).toBe("infra-alerts");
		expect(channelNameFrom("Channel: C03SR3VGUHW")).toBeUndefined();
		// A tool whose arguments are not recognised is shown as it is.
		const odd = describeMessagePost("catalog-slack", "slack_send_message", {
			odd_field: "x",
		});
		expect(odd.post).toBeUndefined();
		expect(odd.reason).toContain('{"odd_field":"x"}');
	});

	for (const mode of ["review", "unrestricted", "bypass"])
		it(`asks before sending in ${mode} mode, and sends once approved`, async () => {
			const { server, calls, params, call, answer } = await setup();
			const run = server.executeMcpTool(
				params("run-1", mode),
				call("slack_send_message", { channel_id: "C1", message: "hi" }),
				new AbortController().signal,
			);
			const pending = await answer(true);
			expect(pending.guarded).toBe(true);
			expect(pending.reason).toContain("Post to Slack in C1");
			expect(pending.post).toEqual({ message: "hi", where: "C1" });
			await run;
			expect(calls).toEqual(["slack_send_message"]);
		});

	it("sends the person's own wording when they edit the message", async () => {
		const { server, sent, params, call, answer } = await setup();
		const run = server.executeMcpTool(
			params("run-7", "unrestricted"),
			call("slack_send_message", { channel_id: "C1", message: "draft" }),
			new AbortController().signal,
		);
		await answer(true, "final wording");
		const result = JSON.parse(await run);
		expect(sent).toEqual([{ channel_id: "C1", message: "final wording" }]);
		// The model is told, so it does not report its own wording.
		expect(result.postedMessage).toBe("final wording");
		expect(result.note).toMatch(/edited the message/);
	});

	it("sends the agent's text untouched when the box was left alone or emptied", async () => {
		const { server, sent, params, call, answer } = await setup();
		for (const edited of [undefined, "draft", "   "]) {
			const run = server.executeMcpTool(
				params("run-8", "review"),
				call("slack_send_message", { channel_id: "C1", message: "draft" }),
				new AbortController().signal,
			);
			await answer(true, edited);
			expect(JSON.parse(await run)).toEqual({ ok: true });
		}
		expect(sent.map((args) => args.message)).toEqual([
			"draft",
			"draft",
			"draft",
		]);
	});

	it("sends nothing when the person says no", async () => {
		const { server, calls, params, call, answer } = await setup();
		const run = server.executeMcpTool(
			params("run-2", "bypass"),
			call("slack_schedule_message", { channel_id: "C1", message: "later" }),
			new AbortController().signal,
		);
		const settled = expect(run).rejects.toThrow(/not approved/);
		await answer(false);
		await settled;
		expect(calls).toEqual([]);
	});

	it("does not ask for reading", async () => {
		const { server, calls, params, call } = await setup();
		await server.executeMcpTool(
			params("run-3", "review"),
			call("slack_read_channel", { channel_id: "C1" }),
			new AbortController().signal,
		);
		expect(server.approvals.size).toBe(0);
		expect(calls).toEqual(["slack_read_channel"]);
	});

	it("lets a scheduled task the owner approved post without asking", async () => {
		const { server, calls, params, call } = await setup();
		server.rememberMessagePosting("run-4", true);
		await server.executeMcpTool(
			params("run-4", "review"),
			call("slack_send_message", { channel_id: "C1", message: "report" }),
			new AbortController().signal,
		);
		await server.executeMcpTool(
			params("run-4", "review"),
			call("slack_send_message", { channel_id: "C2", message: "report 2" }),
			new AbortController().signal,
		);
		expect(server.approvals.size).toBe(0);
		expect(calls).toEqual(["slack_send_message", "slack_send_message"]);
	});

	it("does not carry one run's approval to another", async () => {
		const { server, calls, params, call, answer } = await setup();
		server.rememberMessagePosting("run-5", true);
		const run = server.executeMcpTool(
			params("run-6", "review"),
			call("slack_send_message", { channel_id: "C1", message: "hi" }),
			new AbortController().signal,
		);
		await answer(true);
		await run;
		expect(calls).toEqual(["slack_send_message"]);
	});

	it("refuses to post outside a chat, where nobody can approve", async () => {
		const { server, calls, call } = await setup();
		await expect(
			server.invokeMcpTool(call("slack_send_message", { message: "hi" })),
		).rejects.toThrow(/only runs from a chat/);
		expect(calls).toEqual([]);
	});
});
