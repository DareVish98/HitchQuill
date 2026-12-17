import * as vscode from "vscode";

/** A cloud task started from a chat has ended. The chat that started it puts
 * a line in its transcript; the app also shows a notification. */
export const cloudTaskEnded = new vscode.EventEmitter<{
	chatId: string;
	taskId: string;
	message: string;
	/** What the chat's model is told so it answers the person about it. Absent
	 * for an ending that needs no answer (a task the person cancelled). */
	wake?: string;
}>();

/** A task started from a chat is waiting for the person to approve something
 * it wants to do (a command, usually). The chat asks them where they are. */
export const cloudApprovalAsked = new vscode.EventEmitter<{
	chatId: string;
	taskId: string;
	requestId: string;
	title: string;
	/** What it wants to do, with anything secret hidden. */
	summary: string;
	/** What "always" would allow for the rest of the task, when it offers one. */
	always?: string;
}>();

/** The request was answered (here or in Review) or the task moved on: any card
 * still asking is settled. */
export const cloudApprovalSettled = new vscode.EventEmitter<{
	/** The chat that started the task, when known. */
	chatId?: string;
	taskId: string;
	requestId: string;
	/** What was decided here, for the chat's transcript; absent when the
	 * request simply went away (timed out, or the task ended). */
	decision?: "approve" | "deny";
	always?: boolean;
	summary?: string;
}>();
