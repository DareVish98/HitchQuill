import { describe, expect, it } from "vitest";
import { remoteProblem } from "../../src/host/remote.ts";
import { LIBRARY_REFUSED } from "./browser-limits.js";

/** The host request a Library action becomes (bridge.js). */
const kindOf = (action) =>
	action === "signInDatabricks"
		? "account.databricksSignIn"
		: `library.${action}`;

describe("browser limits", () => {
	it("leaves out exactly the Library actions the host refuses a tab", () => {
		for (const policy of /** @type {const} */ (["computer", "cloud"]))
			for (const action of LIBRARY_REFUSED[policy])
				expect(
					remoteProblem(kindOf(action), {}, undefined, policy),
					`${policy}: ${action}`,
				).toBeTruthy();
	});

	it("lets a tab on a computer reach what it now does there", () => {
		for (const kind of [
			"library.open",
			"library.attachProcess",
			"library.syncNow",
			"account.copySupportDetails",
			"account.openDashboard",
		])
			expect(remoteProblem(kind, {}), kind).toBeUndefined();
		expect(
			remoteProblem("scheduled.pasteTemplate", { text: "x" }),
		).toBeUndefined();
	});

	it("lets only a cloud workspace's tab sign Databricks in again itself", () => {
		expect(LIBRARY_REFUSED.cloud).toContain("signinAgain");
		expect(LIBRARY_REFUSED.cloud).not.toContain("signinDatabricksPaste");
		expect(LIBRARY_REFUSED.computer).toContain("signinDatabricksPaste");
	});

	it("keeps what outlives the tab at the computer, but not in the cloud", () => {
		for (const action of ["setConnector", "trustSkill", "signinRemove"]) {
			expect(remoteProblem(`library.${action}`, {})).toBeTruthy();
			expect(LIBRARY_REFUSED.cloud).not.toContain(action);
			expect(
				remoteProblem(`library.${action}`, {}, undefined, "cloud"),
			).toBeUndefined();
		}
	});
});
