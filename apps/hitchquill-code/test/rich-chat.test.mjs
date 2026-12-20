import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
	canvasCardForPath,
	clarificationChoiceLabel,
	contextBudgetLabel,
	contextLabels,
	contextTitle,
	conversationMetadata,
	DESCRIBE_RUN_USAGE,
	escapeHtml,
	formatTokenUsage,
	groupContextManifest,
	highlightCode,
	isChatMode,
	renderMarkdown,
	renderMcpResponse,
	transcriptMatches,
} from "../extension/media/chat-ui.mjs";

test("only the first recommended clarification choice is tagged", () => {
	assert.equal(
		clarificationChoiceLabel("YAML", 0, "YAML"),
		"YAML (Recommended)",
	);
	assert.equal(clarificationChoiceLabel("JSON", 1, "YAML"), "JSON");
	assert.equal(clarificationChoiceLabel("JSON", 0, "YAML"), "JSON");
	assert.equal(
		clarificationChoiceLabel("YAML (recommended).", 0, "YAML (recommended)."),
		"YAML (recommended).",
	);
	assert.equal(
		clarificationChoiceLabel("YAML (Recommended)", 0, "YAML (Recommended)"),
		"YAML (Recommended)",
	);
});

test("clarification cards retain the question and choices after an answer", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const request = chat.slice(
		chat.indexOf("function clarificationRequest("),
		chat.indexOf("function clarificationAnswer("),
	);
	const answer = chat.slice(
		chat.indexOf("function clarificationAnswer("),
		chat.indexOf("function expireClarifications("),
	);
	assert.match(request, /actions\.classList\.add\("clarification-options"\)/);
	assert.match(
		request,
		/suppressedToolRequestIds\.add\(eventKey\(event\.requestId\)\)/,
	);
	assert.match(answer, /clarification-selected/);
	assert.match(answer, /clarification-custom-answer/);
	assert.doesNotMatch(answer, /record\.content\.replaceChildren\(/);
});

test("sub-agent reports render as results rather than queued user messages", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const css = await readFile(
		new URL("../extension/media/chat.css", import.meta.url),
		"utf8",
	);
	assert.match(
		chat,
		/event\.type === "task_report"[\s\S]*?addMessage\(event\.text, "task-report"/,
	);
	assert.match(
		chat,
		/data\.metadata\?\.taskReport[\s\S]*?addMessage\(data\.text, "task-report"/,
	);
	assert.match(css, /\.message\.task-report/);
});

test("concurrent chat runs keep separate streams and a background Stop control", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(chat, /const runRenderStates = new Map\(\)/);
	assert.match(chat, /useRunRenderState\(runId\)/);
	assert.match(chat, /toolCards\.set\(eventKey\(request\.id\), record\)/);
	assert.match(chat, /backgroundRunIds\.add\(activeRunId\)/);
	assert.match(
		chat,
		/const canStop = isRunning \|\| backgroundRunIds\.size > 0/,
	);
	assert.match(
		chat,
		/if \(runId && !key\.startsWith\(`\$\{runId\}:`\)\) continue/,
	);
});

test("restored ask-user calls do not repeat the answered question as a tool result", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const restoredCall = chat.slice(
		chat.indexOf("function addPersistedToolCall("),
		chat.indexOf("function addPersistedTool("),
	);
	assert.match(restoredCall, /request\.tool === "askUser"/);
	assert.match(restoredCall, /suppressedToolRequestIds\.add\(request\.id\)/);
	const liveCall = chat.slice(
		chat.indexOf("function requestTool("),
		chat.indexOf("function appendChatProcessOutput("),
	);
	assert.match(liveCall, /request\.tool === "askUser"/);
});

test("Markdown rendering escapes HTML and highlights fenced code", () => {
	const rendered = renderMarkdown(
		'# Safe\n<script>alert("x")</script>\n```ts\nconst value = "<img src=x onerror=alert(1)>";\n```',
	);

	assert.match(rendered, /<h1>Safe<\/h1>/);
	assert.doesNotMatch(rendered, /<script>|<img /);
	assert.match(
		rendered,
		/&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/,
	);
	assert.match(rendered, /class="tok-keyword">const<\/span>/);
	assert.match(rendered, /&lt;img src=x onerror=alert\(1\)&gt;/);
	assert.match(rendered, /class="code-copy"/);
});

test("MCP responses render Markdown and code according to file metadata", () => {
	const markdown = renderMcpResponse(
		JSON.stringify({
			content: [
				{
					type: "text",
					text: "# Guide\n\nUse **HitchQuill**.",
					mimeType: "text/markdown",
				},
			],
		}),
	);
	assert.match(markdown, /<h1>Guide<\/h1>/);
	assert.match(markdown, /<strong>HitchQuill<\/strong>/);

	const code = renderMcpResponse(
		JSON.stringify({
			content: [
				{
					type: "text",
					text: 'const value = "<script>";',
					path: "src/example.ts",
				},
			],
		}),
	);
	assert.match(code, /class="mcp-code-block"/);
	assert.match(code, /class="tok-keyword">const<\/span>/);
	assert.doesNotMatch(code, /<script>/);
	assert.match(code, /&lt;script&gt;/);
});

test("MCP Sourcegraph search snippets retain paths, line numbers, and code formatting", () => {
	const rendered = renderMcpResponse(
		JSON.stringify({
			content: [
				{
					type: "text",
					text: "# gitlab.example/team/repo – src/example.ts\n148: const value: string = 'ok';\n149:\n",
				},
			],
		}),
	);
	assert.match(rendered, /class="mcp-file-title"/);
	assert.match(rendered, /src\/example\.ts/);
	assert.match(rendered, /class="mcp-line-number">148<\/span>/);
	assert.match(rendered, /class="tok-keyword">const<\/span>/);
	assert.match(rendered, /class="mcp-line-number">149<\/span>/);
});

test("MCP resource metadata and error content keep safe rendering", () => {
	const resource = renderMcpResponse(
		JSON.stringify({
			content: [
				{
					type: "resource",
					resource: {
						uri: "file:///guide.md",
						mimeType: "text/markdown",
						text: "## Setup",
					},
				},
			],
		}),
	);
	assert.match(resource, /<h2>Setup<\/h2>/);
	const error = renderMcpResponse(
		JSON.stringify({
			isError: true,
			content: [{ type: "text", text: "<script>failed</script>" }],
		}),
		{ path: "src/example.ts" },
	);
	assert.match(error, /&lt;script&gt;failed&lt;\/script&gt;/);
	assert.doesNotMatch(error, /class="mcp-code-block"/);
});

test("streaming an unfinished fence remains safe code", () => {
	const rendered = renderMarkdown("Result:\n```js\nreturn userInput < limit");

	assert.match(rendered, /class="tok-keyword">return<\/span>/);
	assert.match(rendered, /userInput &lt; limit/);
	assert.doesNotMatch(rendered, /userInput < limit/);
});

