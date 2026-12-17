import { describe, expect, it } from "vitest";
import {
	checkForm,
	checkPersonLimit,
	checkShared,
	dollarsToMicros,
	type EditionSettings,
	formatDollars,
	isDirty,
	microsToDollars,
	offerRows,
	type SharedSettings,
	sharedDirty,
	toForm,
	toSharedForm,
} from "./usage-limits";

const usd = (dollars: number) => String(Math.round(dollars * 1_000_000));

const developer: EditionSettings = {
	enabled: true,
	startingLimitMicros: usd(400),
	requestAmountsMicros: [usd(100), usd(200), usd(400)],
	autoApproveMaxLimitMicros: usd(800),
	minRequestPercent: 40,
	timezone: "UTC",
	version: 3,
};
const business: EditionSettings = {
	...developer,
	startingLimitMicros: usd(200),
	requestAmountsMicros: [usd(50), usd(100), usd(200)],
	autoApproveMaxLimitMicros: usd(500),
	version: 0,
};
const shared: SharedSettings = {
	firstWarningPercent: 85,
	secondWarningPercent: 95,
	showRequestAction: true,
	version: 1,
};

describe("dollars and micros", () => {
	it("reads what a person types", () => {
		expect(dollarsToMicros("400")).toBe(usd(400));
		expect(dollarsToMicros("$1,200")).toBe(usd(1200));
		expect(dollarsToMicros(" 42.5 ")).toBe(usd(42.5));
		expect(dollarsToMicros("42.50")).toBe(usd(42.5));
		expect(dollarsToMicros("0")).toBe("0");
		for (const bad of ["", "abc", "-5", "1.234", "1e3", "4 00", "$", "."])
			expect(dollarsToMicros(bad), bad).toBeUndefined();
	});

	it("writes whole dollars without decimals and cents with two", () => {
		expect(microsToDollars(usd(400))).toBe("400");
		expect(microsToDollars(usd(42.5))).toBe("42.50");
		expect(microsToDollars(usd(0.05))).toBe("0.05");
		expect(microsToDollars("nonsense")).toBe("");
	});

	it("round-trips", () => {
		for (const dollars of [1, 50, 100, 400, 800, 1234.56, 0.25])
			expect(dollarsToMicros(microsToDollars(usd(dollars)))).toBe(usd(dollars));
	});
});

describe("the edition form", () => {
	it("starts from what is saved and is not dirty", () => {
		const form = toForm(developer);
		expect(form).toEqual({
			enabled: true,
			startingLimit: "400",
			ceiling: "800",
			amounts: ["100", "200", "400"],
			minPercent: "40",
		});
		expect(isDirty(form, developer)).toBe(false);
		expect(isDirty({ ...form, ceiling: "900" }, developer)).toBe(true);
		expect(isDirty({ ...form, enabled: false }, developer)).toBe(true);
	});

	it("builds the payload the server expects, keeping the time zone and version", () => {
		const check = checkForm(toForm(developer), developer);
		expect(check.errors).toEqual({});
		expect(check.payload).toEqual({
			enabled: true,
			startingLimitMicros: usd(400),
			requestAmountsMicros: [usd(100), usd(200), usd(400)],
			autoApproveMaxLimitMicros: usd(800),
			minRequestPercent: 40,
			timezone: "UTC",
			expectedVersion: 3,
		});
		// Nothing saved yet reads as version 0.
		expect(checkForm(toForm(business), business).payload?.expectedVersion).toBe(
			0,
		);
	});

	it("says what is wrong, in words, and sends nothing", () => {
		const form = toForm(developer);
		const bad = checkForm(
			{
				...form,
				startingLimit: "0",
				ceiling: "lots",
				amounts: ["100", "x"],
				minPercent: "100",
			},
			developer,
		);
		expect(bad.payload).toBeUndefined();
		expect(bad.errors.startingLimit).toMatch(/above zero/);
		expect(bad.errors.ceiling).toMatch(/dollar amount/);
		expect(bad.errors.amounts).toMatch(/"x" is not a dollar amount/);
		expect(bad.errors.minPercent).toMatch(/0 to 99/);
	});

	it("wants 1 to 6 amounts, smallest first, no repeats", () => {
		const form = toForm(developer);
		const amounts = (list: string[]) =>
			checkForm({ ...form, amounts: list }, developer).errors.amounts;
		expect(amounts([])).toMatch(/at least one/);
		expect(amounts(["200", "100"])).toMatch(/smallest to largest/);
		expect(amounts(["100", "100"])).toMatch(/smallest to largest/);
		expect(amounts(["0"])).toMatch(/above zero/);
		expect(amounts(["1", "2", "3", "4", "5", "6", "7"])).toMatch(/at most 6/);
		expect(amounts(["50"])).toBeUndefined();
		expect(amounts(["1", "2", "3", "4", "5", "6"])).toBeUndefined();
	});

	it("allows an approve-at-once line of 0 and warns about settings that look wrong", () => {
		const form = toForm(developer);
		const zero = checkForm({ ...form, ceiling: "0" }, developer);
		expect(zero.payload?.autoApproveMaxLimitMicros).toBe("0");
		expect(zero.warnings.join(" ")).toMatch(
			/every request will go to approvers/,
		);
		expect(
			checkForm({ ...form, startingLimit: "900" }, developer).warnings.join(
				" ",
			),
		).toMatch(/starting limit is above the approve-at-once line/);
		expect(
			checkForm({ ...form, minPercent: "0" }, developer).warnings.join(" "),
		).toMatch(/before using any of their limit/);
		expect(checkForm(form, developer).warnings).toEqual([]);
	});

	it("can switch limits off and still validates the rest", () => {
		const form = { ...toForm(developer), enabled: false };
		const check = checkForm(form, developer);
		expect(check.payload?.enabled).toBe(false);
		expect(check.payload?.startingLimitMicros).toBe(usd(400));
	});
});

