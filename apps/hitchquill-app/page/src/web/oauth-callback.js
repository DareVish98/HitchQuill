// A connector's sign-in comes back here in a cloud workspace
// (docs/design/cloud-workspace.md, section 3). The page keeps the code and
// state for this tab only and goes back to the app, which hands them to the
// workspace (`connectors.oauthComplete`) once it is connected. Nothing here
// talks to the server: the code is useless without the workspace's verifier.
const query = new URLSearchParams(location.search);
const code = query.get("code");
const state = query.get("state");
const problem = query.get("error_description") ?? query.get("error");
try {
	if (state && (code || problem))
		sessionStorage.setItem(
			"hq.web.oauth",
			JSON.stringify({
				state,
				...(code ? { code } : {}),
				...(problem ? { problem } : {}),
			}),
		);
} catch {
	// No storage: the sign-in has to be started again.
}
location.replace("./");
