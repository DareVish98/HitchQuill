import { decodeGlyphs, type Font } from "./pdf-fonts.js";
import { layoutText, type TextRun } from "./pdf-layout.js";
import {
	isName,
	isOperator,
	isString,
	Parser,
	type PdfValue,
} from "./pdf-parser.js";

/** An affine matrix [a b c d e f], applied to row vectors as PDF does. */
export type Matrix = [number, number, number, number, number, number];

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** `first` applied, then `second`. */
export function multiply(first: Matrix, second: Matrix): Matrix {
	const [a1, b1, c1, d1, e1, f1] = first;
	const [a2, b2, c2, d2, e2, f2] = second;
	return [
		a1 * a2 + b1 * c2,
		a1 * b2 + b1 * d2,
		c1 * a2 + d1 * c2,
		c1 * b2 + d1 * d2,
		e1 * a2 + f1 * c2 + e2,
		e1 * b2 + f1 * d2 + f2,
	];
}

/** What a content stream can look up: fonts, and form XObjects drawn with Do. */
export type ContentContext = {
	fontFor: (name: string) => Font | undefined;
	/** True when the read has run out of time or size allowance: stop at once. */
	exhausted?: () => boolean;
	form?: (
		name: string,
	) => { content: string; matrix: Matrix; context: ContentContext } | undefined;
};

type State = {
	ctm: Matrix;
	font: Font | undefined;
	size: number;
	charSpace: number;
	wordSpace: number;
	scale: number;
	leading: number;
	rise: number;
};

const MAX_FORM_DEPTH = 4;
const MAX_TOKENS = 5_000_000;

const numeric = (value: PdfValue | undefined): number =>
	typeof value === "number" ? value : 0;

/**
 * The positioned text a content stream shows. The text matrix, the current
 * transformation matrix and the text state (spacing, scale, leading, rise,
 * font size) are tracked so every shown string lands at its real place on the
 * page, with a width taken from the font's advances.
 */
export function contentRuns(
	content: string,
	context: ContentContext,
	base: Matrix = IDENTITY,
	depth = 0,
): { runs: TextRun[]; lost: boolean } {
	const parser = new Parser(content);
	const operands: PdfValue[] = [];
	const runs: TextRun[] = [];
	const stack: State[] = [];
	let state: State = {
		ctm: base,
		font: undefined,
		size: 0,
		charSpace: 0,
		wordSpace: 0,
		scale: 1,
		leading: 0,
		rise: 0,
	};
	let textMatrix: Matrix = IDENTITY;
	let lineMatrix: Matrix = IDENTITY;
	let lost = false;

	const moveLine = (tx: number, ty: number) => {
		lineMatrix = multiply([1, 0, 0, 1, tx, ty], lineMatrix);
		textMatrix = lineMatrix;
	};

	/** Shows one string: records its run and moves the text matrix on. */
	const show = (bytes: Buffer) => {
		const decoded = decodeGlyphs(state.font, bytes);
		lost = lost || decoded.lost;
		let advance = 0;
		let text = "";
		for (const glyph of decoded.glyphs) {
			const space =
				glyph.code === 32 && (state.font?.codeBytes ?? 1) === 1
					? state.wordSpace
					: 0;
			advance +=
				((glyph.advance / 1000) * state.size + state.charSpace + space) *
				state.scale;
			text += glyph.text;
		}
		const m = multiply(textMatrix, state.ctm);
		const horizontal = Math.abs(m[0]) >= Math.abs(m[1]);
		if (text && horizontal)
			runs.push({
				text,
				x: state.rise * m[2] + m[4],
				y: state.rise * m[3] + m[5],
				width: Math.abs(advance) * Math.hypot(m[0], m[1]),
				size: Math.abs(state.size) * Math.hypot(m[2], m[3]),
			});
		textMatrix = multiply([1, 0, 0, 1, advance, 0], textMatrix);
	};

	/** A kerning adjustment inside a TJ array, in thousandths of the size. */
	const kern = (amount: number) => {
		textMatrix = multiply(
			[1, 0, 0, 1, (-amount / 1000) * state.size * state.scale, 0],
			textMatrix,
		);
	};

	let at = 0;
	for (let guard = 0; guard < MAX_TOKENS; guard++) {
		if (parser.exhausted || (guard % 4096 === 0 && context.exhausted?.())) {
			lost = true;
			break;
		}
		const read = parser.value(at);
		if (!read) {
			// A stray delimiter: step over it rather than stopping.
			const next = parser.skip(at);
			if (next >= content.length) break;
			at = next + 1;
			continue;
		}
		at = read.end;
		if (!isOperator(read.value)) {
			operands.push(read.value);
			if (operands.length > 64) operands.shift();
			continue;
		}
		const value = (index: number) => numeric(operands.at(index));
		switch (read.value.op) {
			case "q":
				stack.push({ ...state });
				break;
			case "Q": {
				const previous = stack.pop();
				if (previous) state = previous;
				break;
			}
			case "cm":
				state.ctm = multiply(
					[value(-6), value(-5), value(-4), value(-3), value(-2), value(-1)],
					state.ctm,
				);
				break;
			case "BT":
				textMatrix = IDENTITY;
				lineMatrix = IDENTITY;
				break;
			case "Tf": {
				const name = operands.at(-2);
				state.font = isName(name) ? context.fontFor(name.name) : undefined;
				state.size = value(-1);
				break;
			}
			case "Tc":
				state.charSpace = value(-1);
				break;
			case "Tw":
				state.wordSpace = value(-1);
				break;
			case "Tz":
				state.scale = value(-1) / 100;
				break;
			case "TL":
				state.leading = value(-1);
				break;
			case "Ts":
				state.rise = value(-1);
				break;
			case "Td":
				moveLine(value(-2), value(-1));
				break;
			case "TD":
				state.leading = -value(-1);
				moveLine(value(-2), value(-1));
				break;
			case "T*":
				moveLine(0, -state.leading);
				break;
			case "Tm":
				lineMatrix = [
					value(-6),
					value(-5),
					value(-4),
					value(-3),
					value(-2),
					value(-1),
				];
				textMatrix = lineMatrix;
				break;
			case "Tj": {
				const text = operands.at(-1);
				if (isString(text)) show(text.bytes);
				break;
			}
			case "'":
			case '"': {
				if (read.value.op === '"') {
					state.wordSpace = value(-3);
					state.charSpace = value(-2);
				}
				moveLine(0, -state.leading);
				const text = operands.at(-1);
				if (isString(text)) show(text.bytes);
				break;
			}
			case "TJ": {
				const array = operands.at(-1);
				if (Array.isArray(array))
					for (const item of array) {
						if (isString(item)) show(item.bytes);
						else if (typeof item === "number") kern(item);
					}
				break;
			}
			case "Do": {
				const name = operands.at(-1);
				const form =
					isName(name) && depth < MAX_FORM_DEPTH
						? context.form?.(name.name)
						: undefined;
				if (form) {
					const inner = contentRuns(
						form.content,
						form.context,
						multiply(form.matrix, state.ctm),
						depth + 1,
					);
					// A loop, not push(...runs): a form with very many runs would
					// overflow the stack as call arguments.
					for (const run of inner.runs) runs.push(run);
					lost = lost || inner.lost;
				}
				break;
			}
			default:
		}
		operands.length = 0;
	}
	return { runs, lost };
}

/** The readable text a content stream shows. */
export function contentText(
	content: string,
	fontFor: (name: string) => Font | undefined,
): { text: string; lost: boolean } {
	const { runs, lost } = contentRuns(content, { fontFor });
	return { text: layoutText(runs), lost };
}