test("a partial streamed reply renders numbered and bulleted Markdown", () => {
	const rendered = renderMarkdown("2. Repositories\n- Beacon\n- NOVA");
	assert.match(rendered, /<ol start="2"><li>Repositories<\/li><\/ol>/);
	assert.match(rendered, /<ul><li>Beacon<\/li><li>NOVA<\/li><\/ul>/);
});

test("the paced response renders its visible Markdown before the stream ends", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const start = chat.indexOf("const TYPEWRITER_CHARS_PER_SECOND");
	const end = chat.indexOf("function runTypewriter(", start);
	assert.ok(start >= 0 && end > start);
	const advanceReveal = runInNewContext(
		`${chat.slice(start, end)}\nadvanceReveal`,
		{
			renderMarkdown,
			stickToBottom: true,
			nearViewport: () => true,
			dropMadeCanvasDuplicates: () => {},
		},
	);
	const content = { innerHTML: "", textContent: "" };
	const reveal = {
		kind: "assistant",
		content,
		text: "# Heading\nA **bold** statement continues for a while.",
		revealedLength: 10,
		lastFrameAt: 0,
	};
	assert.equal(advanceReveal(reveal, 0), false);
	assert.match(content.innerHTML, /<h1>Heading<\/h1>/);
	assert.equal(content.textContent, "");
	const firstRender = content.innerHTML;
	advanceReveal(reveal, 20);
	assert.equal(
		content.innerHTML,
		firstRender,
		"short intervals do not reparse Markdown",
	);
	advanceReveal(reveal, 120);
	assert.match(content.innerHTML, /<strong>bold<\/strong>/);
	assert.ok(reveal.revealedLength < reveal.text.length);
});

test("an open streamed fence keeps one visible code panel until it closes", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const start = chat.indexOf("const TYPEWRITER_CHARS_PER_SECOND");
	const end = chat.indexOf("function runTypewriter(", start);
	const renderRevealMarkdown = runInNewContext(
		`${chat.slice(start, end)}\nrenderRevealMarkdown`,
		{ renderMarkdown, highlightCode, dropMadeCanvasDuplicates: () => {} },
	);
	const code = { isConnected: true, innerHTML: "" };
	const language = { textContent: "" };
	const content = {
		rewrites: 0,
		html: "",
		set innerHTML(value) {
			this.html = value;
			this.rewrites++;
		},
		get innerHTML() {
			return this.html;
		},
		querySelector(selector) {
			return selector === ".code-block code" ? code : language;
		},
	};
	const reveal = {
		kind: "assistant",
		content,
		text: "```text\n- first line",
		revealedLength: 3,
	};
	renderRevealMarkdown(reveal, 0, true);
	assert.match(content.innerHTML, /class="code-block"/);
	assert.equal(content.rewrites, 1);
	reveal.revealedLength = reveal.text.length;
	renderRevealMarkdown(reveal, 100, true);
	assert.equal(
		content.rewrites,
		1,
		"the open panel stays mounted while code streams",
	);
	assert.match(code.innerHTML, /- first line/);
	reveal.text += "\n```";
	reveal.revealedLength = reveal.text.length;
	renderRevealMarkdown(reveal, 200, true);
	assert.equal(
		content.rewrites,
		2,
		"the completed block receives final Markdown",
	);
});

test("streaming renders every supported Markdown block before the reply finishes", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const start = chat.indexOf("const TYPEWRITER_CHARS_PER_SECOND");
	const end = chat.indexOf("function runTypewriter(", start);
	const renderRevealMarkdown = runInNewContext(
		`${chat.slice(start, end)}\nrenderRevealMarkdown`,
		{ renderMarkdown, highlightCode, dropMadeCanvasDuplicates: () => {} },
	);
	for (const [prefix, expected] of [
		["# Heading\n", /<h1>Heading<\/h1>/],
		["- One\n- Two\n", /<ul><li>One<\/li><li>Two<\/li><\/ul>/],
		["2. Step two\n", /<ol start="2"><li>Step two<\/li><\/ol>/],
		["| Name | Value |\n|---|---|\n| A | 1 |\n", /<table>.*<td>A<\/td>/],
		["A **bold** phrase\n", /<strong>bold<\/strong>/],
		["```text\n- raw code\n", /class="code-block".*<code>- raw code/],
	]) {
		const content = { innerHTML: "", querySelector: () => null };
		const reveal = {
			kind: "assistant",
			content,
			text: `${prefix}More response still arriving`,
			revealedLength: prefix.length,
		};
		renderRevealMarkdown(reveal, 0, true);
		assert.match(content.innerHTML, expected, prefix);
		assert.equal(reveal.revealedLength < reveal.text.length, true);
	}
});

test("a drafted follow-up keeps Stop available alongside Send", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const start = chat.indexOf("function setRunningUI(");
	const end = chat.indexOf("function setBanner(", start);
	assert.ok(start >= 0 && end > start);
	const send = {
		hidden: false,
		disabled: false,
		setAttribute() {},
		classList: { toggle() {} },
	};
	const cancel = { hidden: false, disabled: false };
	const sendLabel = { hidden: true, textContent: "" };
	const { limitPlaceholder } = await import("../extension/media/budget-ui.mjs");
	const state = {
		// The usage limit: the text box explains a refused run only at the limit.
		budgetStatus: null,
		limitPlaceholder,
		mode: { value: "Agent" },
		sendLabel,
		sendWord: () => "Send",
		sendKeyHint: () => "↵ Send · Ctrl+↵ Queue for after this turn",
		prompt: { value: "" },
		pendingImageCount: 0,
		connectionState: "connected",
		composerSettingsReady: true,
		backgroundRunIds: new Set(),
		send,
		cancel,
		IS_MAC: false,
		chatCapabilities: { midTurnSteering: true },
		renderPlanPanel() {},
		stopState: "idle",
		setStopState() {},
		nextPromptText: "",
	};
	const setRunningUI = runInNewContext(
		`${chat.slice(start, end)}\nsetRunningUI`,
		state,
	);
	setRunningUI(true);
	assert.equal(send.hidden, true);
	assert.equal(cancel.hidden, false);
	state.prompt.value = "Follow up";
	setRunningUI(true);
	assert.equal(send.hidden, false);
	assert.equal(cancel.hidden, false);
	// While it works, Send names what it does; its title lists the two keys.
	assert.equal(sendLabel.hidden, false);
	assert.match(send.title, /Queue for after this turn/);
	assert.equal(sendLabel.textContent, "Send");
	assert.equal(state.prompt.placeholder, "Add to this run…");
	setRunningUI(false);
	assert.equal(sendLabel.hidden, true);
	state.prompt.value = "";
	state.pendingImageCount = 1;
	setRunningUI(true);
	assert.equal(send.hidden, false);
	assert.equal(cancel.hidden, false);
	// An idle, empty composer shows the suggested next message as its
	// placeholder; a draft, or a run in progress, shows the usual text.
	state.pendingImageCount = 0;
	state.nextPromptText = "Retarget !245 to master";
	setRunningUI(false);
	assert.equal(state.prompt.placeholder, "Retarget !245 to master");
	setRunningUI(true);
	assert.equal(state.prompt.placeholder, "Add to this run…");
	state.prompt.value = "Something else";
	setRunningUI(false);
	assert.equal(
		state.prompt.placeholder,
		"Ask HitchQuill to change, explain, or investigate…",
	);
	// At the usage limit an idle text box says why a run will not start; while
	// a run is going it keeps its usual text, and below the limit nothing changes.
	state.prompt.value = "";
	state.nextPromptText = "";
	state.budgetStatus = {
		enabled: true,
		level: 100,
		showRequestAction: true,
		periodStart: "2026-11-01T00:00:00.000Z",
		resetsAt: "2026-12-01T00:00:00.000Z",
	};
	setRunningUI(false);
	assert.equal(
		state.prompt.placeholder,
		"Usage limit reached. Request more or wait for Dec 1.",
	);
	setRunningUI(true);
	assert.equal(state.prompt.placeholder, "Add to this run…");
	state.budgetStatus = { ...state.budgetStatus, level: 95 };
	setRunningUI(false);
	assert.equal(
		state.prompt.placeholder,
		"Ask HitchQuill to change, explain, or investigate…",
	);
});

