// A connector's sign-in comes back here in a cloud workspace
// (docs/design/cloud-workspace.md, section 3). The tab the sign-in was
// started from finishes it (`connectors.oauthComplete`): it is told the code
// and state on this browser's own channel, and this tab says it can be
// closed. Only when no tab here started it (that tab was closed) does this
// one load the app and finish it itself. Nothing here talks to the server:
// the code is useless without the workspace's verifier.
const CHANNEL = "hq.web.oauth";
const query = new URLSearchParams(location.search);
const code = query.get("code");
const state = query.get("state");
const error = query.get("error");
const problem = query.get("error_description") ?? error;
const result =
	state && (code || problem)
		? {
				state,
				...(code ? { code } : {}),
				...(problem ? { problem } : {}),
				...(error ? { error } : {}),
			}
		: undefined;

/** @param {string} text */
function say(text) {
	const line = document.querySelector("p") ?? document.body;
	line.textContent = text;
}

/** No tab here is waiting: this one loads the app, which finishes it. */
function finishHere() {
	try {
		if (result) sessionStorage.setItem(CHANNEL, JSON.stringify(result));
	} catch {
		// No storage: the sign-in has to be started again.
	}
	location.replace("./");
}

if (!result) finishHere();
else {
	let taken = false;
	/** @type {BroadcastChannel | undefined} */
	let channel;
	try {
		channel = new BroadcastChannel(CHANNEL);
		channel.onmessage = (event) => {
			if (taken || event.data?.taken !== state) return;
			taken = true;
			say(
				problem
					? "The sign-in didn't finish. You can close this tab and try again in HitchQuill."
					: "Signed in. You can close this tab: HitchQuill finishes connecting in the tab you started from.",
			);
			channel?.close();
			// A tab a page opened may close itself; one that can't stays, saying so.
			setTimeout(() => window.close(), 1_500);
		};
		channel.postMessage({ result });
	} catch {
		channel = undefined;
	}
	setTimeout(() => {
		if (taken) return;
		channel?.close();
		finishHere();
	}, 2_000);
}
