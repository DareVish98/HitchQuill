// What a browser tab may not ask of a host, as the host's own rules say
// (src/host/remote.ts; a test there keeps these lists in step with them).
// The page uses them to hide or disable a control with a reason, so nothing
// the person can click fails with "works only on the computer".
//
// "computer": a browser tab using someone's computer. What outlives the
// browser session (sign-ins, connectors, standing approvals, unrestricted
// chats, trusted or posting scheduled tasks) is decided at the computer.
// "cloud": a tab of the person's cloud workspace, its only keyboard; only
// what needs a desktop or would sign the workspace in or out is left out.

/** Library actions that open or move a file on the host's own desktop
 * (Finder, the default app, the Trash): no browser tab can do them. */
const DESKTOP = [
	"createSkill",
	"exportConversation",
	"memoryOpenOwn",
	"openCanvas",
	"openCanvasSource",
	"openMade",
	"openSkill",
	"revealArtifact",
	"revealMade",
	"revealSkill",
	"trashArtifactFile",
	"trashCanvas",
	"trashMade",
];

/** Library buttons (the Library page's actions, sent as `library.<action>`). */
export const LIBRARY_REFUSED = {
	computer: [
		...DESKTOP,
		"addMcp",
		"manageCustomAgents",
		"manageMcp",
		"setConnector",
		"setMcpToken",
		"signIn",
		"signInArtifacts",
		"signInDatabricks",
		"signOut",
		"signinAdd",
		"signinAddCustom",
		"signinAddGitlab",
		"signinAddSlack",
		"signinAgain",
		"signinDatabricksPaste",
		"signinEdit",
		"signinOauthAgain",
		"signinRemove",
		"signinToken",
		"trustSkill",
	],
	cloud: [
		...DESKTOP,
		"signIn",
		"signInArtifacts",
		"signInDatabricks",
		"signOut",
		"signinAdd",
		"signinAddSlack",
		"signinAgain",
	],
};

/** Why, in a line under or on the control. */
export const REASON = {
	computer: "Do this in HitchQuill on the computer",
	cloud: "Not available in the cloud workspace",
};