test("the composer submits an image without requiring textbox content", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const start = chat.indexOf(
		"function submit(delivery, failuresConfirmed = false) {",
	);
	const end = chat.indexOf("function renderAttachments(", start);
	assert.ok(start >= 0 && end > start);
	const sent = [];
	const state = {
		composerSettingsReady: true,
		connectionState: "connected",
		closeSuggest() {},
		prompt: { value: "" },
		pendingImageCount: 1,
		pendingPastedTextCount: 0,
		attachmentFailures: [],
		modeSuggestionDismissed: false,
		detectSuggestedMode: () => null,
		mode: { value: "Agent" },
		running: false,
		runSlashCommand: () => false,
		// Local chats send the text as typed (a cloud one starts with /cloud).
		withWhere: (text) => text,
		sendPrompt: (...args) => sent.push(args),
	};
	const submit = runInNewContext(`${chat.slice(start, end)}\nsubmit`, state);
	submit();
	assert.deepEqual(sent[0], ["", "Agent", undefined]);
	state.pendingImageCount = 0;
	state.pendingPastedTextCount = 0;
	state.attachmentFailures = [];
	submit();
	assert.equal(sent.length, 1);
	// A "Pasted text" chip is enough to send, like an image.
	state.pendingPastedTextCount = 1;
	submit();
	assert.equal(sent.length, 2);
	// A failed chip asks first; "Send without" dismisses it and sends.
	const banners = [];
	const posted = [];
	state.showActionBanner = (text, buttons) => banners.push({ text, buttons });
	state.vscode = { postMessage: (message) => posted.push(message) };
	state.prompt = { value: "explain", focus() {} };
	state.attachmentFailures = [
		{ id: "f1", label: "notes.md", reason: "Outside this workspace" },
	];
	submit();
	assert.equal(sent.length, 2, "nothing is sent before the user decides");
	assert.equal(
		banners[0].text,
		"1 attachment isn't attached (notes.md). Send without it?",
	);
	const plain = (value) => JSON.parse(JSON.stringify(value));
	assert.deepEqual(plain(banners[0].buttons.map((button) => button.label)), [
		"Send without",
		"Cancel",
	]);
	banners[0].buttons[0].onClick();
	assert.deepEqual(plain(posted), [
		{ type: "dismissAttachmentFailure", failureId: "f1" },
	]);
	assert.deepEqual(plain(sent[2]), ["explain", "Agent", null]);
});

test("external links use one host-owned navigation path", () => {
	const rendered = renderMarkdown(
		"See [the MR](https://gitlab.example.test/group/project/-/merge_requests/54) or https://example.test/docs.",
	);

	assert.doesNotMatch(rendered, /href="https?:\/\//);
	assert.match(
		rendered,
		/href="#" data-external-link="https:\/\/gitlab\.example\.test\/group\/project\/-\/merge_requests\/54"/,
	);
	assert.match(
		rendered,
		/href="#" data-external-link="https:\/\/example\.test\/docs"/,
	);
});

test("canvas Markdown links open through the HitchQuill canvas command", () => {
	const rendered = renderMarkdown(
		"[Open the contract](hitchquill://canvas/artifacts/assistant-opener-nova-contract.canvas.tsx)",
	);

	assert.match(
		rendered,
		/href="#" data-open-canvas="artifacts\/assistant-opener-nova-contract\.canvas\.tsx"/,
	);
	assert.doesNotMatch(rendered, /hitchquill:\/\/canvas/);
	assert.match(
		renderMarkdown("[Open sibling](hitchquill://canvas/../report.canvas.tsx)"),
		/data-open-canvas="\.\.\/report\.canvas\.tsx"/,
	);
});

test("HTML canvas links and paths open through the HitchQuill canvas command", () => {
	const rendered = renderMarkdown(
		"[Open HTML](artifacts/report.html) or `canvases/dashboard.htm`.",
	);

	assert.match(rendered, /data-open-canvas="artifacts\/report\.html"/);
	assert.match(rendered, /data-open-canvas="canvases\/dashboard\.htm"/);
	assert.match(
		renderMarkdown("[Open local](file:///repo/artifacts/report.html)"),
		/data-open-canvas="file:\/\/\/repo\/artifacts\/report\.html"/,
	);
	assert.match(
		renderMarkdown("[Open outside](../outside/report.html)"),
		/data-open-canvas="\.\.\/outside\/report\.html"/,
	);
	assert.doesNotMatch(
		renderMarkdown("[Website](https://example.test/report.html)"),
		/data-open-canvas/,
	);
});

test("a reply that is only a link to an HTML canvas becomes an Open / Publish card", () => {
	const card = renderMarkdown(
		"[Open canvas](hitchquill://canvas/artifacts/hello-dashboard.html)",
	);
	assert.match(card, /class="artifact-card canvas-card"/);
	// Titled the same way as its row in Made for you.
	assert.match(card, /<h3 class="artifact-title">Hello dashboard<\/h3>/);
	assert.match(card, /data-open-canvas="artifacts\/hello-dashboard\.html"/);
	assert.match(card, /data-publish-canvas="artifacts\/hello-dashboard\.html"/);
	assert.doesNotMatch(card, /hitchquill:\/\/canvas/);

	// A link inside a sentence stays a link, and a React canvas is not published.
	const inline = renderMarkdown(
		"Done: [Open canvas](hitchquill://canvas/artifacts/a.html) is ready.",
	);
	assert.doesNotMatch(inline, /canvas-card/);
	assert.match(inline, /data-open-canvas="artifacts\/a\.html"/);
	assert.doesNotMatch(
		renderMarkdown("[Open](hitchquill://canvas/artifacts/a.canvas.tsx)"),
		/canvas-card/,
	);

	// A file outside the workspace can be opened but not published.
	const outside = renderMarkdown("[Open outside](../outside/report.html)");
	assert.match(outside, /data-open-canvas="\.\.\/outside\/report\.html"/);
	assert.doesNotMatch(outside, /data-publish-canvas/);
});

test("publishing a canvas card swaps it for the published card instead of adding a second", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(
		chat,
		/function artifactCard\(event = \{\}, replaceCard = null, inPlace = false\)/,
	);
	assert.match(
		chat,
		/replaceCard\?\.isConnected\) replaceCard\.replaceWith\(record\.element\)/,
	);
	assert.match(chat, /artifactCard\(data\.artifact, local, true\)/);
	// The card says what Made for you says about whether the file changed.
	assert.match(chat, /data\.type === "artifactStates"/);
	assert.match(chat, /record\.publish\.hidden = !record\.changed/);
});

