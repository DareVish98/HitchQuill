import { describe, expect, it } from "vitest";
import { NOTICE_BOTTOM, noticeBottom } from "./notice-place.js";

const stack = { left: 960, right: 1340, height: 110 };
const box = (left, right, top, bottom) => ({ left, right, top, bottom });

describe("where the corner notices sit", () => {
	it("stays in the corner when no message box is under it", () => {
		expect(noticeBottom({ height: 880, stack, boxes: [] })).toBe(NOTICE_BOTTOM);
		// A chat beside the review pane: its message box ends left of it.
		expect(
			noticeBottom({ height: 880, stack, boxes: [box(317, 950, 780, 840)] }),
		).toBe(NOTICE_BOTTOM);
	});

	it("goes above the message box it would cover", () => {
		expect(
			noticeBottom({ height: 880, stack, boxes: [box(470, 1190, 780, 840)] }),
		).toBe(108);
	});

	it("leaves a message box higher up alone, and clears one it reaches", () => {
		const low = box(470, 1190, 780, 840);
		expect(
			noticeBottom({
				height: 880,
				stack,
				boxes: [box(470, 1190, 380, 440), low],
			}),
		).toBe(108);
		expect(
			noticeBottom({
				height: 880,
				stack,
				boxes: [box(470, 1190, 640, 700), low],
			}),
		).toBe(248);
	});

	it("stays inside a short window", () => {
		expect(
			noticeBottom({ height: 260, stack, boxes: [box(470, 1190, 90, 200)] }),
		).toBe(142);
	});
});
