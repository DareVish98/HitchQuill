import { randomUUID } from "node:crypto";

/** A question for a person, answered with one of its buttons. */
export type Question = {
	title: string;
	detail?: string;
	buttons: string[];
	tone: "info" | "warning" | "error";
};

/**
 * Asks a yes/no question inside a webview (see media/inline-confirm.mjs), so a
 * confirmation does not open a window of its own and take the focus with it.
 * Resolves with the index of the button chosen, or `undefined` for Cancel,
 * Escape, or a page that went away before it was answered.
 */
export class InlineConfirm {
	private readonly waiting = new Map<
		string,
		(index: number | undefined) => void
	>();

	/** `post` sends a message to the page; false or a throw means it could not. */
	constructor(private readonly post: (message: unknown) => Thenable<boolean>) {}

	ask(question: Question): Promise<number | undefined> {
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			this.waiting.set(id, resolve);
			this.post({ type: "inlineConfirm", id, ...question }).then(
				(delivered) => {
					if (delivered) return;
					this.waiting.delete(id);
					reject(new Error("the page did not take the question"));
				},
				(error) => {
					this.waiting.delete(id);
					reject(error);
				},
			);
		});
	}

	/** True when `message` was an answer, so the caller has nothing more to do with it. */
	handle(message: unknown): boolean {
		const reply = message as
			| { type?: unknown; id?: unknown; index?: unknown }
			| undefined;
		if (reply?.type !== "inlineConfirmResult" || typeof reply.id !== "string")
			return false;
		const resolve = this.waiting.get(reply.id);
		this.waiting.delete(reply.id);
		resolve?.(typeof reply.index === "number" ? reply.index : undefined);
		return true;
	}

	/** The page is gone: every open question is a Cancel. */
	dispose(): void {
		for (const resolve of this.waiting.values()) resolve(undefined);
		this.waiting.clear();
	}
}