test("generated local files render as safe host-opened links", () => {
	const rendered = renderMarkdown(
		"Updated `artifacts/openapi.json`, [the YAML](spec/api.yaml), and `scripts/check.sh`.",
	);
	assert.match(rendered, /data-open-file="artifacts\/openapi\.json"/);
	assert.match(rendered, /data-open-file="spec\/api\.yaml"/);
	assert.match(rendered, /data-open-file="scripts\/check\.sh"/);
	assert.match(
		renderMarkdown("[Open outside](../outside/spec.json)"),
		/data-open-file="\.\.\/outside\/spec\.json"/,
	);
});

test("Markdown renders indented fenced code with CRLF line endings", () => {
	const rendered = renderMarkdown(
		"Example:\r\n   ```text\r\nhttp://api.test/graphql\r\n   ```",
	);

	assert.match(rendered, /class="code-block"/);
	assert.match(rendered, /api\.test\/graphql/);
	assert.doesNotMatch(rendered, /```text/);
});

test("Markdown renders deeply indented model fences inside list items", () => {
	const rendered = renderMarkdown(
		'5. Response:\n    ```json\n    {"detail":{"code":"unknown_action_groups"}}\n    ```',
	);

	assert.match(rendered, /class="code-block"/);
	assert.match(rendered, /unknown_action_groups/);
	assert.doesNotMatch(rendered, /```json|<p>\s*```/);
});

test("UI helpers normalize display-only state", () => {
	assert.equal(escapeHtml(`"'&<>`), "&quot;&#39;&amp;&lt;&gt;");
	assert.deepEqual(highlightCode("def run(): # ok", "py").language, "python");
	assert.equal(
		formatTokenUsage({ inputTokens: 1200, outputTokens: 34 }),
		"This turn · 1,200 uncached input · 34 output",
	);
	// Cache reads are included in provider input, but displayed separately.
	assert.equal(
		formatTokenUsage({
			inputTokens: 493988,
			outputTokens: 1491,
			cachedInputTokens: 480000,
			modelCalls: 7,
			calls: [{ inputTokens: 5319, outputTokens: 168 }],
		}),
		"This turn · 7 model calls · 13,988 uncached input · 1,491 output · 480,000 cache read",
	);
	assert.equal(
		formatTokenUsage({
			inputTokens: 100,
			outputTokens: 20,
			cachedInputTokens: 40,
			cacheWriteTokens: 10,
			reasoningTokens: 7,
		}),
		"This turn · 60 uncached input · 20 output · 40 cache read",
	);
	assert.equal(
		formatTokenUsage({
			inputTokens: 6_000_000,
			outputTokens: 30_000,
			modelCalls: 113,
		}),
		"This turn · 113 model calls · 6,000,000 uncached input · 30,000 output",
	);
	assert.equal(
		formatTokenUsage({
			inputTokens: 150_076,
			outputTokens: 210,
			cachedInputTokens: 1_876,
			modelCalls: 1,
		}),
		"This turn · 1 model call · 148,200 uncached input · 210 output · 1,876 cache read",
	);
	assert.match(DESCRIBE_RUN_USAGE, /all model calls/i);
	assert.match(DESCRIBE_RUN_USAGE, /history/i);
	assert.match(DESCRIBE_RUN_USAGE, /not a cumulative token balance/i);
	assert.match(DESCRIBE_RUN_USAGE, /Usage & Spend/i);
	assert.deepEqual(
		contextLabels([{ path: "src/app.ts", reason: "selection" }]),
		[
			{
				id: "",
				path: "src/app.ts",
				reason: "selection",
				kind: "context",
				freshness: "",
				sensitivity: "normal",
				estimatedTokens: 0,
				truncated: false,
				originalEstimatedTokens: 0,
				pinned: false,
			},
		],
	);
	assert.equal(contextLabels([{ metadata: { pinned: true } }])[0].pinned, true);
	assert.equal(isChatMode("Debug"), true);
	assert.equal(isChatMode("Unsafe"), false);
});

test("canonical context metadata is rich without exposing content", () => {
	const attachment = {
		id: "ctx-1",
		kind: "selection",
		label: "Selected code",
		path: "src/private.ts",
		provenance: {
			reason: "client-recent-edit",
			freshness: "2026-07-28T12:00:00.000Z",
		},
		sensitivity: "secret",
		estimatedTokens: 250,
		originalEstimatedTokens: 900,
		truncated: true,
		content: "password=must-not-render",
	};
	const title = contextTitle(attachment);
	assert.match(
		title,
		/selection.*client-recent-edit.*secret.*250 tokens.*900 tokens/,
	);
	assert.doesNotMatch(title, /must-not-render/);
	assert.equal(
		contextBudgetLabel({
			estimatedTokens: 750,
			tokenBudget: 1000,
			omitted: [
				{ reason: "unsafe", estimatedTokens: 80 },
				{ reason: "global-budget", estimatedTokens: 170 },
			],
		}),
		"Attached context: 750 / 1,000 tokens · 2 omitted/redacted (250 tokens)",
	);
});

test("the sent-context list keeps your items visible and folds HitchQuill's background notes", () => {
	const grouped = groupContextManifest([
		{
			path: "hitchquill://worktree-workflow",
			reason: "workspace-policy",
			estimatedTokens: 200,
		},
		{
			path: "hitchquill://memory",
			reason: "user-memory",
			estimatedTokens: 700,
		},
		{
			path: "hitchquill://instructions/.",
			reason: "repository-instructions",
			estimatedTokens: 3000,
		},
		{
			path: "cloud-tasks",
			reason: "Cloud tasks started from this chat",
			source: "cloud-tasks",
			estimatedTokens: 300,
		},
		{
			path: "hitchquill://skills",
			reason: "available-skills",
			estimatedTokens: 450,
		},
		{
			path: "hitchquill://custom-agents",
			reason: "available-custom-agents",
			estimatedTokens: 50,
		},
		{
			path: "mcp://available-tools",
			reason: "mcp-tool-catalog",
			estimatedTokens: 400,
		},
		{ path: "src/a.ts", reason: "selection", estimatedTokens: 120 },
	]);
	assert.deepEqual(
		grouped.shown.map((item) => item.path),
		["hitchquill://memory", "hitchquill://instructions/.", "src/a.ts"],
	);
	assert.equal(grouped.background.length, 5);
	assert.equal(grouped.backgroundTokens, 1400);
	assert.deepEqual(groupContextManifest(), {
		shown: [],
		background: [],
		backgroundTokens: 0,
	});
});

test("durable conversation state helpers search and describe threads", () => {
	assert.deepEqual(
		transcriptMatches(
			[
				{ text: "Explain the cache" },
				{ text: "Tool output <unsafe>" },
				{ text: "Cache invalidated" },
			],
			"CACHE",
		),
		[0, 2],
	);
	assert.deepEqual(transcriptMatches([{ text: "anything" }], "  "), []);
	assert.deepEqual(
		conversationMetadata({
			parentSessionId: "parent",
			sideChat: true,
			mode: "agent",
			model: "coder",
		}),
		["Side chat", "Mode: agent", "Model: coder"],
	);
});

test("chat keeps older messages in place and offers a jump to latest", async () => {
	const [host, client, styles] = await Promise.all([
		readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.css", import.meta.url), "utf8"),
	]);
	assert.match(host, /id="jump-to-latest"[^>]*hidden/);
	assert.match(
		client,
		/if \(!stickToBottom\) \{\s*updateJumpToLatest\(\);\s*return;/,
	);
	assert.match(client, /jumpToLatest\.addEventListener\("click"/);
	assert.match(styles, /\.jump-to-latest\s*\{/);
	assert.match(client, /className = "run-changes-name"/);
	assert.match(
		styles,
		/\.run-changes-file\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\) max-content/s,
	);
});

test("chat keeps plain narration, tinted prompts with images above, and detailed expanded commands", async () => {
	const [client, styles] = await Promise.all([
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.css", import.meta.url), "utf8"),
	]);
	assert.doesNotMatch(styles, /content: "Activity"/);
	assert.doesNotMatch(styles, /\.message\.assistant\s*\{[^}]*border-left:/);
	assert.match(styles, /\.message\.user \.message-images\s*\{\s*order: -1;/);
	assert.match(
		styles,
		/\.message\.user > div:first-child\s*\{[^}]*background: var\(--t-surface-2\);/,
	);
	assert.match(client, /function renderToolCommandAndOutput\(record, output\)/);
	assert.match(client, /MCP · \$\{request\.serverId/);
	assert.match(client, /request\.tool === "mcpTool" \? "mcp-tool-card"/);
	assert.match(client, /event\.choices\?\.includes\("always"\)/);
	assert.match(client, /event\.choices\?\.includes\("sandbox"\)/);
	assert.match(styles, /\.mcp-tool-card/);
	assert.match(
		styles,
		/\.tool-card > \.card-body,\s*\.mcp-tool-card > \.card-body\s*\{\s*max-height: 320px;\s*overflow-y: auto;/,
	);
	assert.match(
		client,
		/renderToolCommandAndOutput\(callRecord, message\.text \|\| ""\)/,
	);
	assert.match(client, /renderToolCommandAndOutput\(record, output\)/);
	assert.match(client, /renderMcpResponse\(output, record\.mcpArguments\)/);
});

test("running command stdin is opt-in and detached from grouped output", async () => {
	const [chat, style] = await Promise.all([
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.css", import.meta.url), "utf8"),
	]);
	const processUi = chat.slice(
		chat.indexOf("function commandTerminal("),
		chat.indexOf("function appendChatProcessOutput("),
	);
	assert.match(processUi, /terminal\.append\(header, commandLine, output\)/);
	assert.match(
		processUi,
		/commandTerminal\(record, output, record\.meta\.textContent/,
	);
	assert.match(processUi, /"process-input-card"/);
	assert.match(processUi, /Send stdin if prompted/);
	assert.match(processUi, /inputCard\.details\.open = false/);
	assert.match(processUi, /send\.disabled = !input\.value/);
	assert.match(processUi, /data: `\$\{input\.value\}\\n`/);
	assert.match(style, /\.chat-process-input:focus-within/);
	assert.match(style, /\.chat-process-prompt/);
});

test("expanded grouped commands use the transcript's vertical scrollbar", async () => {
	const style = await readFile(
		new URL("../extension/media/chat.css", import.meta.url),
		"utf8",
	);
	const group = style.match(/\.tool-group-body\s*\{[^}]*\}/)?.[0];
	const card = style.match(
		/\.tool-group-body > \.tool-card > \.card-body\s*\{[^}]*\}/,
	)?.[0];
	const output = style.match(/\.chat-process-output\s*\{[^}]*\}/)?.[0];
	assert.ok(group);
	assert.ok(card);
	assert.ok(output);
	assert.doesNotMatch(group, /max-height|overflow-y/);
	assert.match(card, /max-height: none;\s*overflow: visible;/);
	assert.doesNotMatch(output, /max-height|overflow-y|overflow: auto/);
});

test("rich chat assets use a strict local CSP", async () => {
	const [host, client] = await Promise.all([
		readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
	]);

	assert.match(host, /default-src 'none'/);
	assert.doesNotMatch(host, /unsafe-inline|unsafe-eval/);
	assert.match(host, /media", "chat\.js"/);
	assert.match(host, /media", "chat\.css"/);
	assert.doesNotMatch(client, /https?:\/\//);
	assert.doesNotMatch(client, /TYPEWRITER_MARKDOWN_UPGRADE_MS/);
	assert.match(
		client,
		/reveal\.content\.innerHTML = renderMarkdown\(visible\)/,
	);
	assert.match(client, /activeReveals\.add\(stream\)/);
	assert.match(client, /url: link\.dataset\.externalLink/);
	assert.match(client, /type: "openFile"/);
	assert.match(host, /executeCommand\("markdown\.showPreview", uri\)/);
	assert.match(host, /executeCommand\("vscode\.open", uri\)/);
	// Context usage moved to the review panel's Details tab.
	assert.match(host, /private observeContextUsage\(value: unknown\)/);
	assert.match(host, /usedTokens: number\(usage\.estimatedInputTokens\)/);
	// The + menu only attaches things: no Plan first or Multitask entries, and
	// no mode branch in what picking an item does.
	assert.doesNotMatch(
		client,
		/ATTACH_MENU_ITEMS[\s\S]{0,400}(Plan first|Multitask)/,
	);
	assert.match(
		client,
		/else if \(kind === "attach"\) \{\s*\/\/ The \+ menu only attaches things\.\s*if \(item\.action\)/,
	);
});

test("package keeps rich chat commands and accessible view contributions", async () => {
	const extension = JSON.parse(
		await readFile(
			new URL("../extension/package.json", import.meta.url),
			"utf8",
		),
	);
	const commands = new Set(
		extension.contributes.commands.map((entry) => entry.command),
	);
	const hitchquillViews = extension.contributes.views.hitchquill;

	assert.ok(
		hitchquillViews.some(
			(view) => view.id === "hitchquill.chat" && view.type === "webview",
		),
	);
	// Usage & Spend lives in Library; the command opens it on the Usage tab.
	assert.ok(commands.has("hitchquill.openUsage"));
	assert.ok(commands.has("hitchquill.openLibrary"));
	assert.ok(commands.has("hitchquill.refreshUsage"));
	assert.ok(!commands.has("hitchquill.configureUsageWarehouse"));
	for (const command of [
		"hitchquill.focus",
		"hitchquill.newChat",
		"hitchquill.cancel",
		"hitchquill.approve",
		"hitchquill.reject",
		"hitchquill.previewDiff",
		"hitchquill.applyDiff",
		"hitchquill.rejectDiff",
		"hitchquill.selectModel",
		"hitchquill.selectSubagentModel",
		"hitchquill.configureSubagentModelWeights",
		"hitchquill.searchSessions",
		"hitchquill.renameSession",
		"hitchquill.deleteSession",
		"hitchquill.forkSession",
		"hitchquill.resumeSession",
		"hitchquill.exportSession",
	]) {
		assert.ok(commands.has(command), `missing ${command}`);
	}
	assert.ok(
		extension.contributes.keybindings.some(
			(binding) =>
				binding.command === "hitchquill.cancel" && binding.key === "escape",
		),
	);
});

test("durable session host uses canonical typed client methods", async () => {
	const [rpc, chat, context, client] = await Promise.all([
		readFile(new URL("../extension/src/rpc.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/context.ts", import.meta.url), "utf8"),
		readFile(
			new URL("../../../packages/client/src/index.ts", import.meta.url),
			"utf8",
		),
	]);
	for (const method of [
		"searchSessions",
		"renameSession",
		"deleteSession",
		"forkSession",
		"resumeSession",
		"exportSession",
	]) {
		assert.match(rpc, new RegExp(`this\\.client\\.${method}\\(`));
	}
	assert.doesNotMatch(
		rpc,
		/rpc\.request\("session\/(cancel|search|rename|delete|fork|resume|export)"/,
	);
	assert.match(chat, /showSaveDialog/);
	assert.match(chat, /message\.toolRequest/);
	assert.match(rpc, /this\.client\.searchContext\(params\)/);
	assert.match(rpc, /this\.client\.resolveContext\(params\)/);
	assert.match(client, /"context\/resolve"/);
	assert.match(context, /includeGitState: true/);
	assert.match(context, /diagnostics/);
	assert.match(context, /recentEdits/);
	for (const mention of [
		"@file",
		"@folder",
		"@symbol",
		"@selection",
		"@terminal",
		"@codebase",
	]) {
		assert.match(chat, new RegExp(mention.replace("@", "\\@")));
	}
});

test("rich chat sends graceful steering and exposes explicit queue controls", async () => {
	const [rpc, host, clientUi] = await Promise.all([
		readFile(new URL("../extension/src/rpc.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
	]);
	assert.match(rpc, /this\.client\.interruptNow\(\s*sessionId,/);
	assert.match(rpc, /listSteeringQueue/);
	assert.doesNotMatch(host, /promptQueue/);
	assert.match(host, /Interrupt now/);
	for (const action of ["editQueued", "removeQueued", "message_started"]) {
		assert.match(clientUi, new RegExp(action));
	}
	// Waiting messages are dimmed bubbles with edit/remove, not a banner with
	// "Stop & send now" and reordering; ↑ in an empty composer edits the last.
	assert.doesNotMatch(clientUi, /Stop & send now|reorderQueued|sendQueuedNow/);
	assert.match(clientUi, /function editLastQueued\(\)/);
	assert.match(clientUi, /showQueuedUserMessage\(event\.messageId\)/);
	const queuedStart = clientUi.match(
		/\} else if \(event\.type === "message_started"\) \{[\s\S]*?showQueuedUserMessage\(event\.messageId\)/,
	)?.[0];
	assert.ok(queuedStart, "queued message start handler is present");
	assert.doesNotMatch(queuedStart, /pendingDone/);
	assert.match(
		queuedStart,
		/finalizeStream\(\);[\s\S]*showQueuedUserMessage\(event\.messageId\)/,
	);
	assert.match(clientUi, /queuedUserMessages\.set\(data\.id/);
	assert.match(host, /const shouldQueue = this\.running;/);
	assert.match(host, /showInTranscript: !shouldQueue/);
	assert.match(clientUi, /if \(queued\.showInTranscript\) continue;/);
	assert.match(
		clientUi,
		/event\.type === "message_queued"[\s\S]*?pending\.showInTranscript = false/,
	);
	assert.doesNotMatch(clientUi, /card\("Queued message"/);
	assert.match(host, /const messageId = item\.requestId;/);
	assert.match(
		host,
		/this\.images\.clear\(\);[\s\S]*?this\.post\(\{\s*type: "pendingUser",\s*id: requestId/,
	);
	assert.match(host, /const images = item\.images;/);
	assert.match(
		host,
		/if \(!this\.activeHarnessId\) \{[\s\S]*?this\.daemon\.listHarnesses/,
	);
	assert.match(host, /this\.effortChecked\.has\(model\)/);
	const queueHandler = clientUi.match(
		/\} else if \(data\.type === "queue"\) \{[\s\S]*?\n\t\} else if \(data\.type === "model"\)/,
	)?.[0];
	assert.ok(queueHandler);
	assert.doesNotMatch(queueHandler, /queuedUserMessages\.set/);
});

test("recovered subagents are terminal and Send now uses a quiet notice", async () => {
	const [host, clientUi, styles] = await Promise.all([
		readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.css", import.meta.url), "utf8"),
	]);
	assert.match(host, /subagentRun\.status === "interrupted"\s*\? "failed"/);
	assert.match(host, /interrupted: subagentRun\.status === "interrupted"/);
	assert.match(host, /this\.post\(\{ type: "daemonDisconnected" \}\)/);
	assert.match(host, /this\.daemon\.cancelSubagent\(message\.taskId\)/);
	assert.match(
		host,
		/type: "taskCancelResult",\s*taskId: message\.taskId,\s*cancelled/,
	);
	assert.match(clientUi, /task\.interrupted\s*\? "Interrupted"\s*:\s*"Failed"/);
	assert.match(clientUi, /event\.cancelled \? "notice" : "error"/);
	assert.match(
		clientUi,
		/Waiting for sub-agents to finish before completing this chat turn\./,
	);
	assert.match(clientUi, /setRunningActivity\("Waiting for sub-agents…"\)/);
	assert.match(clientUi, /data\.type === "taskCancelResult"/);
	assert.match(clientUi, /type: "retryTask"/);
	assert.match(clientUi, /Partial · sub-agent failed/);
	assert.match(host, /this\.daemon\.retryTask\(\{\s*taskId: message\.taskId,/);
	assert.match(styles, /\.message\.notice\s*\{/);
	assert.doesNotMatch(clientUi, /Cancelled by user\./);
});

test("provider retry notices leave a compact transcript marker and clear on recovery", async () => {
	const [chat, styles] = await Promise.all([
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.css", import.meta.url), "utf8"),
	]);
	const source = chat.match(
		/function updateProviderRetryMarker\(message, recovered = false\) \{[\s\S]*?\n\}/,
	)?.[0];
	assert.ok(source);
	const marker = {
		element: { dataset: {}, isConnected: true },
		content: { textContent: "" },
	};
	const states = runInNewContext(
		`let providerRetryMarker; ${source}
		updateProviderRetryMarker("Model provider returned HTTP 500. Retrying (1/5)…");
		const retrying = providerRetryMarker.content.textContent;
		updateProviderRetryMarker("Model provider recovered after 1 retry.", true);
		({ retrying, recovered: providerRetryMarker.content.textContent });`,
		{ addMessage: () => marker },
	);
	assert.equal(states.retrying, "HTTP 500 · retrying 1/5");
	assert.equal(states.recovered, "HTTP 500 · recovered");
	assert.match(chat, /if \(providerRetryNoticeActive\) setBanner\(""\)/);
	assert.match(styles, /\.message\.provider-retry\s*\{/);
});

test("running sub-agent cards reconcile terminal status after the parent finishes", async () => {
	const [host, clientUi, daemon] = await Promise.all([
		readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
		readFile(
			new URL("../../agent-daemon/src/server.ts", import.meta.url),
			"utf8",
		),
	]);
	assert.match(clientUi, /setInterval\(reconcileRunningTasks, 10_000\)/);
	assert.match(clientUi, /failedChildTaskIds\.get\(runId\)\?\.size/);
	assert.match(clientUi, /reconcileRunningTasks\(\)/);
	assert.match(clientUi, /data\.type === "taskReconciliation"/);
	assert.match(
		clientUi,
		/if \(record\?\.terminal && \(task\.type === "started" \|\| task\.type === "progress"\)\)/,
	);
	assert.match(host, /message\.type === "reconcileTasks"/);
	assert.match(host, /this\.daemon\.getTaskStatus\(\{ taskId \}\)/);
	assert.match(
		host,
		/this\.daemon\.getSubagent\(\{\s*runId: task\.subagentRunId/,
	);
	assert.match(daemon, /next\.value\.type === "done"[\s\S]*?break;/);
});

test("completed answers finish after paced reveal and new chats wait for settings", async () => {
	const [host, clientUi] = await Promise.all([
		readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
	]);
	assert.match(clientUi, /stream\.pendingDone =/);
	assert.match(clientUi, /scheduleStreamRender\(\)/);
	assert.match(clientUi, /finishRun\(event\.usage, runId\)/);
	assert.match(
		clientUi,
		/event\.type === "reasoning"[\s\S]*scheduleStreamRender\(\)/,
	);
	assert.match(clientUi, /function releaseDeferredQueuedEvents\(\)/);
	assert.match(
		clientUi,
		/flushStreamRender\(\);\s*stream = undefined;\s*releaseDeferredQueuedEvents\(\)/,
	);
	assert.match(
		clientUi,
		/send\.disabled =\s*connectionState !== "connected" \|\| !composerSettingsReady/,
	);
	assert.match(
		host,
		/Promise\.all\(\[\s*this\.refreshReasoningEffortModels\(\)/,
	);
	// With a model already chosen the composer is ready at once; without one it
	// waits for settings. A submitted message does not wait on discovery again.
	assert.match(
		host,
		/if \(this\.chatModel\(\)\)\s*this\.post\(\{ type: "composerReady" \}\)/,
	);
	const dispatch = host.slice(host.indexOf("private async runPrompt(item:"));
	assert.doesNotMatch(
		dispatch,
		/await Promise\.race\(\[\s*this\.settingsReady/,
	);
	assert.match(host, /capabilityCaches = new WeakMap/);
});

test("diff paths open at changed lines and completed commands keep their expansion", async () => {
	const [host, clientUi] = await Promise.all([
		readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
	]);
	assert.match(clientUi, /firstChange\?\.newLine \|\| firstChange\?\.oldLine/);
	assert.match(clientUi, /type: "openFileChange",\s*path: primaryPath/);
	assert.match(host, /openFileChange\(message\.path, message\.line\)/);
	assert.doesNotMatch(
		clientUi.match(/function updateTool\(event\) \{[\s\S]*?\n\}/)?.[0] ?? "",
		/record\.details\.open = false/,
	);
});

test("a delayed prior answer cannot stop the next queued run", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const source = chat.match(
		/function finishRun\(usage, runId = activeRunId\) \{[\s\S]*?\n\}\n(?=let reasoningCard;)/,
	)?.[0];
	assert.ok(source, "finishRun source is available");
	const calls = [];
	const state = runInNewContext(
		`let running = true; let activeRunId = "next-run"; let deferredQueuedEvents = []; let deferredQueuedRunId; ${source}
		finishRun(undefined, "previous-run");
		({ running, activeRunId });`,
		{
			finishedRunIds: new Set(),
			renderRunChanges: (runId) => calls.push(["changes", runId]),
			settleTurn: (runId, outcome) => calls.push(["settle", runId, outcome]),
			setRunningUI: (value) => calls.push(["running-ui", value]),
			stopRunTimer: () => calls.push(["stop-timer"]),
			setBanner: () => calls.push(["banner"]),
			setStatus: (value) => calls.push(["status", value]),
		},
	);
	assert.equal(state.running, true);
	assert.equal(state.activeRunId, "next-run");
	assert.deepEqual(calls, [
		["changes", "previous-run"],
		["settle", "previous-run", "done"],
	]);
});

test("a late prior answer's usage lands in its own turn, not the queued one", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const source = chat.match(
		/function finishRun\(usage, runId = activeRunId\) \{[\s\S]*?\n\}\n(?=let reasoningCard;)/,
	)?.[0];
	assert.ok(source);
	const settled = [];
	const usage = { inputTokens: 10, outputTokens: 2, modelCalls: 1 };
	const state = runInNewContext(
		`let running = true; let activeRunId = "next"; let deferredQueuedEvents = []; let deferredQueuedRunId; ${source}
		finishRun(usage, "prior");
		({ running, activeRunId });`,
		{
			usage,
			finishedRunIds: new Set(),
			renderRunChanges: () => {},
			settleTurn: (...args) => settled.push(args),
			setRunningUI: () => assert.fail("new run stopped"),
			stopRunTimer: () => assert.fail("new timer stopped"),
			setBanner: () => {},
			setStatus: () => {},
		},
	);
	assert.equal(state.running, true);
	assert.equal(state.activeRunId, "next");
	assert.deepEqual(settled, [["prior", "done", usage]]);
	// The turn's meta line keeps the provider-reported usage on hover and focus.
	const meta = chat.slice(
		chat.indexOf("function renderTurnMeta("),
		chat.indexOf("function pendingAttentionCount("),
	);
	assert.match(meta, /formatTokenUsage\(usage\)/);
	assert.match(
		meta,
		/button\.title = `\$\{usageText\}\\n\\n\$\{DESCRIBE_RUN_USAGE\}`/,
	);
	assert.match(meta, /aria-label", `Token usage: \$\{usageText\}`/);
	assert.match(meta, /aria-expanded/);
});

test("attached context uses an honest pinned status instead of a dead button", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);

	assert.match(chat, /pin\.className = "attachment-status"/);
	assert.match(chat, /pin\.textContent = "Pinned"/);
	assert.doesNotMatch(chat, /pin\.disabled = Boolean\(item\.pinned\)/);
});

test("restored tool calls keep narration separate and live tools render once", async () => {
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);

	assert.match(
		chat,
		/addMessage\(message\.text, "assistant", \{[\s\S]*?actions: false/,
	);
	assert.equal(chat.match(/requestTool\(event\);/g)?.length, 1);
	assert.match(
		chat,
		/request\.tool === "mcpTool" \? "mcp-tool-card" : "tool-card",\s*false/,
	);
});

test("queued follow-ups cannot shrink below their content", async () => {
	const css = await readFile(
		new URL("../extension/media/chat.css", import.meta.url),
		"utf8",
	);
	assert.match(css, /#steering-queue\s*\{[^}]*flex:\s*0 0 auto/);
});

test("a later piece of a thought is revealed again after the typewriter caught up", async () => {
	const client = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const handler = client.slice(
		client.indexOf('event.type === "reasoning"'),
		client.indexOf('event.type === "text"'),
	);
	// Appending to the open thought also puts its reveal back in play.
	assert.match(
		handler,
		/if \(reasoningCard\) \{\s*stream\.text \+= piece;[\s\S]*?activeReveals\.add\(stream\);\s*\} else \{/,
	);
});

test("a sub-agent is a stacked card: name and model, counts, then the live status", async () => {
	const css = await readFile(
		new URL("../extension/media/chat.css", import.meta.url),
		"utf8",
	);
	assert.match(
		css,
		/\.task-card > summary \{[^}]*grid-template-areas:\s*"icon title badge"\s*"\. stats \."\s*"\. meta \."/,
	);
	assert.match(
		css,
		/\.task-card > summary \.card-meta \{[^}]*grid-area: meta[^}]*text-overflow: ellipsis/,
	);
	assert.match(css, /\.task-card > summary \.step-result \{\s*display: none/);
});

// The card used to come only from a reply line that was just a link, so a
// canvas the agent wrote and mentioned in a sentence had no card.
test("a canvas the agent wrote gets a card from the host, whatever the reply says", async () => {
	const card = canvasCardForPath(
		"/Users/a/HitchQuill/chat/artifacts/bench.html",
		"artifacts/bench.html",
	);
	assert.match(card, /class="artifact-card canvas-card"/);
	assert.match(card, /<h3 class="artifact-title">Bench<\/h3>/);
	assert.match(
		card,
		/data-open-canvas="\/Users\/a\/HitchQuill\/chat\/artifacts\/bench\.html"/,
	);
	assert.match(card, /data-publish-canvas="artifacts\/bench\.html"/);
	// Outside the workspace: Open only. Nothing unsafe gets through.
	assert.doesNotMatch(canvasCardForPath("/tmp/x.html"), /data-publish-canvas/);
	assert.equal(canvasCardForPath("/tmp/notes.txt"), null);
	assert.doesNotMatch(canvasCardForPath('/tmp/a"b.html'), /a"b/);
	// Wired: the host posts canvasMade at the end of the turn, the chat adds the card once.
	const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
	const chat = await read("../extension/src/chat.ts");
	assert.match(chat, /type: "canvasMade"/);
	assert.match(chat, /this\.showCardsForWhatWasMade\(\)/);
	const view = await read("../extension/media/chat.js");
	assert.match(view, /data\.type === "canvasMade"/);
	assert.match(view, /function canvasMadeCard/);
});

test("a reopened chat shows the canvas card of each turn that made one", async () => {
	// Live, the card is posted as the turn ends; after a restart nothing posted
	// it again, so the card was missing. History now carries them per run.
	const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
	const chat = await read("../extension/src/chat.ts");
	assert.match(chat, /canvases\[runId\] = cards/);
	assert.match(chat, /type: "historyComplete",[\s\S]*?canvases,/);
	const view = await read("../extension/media/chat.js");
	assert.match(view, /canvases: data\.canvases \|\| \{\}/);
	assert.match(view, /historyExtras\.canvases/);
	// Not twice: a turn that already has a card for the file keeps just that one.
	assert.match(view, /\.canvas-card \[data-open-canvas\]/);
});

test("a canvas card for a file that is already published does not offer to publish it", async () => {
	const file = "/Users/me/repo/artifacts/bench.html";
	const inside = "artifacts/bench.html";
	// Not published: Open and Publish, "On this computer".
	const fresh = canvasCardForPath(file, inside);
	assert.match(fresh, /On this computer/);
	assert.match(fresh, /data-publish-canvas="artifacts\/bench\.html"/);
	assert.match(fresh, />Publish</);
	// Published and current: Open only, and it says so.
	const live = canvasCardForPath(file, inside, {
		url: "https://hitchquill.example/a/1",
		changed: false,
	});
	assert.match(live, /HTML canvas · Published</);
	assert.doesNotMatch(live, /On this computer/);
	assert.doesNotMatch(live, /data-publish-canvas/);
	assert.match(live, /data-open-canvas/);
	// Published but edited since: the one action is to publish the update.
	const stale = canvasCardForPath(file, inside, {
		url: "https://hitchquill.example/a/1",
		changed: true,
	});
	assert.match(stale, /Published · changed since/);
	assert.match(stale, /data-publish-canvas="artifacts\/bench\.html"/);
	assert.match(stale, /Publish update/);
	// The host sends the state both live and when a chat is reopened.
	const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
	const chat = await read("../extension/src/chat.ts");
	assert.match(chat, /private publishedState\(/);
	assert.match(chat, /\.\.\.\(published \? \{ published \} : \{\}\)/);
	const view = await read("../extension/media/chat.js");
	assert.match(view, /data\.published \|\| null/);
	assert.match(view, /item\.published \|\| null/);
});
