/**
 * A sub-agent's answer is the text it wrote, in order. Text written before a
 * tool call ("I'll check the repo state…") and the report written after the
 * last one are separate passages: joined with nothing between them, a heading
 * ended up mid-line ("…output.## Conclusion") and was shown as plain text.
 * Keep each passage on its own paragraph.
 */
export class SubagentText {
	private text = "";
	private breakBefore = false;

	/** A tool call ends the passage being written. */
	toolCalled(): void {
		if (this.text) this.breakBefore = true;
	}

	add(piece: string): void {
		if (!piece) return;
		if (this.breakBefore && this.text) {
			this.text += this.text.endsWith("\n\n")
				? ""
				: this.text.endsWith("\n")
					? "\n"
					: "\n\n";
		}
		this.breakBefore = false;
		this.text += piece;
	}

	toString(): string {
		return this.text;
	}
}
