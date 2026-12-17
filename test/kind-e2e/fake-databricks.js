// A fake Databricks serving endpoint. The conversation decides what it does:
//   SCENARIO_WRITE  -> asks the agent to write a file, then says done
//   SCENARIO_SLOW   -> answers after 120s (time to cancel or kill the pod)
//   SCENARIO_RUNCMD -> asks the agent to run `echo hello-from-the-pod`
//   SCENARIO_LOOP   -> asks for a command on every turn, forever (to run a
//                      task into its token budget)
//   SCENARIO_MCP_READ  -> calls the MCP tool get_status on the server "fake-mcp"
//   SCENARIO_MCP_WRITE -> calls the MCP tool create_ticket there
//   a request to name the git branch -> answers as a model that has read a
//      memory with the Acme rule would: jdoe-<TICKET>-Fix-the-flaky-test when the
//      task mentions PROJ-1234, else "default". It never acts on the task
//      text it is shown, whatever scenario word that holds.
//   anything else   -> a short plain answer
//
// It also signs in like Databricks: POST /oidc/v1/token with a refresh token
// returns an access token and a NEW refresh token, and revokes the one used
// (as Databricks does). Refresh tokens starting "seed-" are the first of a
// chain. Model calls need an access token it issued, when SIGN_IN_REQUIRED.
const https = require("https");
const fs = require("fs");
const seenTools = new Set();
const liveRefresh = new Set();
const revoked = new Set();
const accessTokens = new Set();
let issued = 0;
const USAGE = { prompt_tokens: 100, completion_tokens: 10 };
function text(body) {
	return JSON.stringify(body.messages || body.input || "");
}
function pickTool(body, pattern, avoid) {
	for (const t of body.tools || []) {
		const name = t?.function?.name || t?.name;
		if (name && pattern.test(name) && !(avoid && avoid.test(name))) return name;
	}
}
const server = https.createServer(
	{
		key: fs.readFileSync("/certs/srv.key"),
		cert: fs.readFileSync("/certs/srv.crt"),
	},
	(req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", async () => {
			const url = req.url.split("?")[0];
			res.setHeader("content-type", "application/json");
			if (req.method === "POST" && url === "/oidc/v1/token") {
				const form = new URLSearchParams(Buffer.concat(chunks).toString());
				if (form.get("grant_type") === "authorization_code") {
					// A browser sign-in: the start of a new chain.
					issued++;
					const first = `seed-signin-${issued}`;
					console.log(`TOKEN signed in -> ${first}`);
					return res.end(
						JSON.stringify({
							access_token: `acc-signin-${issued}`,
							refresh_token: first,
							expires_in: 3600,
						}),
					);
				}
				const refresh = form.get("refresh_token") || "";
				const usable =
					form.get("grant_type") === "refresh_token" &&
					!revoked.has(refresh) &&
					(refresh.startsWith("seed-") || liveRefresh.has(refresh));
				if (!usable) {
					console.log(`TOKEN refused ${refresh.slice(0, 12)}`);
					res.statusCode = 400;
					return res.end(JSON.stringify({ error: "invalid_grant" }));
				}
				revoked.add(refresh);
				liveRefresh.delete(refresh);
				issued++;
				const next = `rot-${issued}`;
				liveRefresh.add(next);
				const access = `acc-${issued}`;
				accessTokens.add(access);
				console.log(`TOKEN renewed ${refresh.slice(0, 12)} -> ${next}`);
				return res.end(
					JSON.stringify({
						access_token: access,
						refresh_token: next,
						expires_in: 3600,
						token_type: "Bearer",
					}),
				);
			}
			if (process.env.SIGN_IN_REQUIRED === "true") {
				const bearer = (req.headers.authorization || "").replace(
					/^Bearer /,
					"",
				);
				if (!accessTokens.has(bearer)) {
					console.log(`AUTH refused ${bearer.slice(0, 12)}`);
					res.statusCode = 401;
					return res.end(JSON.stringify({ error: "unauthorized" }));
				}
			}
			if (req.method === "GET" && url === "/api/2.0/serving-endpoints") {
				console.log("GET list");
				return res.end(
					JSON.stringify({
						endpoints: [
							{
								name: "databricks-fake-model",
								task: "llm/v1/chat",
								state: { ready: "READY" },
								tags: [],
							},
						],
					}),
				);
			}
			if (req.method === "GET" && url.startsWith("/api/2.0/serving-endpoints/"))
				return res.end(
					JSON.stringify({
						name: "databricks-fake-model",
						task: "llm/v1/chat",
						state: { ready: "READY" },
					}),
				);
			let body = {};
			try {
				body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
			} catch {}
			const all = text(body);
			for (const t of body.tools || []) {
				const n = t?.function?.name || t?.name;
				if (n && !seenTools.has(n)) {
					seenTools.add(n);
					console.log("TOOL " + n);
				}
			}
			const hasToolResult = (body.messages || []).some(
				(m) => m.role === "tool",
			);
			let toolCall;
			if (!hasToolResult && all.includes("SCENARIO_WRITE")) {
				const name = pickTool(body, /write/i, /patch/i);
				if (name)
					toolCall = {
						name,
						args: {
							path: "src/agent-was-here.txt",
							content: "written by the fake model\n",
						},
					};
			}
			for (const [word, tool, args] of [
				["SCENARIO_MCP_READ", "get_status", {}],
				["SCENARIO_MCP_WRITE", "create_ticket", { title: "from the pod" }],
			]) {
				if (!toolCall && !hasToolResult && all.includes(word)) {
					const direct = pickTool(body, /^McpTool$/);
					const via = pickTool(body, /^call_tool$/);
					const mcp = {
						server_id: "fake-mcp",
						name: tool,
						arguments: args,
					};
					if (direct) toolCall = { name: direct, args: mcp };
					else if (via)
						toolCall = { name: via, args: { name: "McpTool", args: mcp } };
				}
			}
			if (hasToolResult) {
				const last = [...(body.messages || [])]
					.reverse()
					.find((m) => m.role === "tool");
				console.log(
					"TOOLRESULT " +
						String(last?.content ?? "")
							.replace(/\s+/g, " ")
							.slice(0, 200),
				);
			}
			if (all.includes("SCENARIO_LOOP")) {
				const name = pickTool(body, /^run$/i);
				if (name)
					toolCall = {
						name,
						args: { command: "sh", args: ["-c", "sleep 1; echo again"] },
					};
			}
			if (
				!toolCall &&
				!hasToolResult &&
				(all.includes("SCENARIO_RUNCMD") || all.includes("SCENARIO_RUNDOTNET"))
			) {
				const name = pickTool(body, /^run$/i);
				const script = all.includes("SCENARIO_RUNDOTNET")
					? "L=$TMPDIR/dotnet.log; : > $L; (cd $TMPDIR && rm -rf app && dotnet new console -o app >> $L 2>&1; echo new-exit=$? >> $L; cd app && dotnet build -nologo -v q >> $L 2>&1; echo build-exit=$? >> $L; ls bin/Debug/net8.0/app.dll >> $L 2>&1; dotnet bin/Debug/net8.0/app.dll >> $L 2>&1; echo run-exit=$? >> $L); tail -25 $L > src/dotnet-build.txt"
					: "echo ran-as-uid-$(id -u) > src/ran-in-pod.txt";
				if (name)
					toolCall = { name, args: { command: "sh", args: ["-c", script] } };
			}
			if (all.includes("SCENARIO_SLOW") && !hasToolResult) {
				console.log("SLOW call, waiting 600s");
				await new Promise((r) => setTimeout(r, 600000));
			}
			console.log(
				`CALL ${url} stream=${Boolean(body.stream)} tools=${(body.tools || []).length} toolResult=${hasToolResult} answer=${toolCall ? "tool:" + toolCall.name : "text"}`,
			);
			const naming = all.includes("Name the git branch for this task");
			if (naming) {
				toolCall = undefined;
				console.log("NAMING asked");
			}
			const message = toolCall
				? {
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call_" + Date.now(),
								type: "function",
								function: {
									name: toolCall.name,
									arguments: JSON.stringify(toolCall.args),
								},
							},
						],
					}
				: {
						role: "assistant",
						content: naming
							? /PROJ-1234/.test(all)
								? "jdoe-PROJ-1234-Fix-the-flaky-test"
								: "default"
							: hasToolResult
								? "All done."
								: "Hello from the fake model.",
					};
			const finish = toolCall ? "tool_calls" : "stop";
			if (body.stream) {
				res.setHeader("content-type", "text/event-stream");
				const send = (o) => res.write("data: " + JSON.stringify(o) + "\n\n");
				if (toolCall)
					send({
						id: "1",
						choices: [
							{
								index: 0,
								delta: {
									role: "assistant",
									tool_calls: [
										{
											index: 0,
											id: message.tool_calls[0].id,
											type: "function",
											function: message.tool_calls[0].function,
										},
									],
								},
							},
						],
					});
				else
					send({
						id: "1",
						choices: [
							{
								index: 0,
								delta: { role: "assistant", content: message.content },
							},
						],
					});
				send({
					id: "1",
					choices: [{ index: 0, delta: {}, finish_reason: finish }],
				});
				send({ id: "1", choices: [], usage: USAGE });
				res.write("data: [DONE]\n\n");
				return res.end();
			}
			res.end(
				JSON.stringify({
					id: "1",
					choices: [{ index: 0, message, finish_reason: finish }],
					usage: USAGE,
				}),
			);
		});
	},
);
server.listen(443, () => console.log("fake databricks listening on 443"));
