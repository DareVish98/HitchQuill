// Browser preview harness only. Seeds the webview state the chat restores on
// load: how long `glab ci trace build` took last time in this chat, so the
// default view's live line reads "3:12 of ~6:00" like the mock.
(() => {
	acquireVsCodeApi().setState({
		sessionId: "session-preview",
		stepDurations: {
			sessionId: "session-preview",
			entries: {
				"cmd:glab ci trace build": { ms: 360_000, at: Date.now() - 3_600_000 },
			},
		},
	});
})();
