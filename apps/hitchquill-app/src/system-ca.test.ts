import { describe, expect, it } from "vitest";
import { useSystemCertificates } from "./system-ca.js";

describe("the computer's own certificates", () => {
	it("are trusted with Node's, once each, and passed to what the app starts", () => {
		const env: NodeJS.ProcessEnv = {};
		let set: string[] = [];
		const ok = useSystemCertificates(env, {
			getCACertificates: ((which: string) =>
				which === "system"
					? ["inspecting-root", "shared"]
					: ["shared", "node-root"]) as never,
			setDefaultCACertificates: ((certs: string[]) => {
				set = certs;
			}) as never,
		});
		expect(ok).toBe(true);
		expect(set.sort()).toEqual(["inspecting-root", "node-root", "shared"]);
		expect(env.NODE_USE_SYSTEM_CA).toBe("1");
	});

	it("leaves a choice already made, and copes with an older Node", () => {
		const env: NodeJS.ProcessEnv = { NODE_USE_SYSTEM_CA: "0" };
		expect(useSystemCertificates(env, {} as never)).toBe(false);
		expect(env.NODE_USE_SYSTEM_CA).toBe("0");
	});
});
