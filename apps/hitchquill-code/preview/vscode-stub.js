// Browser preview harness only; never shipped (lives outside extension/media so it is never packaged).
// Load this as a classic script before a surface's module so acquireVsCodeApi
// exists, then replay fixture messages with window.hitchquillPreview.emit(...).
// A browser pane that is not on screen gives pages no animation frames, so the
// chat's text reveal never finishes and a run never closes. Previews run on a
// timer instead; the shipped webviews are untouched.
window.requestAnimationFrame = (callback) =>
	setTimeout(() => callback(performance.now()), 16);
window.cancelAnimationFrame = (id) => clearTimeout(id);
(() => {
	const sent = [];
	let state;
	window.acquireVsCodeApi = () => ({
		postMessage(message) {
			sent.push(message);
			console.debug("[webview → host]", message);
			window.dispatchEvent(
				new CustomEvent("hitchquill-preview-post", { detail: message }),
			);
		},
		getState: () => state,
		setState: (next) => {
			state = next;
			return next;
		},
	});
	window.hitchquillPreview = {
		sent,
		emit(message) {
			window.dispatchEvent(new MessageEvent("message", { data: message }));
		},
		async replay(messages, gapMs = 0) {
			for (const message of messages) {
				window.hitchquillPreview.emit(message);
				if (gapMs) await new Promise((resolve) => setTimeout(resolve, gapMs));
			}
		},
	};
})();