describe("what a person will be offered", () => {
	const show = (rows: ReturnType<typeof offerRows>) =>
		rows.map((row) => [
			Number(row.fromMicros) / 1e6,
			Number(row.amountMicros) / 1e6,
			Number(row.newLimitMicros) / 1e6,
			row.instant,
		]);

	it("Developer: all three amounts at once from $400, none at $800", () => {
		expect(show(offerRows(toForm(developer)))).toEqual([
			[400, 100, 500, true],
			[400, 200, 600, true],
			[400, 400, 800, true],
			[800, 100, 900, false],
			[800, 200, 1000, false],
			[800, 400, 1200, false],
		]);
	});

	it("Business: from $200, then from the top limit still approved at once ($500)", () => {
		expect(show(offerRows(toForm(business)))).toEqual([
			[200, 50, 250, true],
			[200, 100, 300, true],
			[200, 200, 400, true],
			[500, 50, 550, false],
			[500, 100, 600, false],
			[500, 200, 700, false],
		]);
	});

	it("follows the form as it is edited", () => {
		const form = toForm(developer);
		// A higher line makes more of the table instant.
		const rows = offerRows({ ...form, ceiling: "1000" });
		expect(
			rows
				.filter((row) => row.fromMicros === usd(400))
				.every((row) => row.instant),
		).toBe(true);
		expect(rows.some((row) => row.fromMicros === usd(1000))).toBe(true);
		// A line below the starting limit: only the first group, none instant.
		const never = offerRows({ ...form, ceiling: "300" });
		expect(never).toHaveLength(3);
		expect(never.every((row) => !row.instant)).toBe(true);
		// Step sizes that do not land on the line stop short of it.
		const odd = offerRows({ ...form, amounts: ["150", "300"], ceiling: "800" });
		expect(odd.map((row) => Number(row.fromMicros) / 1e6)).toEqual([
			400, 400, 700, 700,
		]);
	});

	it("shows nothing until the form is valid", () => {
		const form = toForm(developer);
		expect(offerRows({ ...form, startingLimit: "x" })).toEqual([]);
		expect(offerRows({ ...form, ceiling: "" })).toEqual([]);
		expect(offerRows({ ...form, amounts: [] })).toEqual([]);
		expect(offerRows({ ...form, amounts: ["100", "0"] })).toEqual([]);
	});
});

