import * as vscode from "vscode";

/** Fired with a ticket's key after the editor saved it, so every chat showing
 * that ticket reads it again instead of waiting for its next refresh. */
export const jiraTicketSaved = new vscode.EventEmitter<string>();
