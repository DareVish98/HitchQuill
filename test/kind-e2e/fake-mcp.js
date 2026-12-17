// A fake MCP server (streamable HTTP, JSON replies) with two tools:
//   get_status    read-only (annotation and name)
//   create_ticket changes something (annotation says so)
// It only lets a caller in with the header X-Api-Token: mcp-token-for-the-pod, and
// logs every call so a run can show what really reached it.
const https = require("node:https");
const fs = require("node:fs");
const TOKEN = process.env.EXPECTED_MCP_TOKEN || "mcp-token-for-the-pod";
const TOOLS = [
	{
		name: "get_status",
		description: "Reads the status of the build pipeline.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true },
	},
	{
		name: "create_ticket",
		description: "Creates a ticket in the tracker.",
		inputSchema: {
			type: "object",
			properties: { title: { type: "string" } },
		},
		annotations: { readOnlyHint: false, destructiveHint: false },
	},
];
https
	.createServer(
		{
			key: fs.readFileSync("/certs/srv.key"),
			cert: fs.readFileSync("/certs/srv.crt"),
		},
		(req, res) => {
			const chunks = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				const auth = req.headers["x-api-token"] === TOKEN ? "ok" : "none";
				let message = {};
				try {
					message = JSON.parse(Buffer.concat(chunks).toString() || "{}");
				} catch {}
				const tool = message.params?.name ? ` tool=${message.params.name}` : "";
				console.log(
					`MCP ${req.method} ${message.method ?? "-"}${tool} auth=${auth}`,
				);
				if (auth !== "ok") {
					res.statusCode = 401;
					return res.end(JSON.stringify({ error: "unauthorized" }));
				}
				if (req.method !== "POST") {
					res.statusCode = 405;
					return res.end();
				}
				const reply = (result) => {
					res.setHeader("content-type", "application/json");
					res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
				};
				switch (message.method) {
					case "initialize":
						res.setHeader("mcp-session-id", "fake-session");
						return reply({
							protocolVersion: "2025-06-18",
							capabilities: { tools: {} },
							serverInfo: { name: "fake-mcp", version: "1.0.0" },
						});
					case "tools/list":
						return reply({ tools: TOOLS });
					case "tools/call":
						return reply({
							content: [
								{
									type: "text",
									text:
										message.params.name === "get_status"
											? "pipeline 42 is green"
											: `created ticket: ${message.params.arguments?.title ?? ""}`,
								},
							],
						});
					default:
						// Notifications and anything else: accepted, nothing to say.
						res.statusCode = message.id === undefined ? 202 : 200;
						return message.id === undefined ? res.end() : reply({});
				}
			});
		},
	)
	.listen(443, () => console.log("fake mcp listening on 443"));