describe("the warnings shared by both editions", () => {
	it("reads the saved warnings, a blank meaning off", () => {
		expect(toSharedForm(shared)).toEqual({
			first: "85",
			second: "95",
			showRequestAction: true,
		});
		expect(
			toSharedForm({
				...shared,
				firstWarningPercent: null,
				secondWarningPercent: null,
			}),
		).toEqual({ first: "", second: "", showRequestAction: true });
		expect(sharedDirty(toSharedForm(shared), shared)).toBe(false);
		expect(sharedDirty({ ...toSharedForm(shared), second: "97" }, shared)).toBe(
			true,
		);
	});

	it("builds the payload, sending null for a warning that is off", () => {
		expect(checkShared(toSharedForm(shared), shared).payload).toEqual({
			firstWarningPercent: 85,
			secondWarningPercent: 95,
			showRequestAction: true,
			expectedVersion: 1,
		});
		expect(
			checkShared({ first: "", second: "90", showRequestAction: false }, shared)
				.payload,
		).toEqual({
			firstWarningPercent: null,
			secondWarningPercent: 90,
			showRequestAction: false,
			expectedVersion: 1,
		});
	});

	it("keeps them in range and in order", () => {
		const check = (first: string, second: string) =>
			checkShared({ first, second, showRequestAction: true }, shared);
		expect(check("49", "95").errors.first).toMatch(/50 to 94/);
		expect(check("95", "99").errors.first).toMatch(/50 to 94/);
		expect(check("85", "100").errors.second).toMatch(/51 to 99/);
		expect(check("90", "90").errors.second).toMatch(/above the first/);
		expect(check("92", "85").errors.second).toMatch(/above the first/);
		expect(check("abc", "").errors.first).toMatch(/whole number/);
		expect(check("90", "95").payload).toBeDefined();
		expect(check("", "").payload).toMatchObject({
			firstWarningPercent: null,
			secondWarningPercent: null,
		});
	});
});

describe("one person's own limit", () => {
	const ceiling = usd(800);

	it("reads dollars and sends whole micros", () => {
		expect(checkPersonLimit("1000", ceiling).limitMicros).toBe(usd(1000));
		expect(checkPersonLimit("$1,250.50", ceiling).limitMicros).toBe(
			usd(1250.5),
		);
		expect(checkPersonLimit(" 600 ", ceiling)).toEqual({
			limitMicros: usd(600),
			warnings: [],
		});
	});

	it("says what is wrong, and sends nothing", () => {
		for (const bad of ["", "abc", "0", "-5", "12.345", "1e3"]) {
			const check = checkPersonLimit(bad, ceiling);
			expect(check.limitMicros, bad).toBeUndefined();
			expect(check.error, bad).toMatch(/above zero/);
		}
		const tooMuch = checkPersonLimit("1000000.01", ceiling);
		expect(tooMuch.error).toMatch(/1,000,000/);
		expect(tooMuch.limitMicros).toBeUndefined();
		expect(checkPersonLimit("1000000", ceiling).limitMicros).toBe(
			usd(1_000_000),
		);
	});

	it("warns when no request from this person could be approved at once", () => {
		// Below the line, some requests still fit under it.
		expect(checkPersonLimit("799", ceiling).warnings).toEqual([]);
		// At or above it, none can.
		for (const text of ["800", "801", "5000"]) {
			const check = checkPersonLimit(text, ceiling);
			expect(check.limitMicros, text).toBeDefined();
			expect(check.warnings.join(" "), text).toMatch(
				/at or above the approve-at-once line \(\$800\).*go to approvers/,
			);
		}
	});

	it("still accepts a limit when the line is unknown", () => {
		expect(checkPersonLimit("100", "nonsense").limitMicros).toBe(usd(100));
	});

	it("writes money for a sentence", () => {
		expect(formatDollars(usd(800))).toBe("$800");
		expect(formatDollars(usd(1_250_000))).toBe("$1,250,000");
		expect(formatDollars(usd(1_234))).toBe("$1,234");
		expect(formatDollars(usd(999))).toBe("$999");
		expect(formatDollars(usd(42.5))).toBe("$42.50");
		expect(formatDollars("nonsense")).toBe("$0");
	});
});
