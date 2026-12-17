const root = document.getElementById("root");
const status = document.getElementById("status");
const htmlActions = document.getElementById("html-actions");
const openBrowser = document.getElementById("open-browser");
// Publish lives in the trusted host chrome, outside the sandboxed guest frame.
const publishButton = document.getElementById("publish");
const publishSheet = document.getElementById("publish-sheet");
const publishTitle = document.getElementById("publish-title");
const publishVisibility = document.getElementById("publish-visibility");
const publishConfirm = document.getElementById("publish-confirm");
const publishCancel = document.getElementById("publish-cancel");
const publishStatus = document.getElementById("publish-status");
const publishMessage = document.getElementById("publish-message");
const publishUrl = document.getElementById("publish-url");
const publishOpen = document.getElementById("publish-open");
const publishCopy = document.getElementById("publish-copy");
const publishSignIn = document.getElementById("publish-signin");
const vscode = acquireVsCodeApi();
// Lets the agent read what this page shows (app_view). A classic script cannot
// import, so the module is loaded by its address relative to this script.
{
	const here = document.currentScript?.src;
	if (here)
		import(new URL("../ui-snapshot.mjs", here).href)
			.then((module) => module.installUiSnapshot(vscode))
			.catch(() => undefined);
}
const expectedNonce = document.body.dataset.canvasNonce;
const workerUri = document.body.dataset.canvasWorker;
let activeGeneration = 0;
let activeRuntime;
let activeFrame;
let activeFrameUrl;
let defaultTitle = "";
let publishedArtifact;

const HTML_CANVAS_CSP =
	"default-src 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; connect-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:;";

function disposeActive() {
	activeRuntime?.dispose();
	activeRuntime = undefined;
	activeFrame?.remove();
	activeFrame = undefined;
	if (activeFrameUrl) URL.revokeObjectURL(activeFrameUrl);
	activeFrameUrl = undefined;
}

function securedHtml(source) {
	const policy = `<meta http-equiv="Content-Security-Policy" content="${HTML_CANVAS_CSP}">`;
	if (/<head(?:\s[^>]*)?>/i.test(source)) {
		return source.replace(/<head(\s[^>]*)?>/i, (head) => `${head}${policy}`);
	}
	return `<!doctype html><html><head>${policy}<meta charset="utf-8"></head><body>${source}</body></html>`;
}

function mountHtml(source) {
	root.classList.add("html-canvas");
	const frame = document.createElement("iframe");
	frame.className = "html-canvas-frame";
	frame.title = "HTML canvas preview";
	frame.setAttribute("sandbox", "allow-scripts");
	frame.referrerPolicy = "no-referrer";
	activeFrameUrl = URL.createObjectURL(
		new Blob([securedHtml(source)], { type: "text/html" }),
	);
	frame.src = activeFrameUrl;
	root.append(frame);
	activeFrame = frame;
}

function showError(message) {
	status.hidden = false;
	status.textContent = message;
	htmlActions.hidden = true;
	root.replaceChildren();
}

openBrowser.addEventListener("click", () => {
	vscode.postMessage({ type: "openBrowser", nonce: expectedNonce });
});

function titleFromSource(source, path) {
	const match = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(source);
	if (match?.[1]?.trim()) return match[1].trim();
	const name =
		String(path ?? "")
			.split(/[\\/]/)
			.pop() ?? "";
	return name.replace(/\.canvas\.html?$|\.html?$/i, "") || "Untitled page";
}

function showPublishStatus(text, { url, tone } = {}) {
	if (!publishStatus) return;
	publishStatus.hidden = false;
	publishStatus.dataset.tone = tone ?? "";
	publishMessage.textContent = text;
	publishUrl.hidden = !url;
	publishUrl.textContent = url ?? "";
	publishOpen.hidden = !url;
	publishCopy.hidden = !url;
	if (publishSignIn) publishSignIn.hidden = true;
}

function setSheet(open) {
	if (!publishSheet) return;
	publishSheet.hidden = !open;
	publishButton.setAttribute("aria-expanded", open ? "true" : "false");
	if (open) {
		publishTitle.value = publishedArtifact?.title ?? defaultTitle;
		if (publishedArtifact?.visibility)
			publishVisibility.value = publishedArtifact.visibility;
		publishTitle.focus();
		publishTitle.select();
	} else publishButton.focus();
}

