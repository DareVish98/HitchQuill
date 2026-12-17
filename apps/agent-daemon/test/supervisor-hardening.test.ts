import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	AUTHENTICATION_TIMEOUT_MS,
	MAX_UNAUTHENTICATED_BYTES,
	overflowNotice,
	resetOverflowNotice,
	sameToken,
	writeWithinBacklog,
} from "../src/supervisor.js";

beforeEach(() => {
	resetOverflowNotice();
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

describe("daemon token check", () => {
	it("accepts only the exact token, of any length", () => {
		expect(sameToken("abc123", "abc123")).toBe(true);
		expect(sameToken("abc124", "abc123")).toBe(false);
		// A different length is rejected without a length-dependent shortcut.
		expect(sameToken("abc", "abc123")).toBe(false);
		expect(sameToken("abc1234", "abc123")).toBe(false);
		expect(sameToken(undefined, "abc123")).toBe(false);
		expect(sameToken(123, "123")).toBe(false);
		expect(sameToken("", "abc123")).toBe(false);
	});

	it("limits what an unauthenticated connection may hold, and for how long", () => {
		expect(MAX_UNAUTHENTICATED_BYTES).toBeLessThanOrEqual(64 * 1024);
		expect(AUTHENTICATION_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
	});
});

describe("a window that fell behind", () => {
	const stuck = () => ({
		writable: true,
		writableLength: 100,
		write: vi.fn(),
		destroy: vi.fn(),
	});

	it("is closed, and the next window to connect is told it happened", () => {
		expect(overflowNotice()).toBeUndefined();
		const client = stuck();
		expect(writeWithinBacklog(client, "event\n", 10)).toBe(false);
		expect(client.destroy).toHaveBeenCalled();
		const notice = JSON.parse(overflowNotice() ?? "{}") as {
			method?: string;
			params?: { message?: string; at?: string };
		};
		expect(notice.method).toBe("session/overflow");
		expect(notice.params?.message).toMatch(/too far behind/);
		expect(Number.isNaN(Date.parse(notice.params?.at ?? ""))).toBe(false);
	});

	it("is only mentioned for a few minutes", () => {
		writeWithinBacklog(stuck(), "event\n", 10);
		expect(overflowNotice(Date.now() + 5 * 60_000)).toBeDefined();
		expect(overflowNotice(Date.now() + 11 * 60_000)).toBeUndefined();
	});

	it("leaves a client that is keeping up alone", () => {
		const client = { ...stuck(), writableLength: 0 };
		expect(writeWithinBacklog(client, "event\n", 10)).toBe(true);
		expect(client.destroy).not.toHaveBeenCalled();
		expect(overflowNotice()).toBeUndefined();
	});
});
