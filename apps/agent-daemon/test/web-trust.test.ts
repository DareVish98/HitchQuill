import { describe, expect, it } from "vitest";
import {
	classifyHost,
	isLoopbackHost,
	isMetadataAddress,
	isMetadataHostname,
	isTrustedHost,
	resolvesToMetadata,
	trustPrompt,
} from "../src/web-trust.js";

const resolver = (map: Record<string, string[]>) =>
	((host: string) =>
		map[host]
			? Promise.resolve(map[host].map((address) => ({ address, family: 4 })))
			: Promise.reject(new Error("ENOTFOUND"))) as never;

describe("cloud metadata addresses", () => {
	it("recognises them in every spelling the URL parser leaves", () => {
		for (const address of [
			"169.254.169.254",
			"169.254.170.2",
			"100.100.100.200",
			"168.63.129.16",
			"fd00:ec2::254",
			"[fd00:ec2::254]",
			"::ffff:169.254.169.254",
			"::ffff:a9fe:a9fe",
		])
			expect(isMetadataAddress(address), address).toBe(true);
		for (const address of ["10.0.0.1", "8.8.8.8", "::1", "169.254.1.1"])
			expect(isMetadataAddress(address), address).toBe(false);
	});

	it("recognises the well-known names, and names that resolve to one", async () => {
		expect(isMetadataHostname("metadata.google.internal")).toBe(true);
		expect(isMetadataHostname("Metadata.Google.Internal.")).toBe(true);
		expect(isMetadataHostname("example.com")).toBe(false);
		const resolve = resolver({
			"rebind.example.com": ["169.254.169.254"],
			"fine.example.com": ["93.184.216.34"],
		});
		expect(await resolvesToMetadata("rebind.example.com", resolve)).toBe(true);
		expect(await resolvesToMetadata("fine.example.com", resolve)).toBe(false);
		expect(await resolvesToMetadata("gone.example.com", resolve)).toBe(false);
	});
});

describe("public or internal", () => {
	it("tells an address from a name that only exists inside", async () => {
		const resolve = resolver({
			"gitlab.example.com": ["10.4.5.6"],
			"example.com": ["93.184.216.34"],
		});
		expect(await classifyHost("127.0.0.1", resolve)).toBe("internal");
		expect(await classifyHost("[::1]", resolve)).toBe("internal");
		expect(await classifyHost("192.168.1.9", resolve)).toBe("internal");
		expect(await classifyHost("93.184.216.34", resolve)).toBe("public");
		expect(await classifyHost("gitlab", resolve)).toBe("internal");
		expect(await classifyHost("wiki.internal", resolve)).toBe("internal");
		expect(await classifyHost("localhost", resolve)).toBe("internal");
		expect(await classifyHost("gitlab.example.com", resolve)).toBe("internal");
		expect(await classifyHost("example.com", resolve)).toBe("public");
		expect(await classifyHost("nowhere.example.org", resolve)).toBe("public");
	});
});

describe("when the person is asked again", () => {
	it("asks about an internal address every time, and says so", () => {
		const first = trustPrompt("internal", "gitlab", undefined);
		expect(first?.always).toBe(true);
		expect(first?.warning).toContain("internal address");
	});

	it("flags an internal address in a run that has read public pages", () => {
		const prompt = trustPrompt("internal", "gitlab", {
			public: true,
			internal: false,
		});
		expect(prompt?.always).toBe(true);
		expect(prompt?.warning).toContain("read public web pages");
	});

	it("flags a public site in a run that has read internal pages", () => {
		const prompt = trustPrompt("public", "example.com", {
			public: false,
			internal: true,
		});
		expect(prompt?.always).toBe(false);
		expect(prompt?.warning).toContain("read internal pages");
	});

	it("adds nothing for a public run or an unmixed one", () => {
		expect(trustPrompt("public", "example.com", undefined)).toBeUndefined();
		expect(
			trustPrompt("public", "example.com", { public: true, internal: false }),
		).toBeUndefined();
	});
});

describe("this computer's own address", () => {
	it("is recognised in every spelling, and nothing else is", () => {
		for (const host of [
			"localhost",
			"LOCALHOST",
			"app.localhost",
			"127.0.0.1",
			"127.1.2.3",
			"::1",
			"[::1]",
			"localhost.",
		])
			expect(isLoopbackHost(host), host).toBe(true);
		for (const host of [
			"10.0.0.1",
			"192.168.1.1",
			"169.254.169.254",
			"example.com",
			"localhost.example.com",
			"127.0.0.1.example.com",
			"foo.local",
		])
			expect(isLoopbackHost(host), host).toBe(false);
	});
});

describe("trusted hosts", () => {
	const env = {
		HITCHQUILL_TRUSTED_HOSTS: "*.corp-example.org, wiki.example.com",
	};

	it("matches a domain, anything under it, and exact names", () => {
		expect(isTrustedHost("corp-example.org", env)).toBe(true);
		expect(isTrustedHost("a.b.dev.corp-example.org", env)).toBe(true);
		expect(isTrustedHost("WIKI.example.com.", env)).toBe(true);
	});

	it("does not match lookalikes, addresses, or over-broad patterns", () => {
		expect(isTrustedHost("evil-corp-example.org", env)).toBe(false);
		expect(isTrustedHost("corp-example.org.evil.com", env)).toBe(false);
		expect(
			isTrustedHost("10.0.0.1", { HITCHQUILL_TRUSTED_HOSTS: "10.0.0.1" }),
		).toBe(false);
		expect(
			isTrustedHost("example.org", { HITCHQUILL_TRUSTED_HOSTS: "*.org" }),
		).toBe(false);
		expect(
			isTrustedHost("example.org", { HITCHQUILL_TRUSTED_HOSTS: "*" }),
		).toBe(false);
		expect(isTrustedHost("corp-example.org", {})).toBe(false);
	});
});