publishButton?.addEventListener("click", () => setSheet(publishSheet.hidden));
publishCancel?.addEventListener("click", () => setSheet(false));
publishSheet?.addEventListener("keydown", (event) => {
	if (event.key === "Escape") {
		event.preventDefault();
		setSheet(false);
	} else if (event.key === "Enter" && event.target === publishTitle) {
		event.preventDefault();
		publishConfirm.click();
	}
});
publishConfirm?.addEventListener("click", () => {
	const title = publishTitle.value.trim();
	if (!title) {
		publishTitle.focus();
		showPublishStatus("Enter a title, then publish.", { tone: "error" });
		return;
	}
	publishConfirm.disabled = true;
	publishSheet.hidden = true;
	publishButton.setAttribute("aria-expanded", "false");
	publishButton.disabled = true;
	showPublishStatus("Publishing…");
	vscode.postMessage({
		type: "publish",
		nonce: expectedNonce,
		title,
		visibility: publishVisibility.value === "org" ? "org" : "private",
	});
});
publishOpen?.addEventListener("click", () =>
	vscode.postMessage({ type: "openArtifact", nonce: expectedNonce }),
);
publishSignIn?.addEventListener("click", () =>
	vscode.postMessage({ type: "signInArtifacts", nonce: expectedNonce }),
);
publishCopy?.addEventListener("click", () =>
	vscode.postMessage({ type: "copyArtifactLink", nonce: expectedNonce }),
);

function handlePublishMessage(message) {
	if (!publishButton) return;
	if (message.type === "publishState") {
		publishButton.hidden = !message.supported;
		if (message.artifact) {
			publishedArtifact = message.artifact;
			publishButton.textContent = "Publish update";
			showPublishStatus(
				`Published as v${message.artifact.version} · ${message.artifact.visibilityLabel}`,
				{ url: message.artifact.url },
			);
		}
	} else if (message.type === "publishResult") {
		publishConfirm.disabled = false;
		publishButton.disabled = false;
		if (message.ok) {
			publishedArtifact = {
				title: message.title,
				visibility: message.visibility,
				version: message.version,
			};
			publishButton.textContent = "Publish update";
			showPublishStatus(
				`${message.action === "updated" ? "Updated" : "Published"} “${message.title}” · v${message.version} · ${message.visibilityLabel}${
					Array.isArray(message.skipped) && message.skipped.length > 0
						? ` · ${message.skipped.length} file${message.skipped.length === 1 ? "" : "s"} left out (${String(message.skipped[0]).slice(0, 120)}${message.skipped.length > 1 ? ", …" : ""})`
						: ""
				}`,
				{ url: message.url, tone: "ok" },
			);
		} else {
			showPublishStatus(`Couldn't publish: ${message.error}`, {
				tone: "error",
			});
			if (publishSignIn)
				publishSignIn.hidden = !/sign in to hitchquill artifacts/i.test(
					String(message.error),
				);
		}
	} else if (message.type === "artifactLinkCopied") {
		publishCopy.textContent = "Copied";
		setTimeout(() => {
			publishCopy.textContent = "Copy link";
		}, 1500);
	}
}

root.addEventListener("hitchquill-canvas-error", (event) => {
	showError(
		event instanceof CustomEvent
			? String(event.detail)
			: "Canvas render failed.",
	);
});

window.addEventListener("message", (event) => {
	// A canvas guest lives in a sandboxed iframe. It cannot read the random
	// nonce, so nonce validation is the trust boundary here. Some editor
	// webview hosts report a proxy rather than `window` as event.source.
	const message = event.data;
	if (!message || typeof message !== "object") return;
	if (
		message.nonce === expectedNonce &&
		["publishState", "publishResult", "artifactLinkCopied"].includes(
			message.type,
		)
	) {
		handlePublishMessage(message);
		return;
	}
	if (
		message.type === "render" &&
		typeof message.source === "string" &&
		message.nonce === expectedNonce &&
		Number.isSafeInteger(message.generation) &&
		message.generation >= activeGeneration
	) {
		vscode.postMessage({
			type: "renderReceived",
			nonce: expectedNonce,
			generation: message.generation,
		});
		if (message.generation === activeGeneration) return;
		activeGeneration = message.generation;
		disposeActive();
		if (typeof message.path === "string")
			vscode.setState({ path: message.path, repoRoot: message.repoRoot });
		status.hidden = true;
		htmlActions.hidden = message.format !== "html";
		if (message.format === "html")
			defaultTitle = titleFromSource(message.source, message.path);
		root.replaceChildren();
		root.classList.remove("html-canvas");
		try {
			if (message.format === "html") {
				mountHtml(message.source);
				return;
			}
			activeRuntime = globalThis.HitchQuillCanvasRuntime.mount(
				message.source,
				root,
				{
					workerUri,
					generation: message.generation,
					nonce: expectedNonce,
					timeoutMs: message.timeoutMs,
				},
			);
		} catch (error) {
			showError(error instanceof Error ? error.message : String(error));
		}
	}
});

window.addEventListener(
	"pagehide",
	() => {
		clearInterval(readyRetry);
		disposeActive();
	},
	{
		once: true,
	},
);

vscode.postMessage({ type: "ready", nonce: expectedNonce });
let readyAttempts = 0;
const readyRetry = setInterval(() => {
	if (activeGeneration > 0 || readyAttempts++ >= 10) {
		clearInterval(readyRetry);
		if (activeGeneration === 0)
			status.textContent =
				"Canvas preview is not responding. Close and reopen this tab.";
		return;
	}
	vscode.postMessage({ type: "ready", nonce: expectedNonce });
}, 500);
