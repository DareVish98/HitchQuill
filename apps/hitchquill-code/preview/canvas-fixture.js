// Fixture for preview/canvas.html. ?step=sheet opens the publish confirm,
// ?step=done shows a published result, ?step=error a failed publish.
(() => {
	const step = new URLSearchParams(location.search).get("step");
	const tp = window.hitchquillPreview;
	const nonce = "preview";
	tp.emit({
		type: "render",
		nonce,
		generation: 1,
		format: "html",
		path: "artifacts/quick-replies-status.canvas.html",
		source:
			"<!doctype html><html><head><title>Quick replies status</title><style>body{font:15px system-ui;margin:32px;color:#13202a}h1{font-size:28px}</style></head><body><h1>Quick replies status</h1><p>Six of nine chips shipped. Two are blocked on design review.</p></body></html>",
	});
	tp.emit({ type: "publishState", nonce, supported: true });
	if (step === "sheet") document.getElementById("publish").click();
	if (step === "done")
		tp.emit({
			type: "publishResult",
			nonce,
			ok: true,
			action: "published",
			url: "https://hitchquill.example.com/a/aB3xY9kq",
			title: "Quick replies status",
			version: 1,
			visibility: "private",
			visibilityLabel: "Private",
		});
	if (step === "error")
		tp.emit({
			type: "publishResult",
			nonce,
			ok: false,
			error:
				"The artifact server is unreachable. Check hitchquill.artifacts.serverUrl and your network, then publish again.",
		});
})();
