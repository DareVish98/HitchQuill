// The orchestration tab: one orchestration's parent, steps, reports and what
// needs you. Its parts are drawn by orchestration-ui.mjs, which the app's
// Orchestrations page shares.
import {
	buildOrchestration,
	configureOrchestration,
	focusedDraft,
	restoreFocus,
	setOrchestration,
} from "./orchestration-ui.mjs";
import { installUiSnapshot } from "./ui-snapshot.mjs";

const vscode = acquireVsCodeApi();
installUiSnapshot(vscode);
const root = document.getElementById("root");

function render() {
	const focused = focusedDraft();
	root.replaceChildren();
	try {
		buildOrchestration(root);
	} finally {
		restoreFocus(focused);
	}
}

configureOrchestration({
	postMessage: (message) => vscode.postMessage(message),
	getState: () => vscode.getState(),
	setState: (value) => vscode.setState(value),
	render,
});

window.addEventListener("message", (event) => {
	if (event.data?.type !== "state") return;
	setOrchestration(event.data.orchestration, {
		business: event.data.business === true,
		now: event.data.now,
	});
	render();
});
vscode.postMessage({ type: "ready" });
