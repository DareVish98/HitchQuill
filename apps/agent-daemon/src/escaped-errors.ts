/**
 * The daemon runs under Electron's Node (ELECTRON_RUN_AS_NODE=1), where an
 * unhandled rejection or uncaught exception goes through Electron's own
 * fatal-error path and aborts the whole process. One escaped rejection from a
 * single request's own cleanup work would then take down every session the
 * daemon is serving, in stdio mode and in socket mode alike. Log it and keep
 * running: each such error is scoped to one request's async chain.
 */

let installed = false;

/** A write to a pipe or socket whose other end is gone. */
export function isClosedPipe(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return (
		code === "EPIPE" ||
		code === "ERR_STREAM_DESTROYED" ||
		code === "ERR_STREAM_WRITE_AFTER_END" ||
		code === "ECONNRESET"
	);
}

/** What to do with an error nothing caught; exported for tests. */
export function reportEscapedError(
	kind: string,
	error: unknown,
	onClosedPipe?: () => void,
): void {
	if (isClosedPipe(error)) {
		// stdio mode: the client is gone, so the daemon is too. Socket mode has
		// no single client, so a closed pipe is just one client leaving.
		onClosedPipe?.();
		return;
	}
	if (process.stderr.destroyed || !process.stderr.writable) return;
	const detail =
		error instanceof Error ? (error.stack ?? error.message) : String(error);
	process.stderr.write(`[hitchquill-daemon] ${kind}: ${detail}\n`);
}

/** Installs the process-wide handlers once; later calls only change nothing. */
export function installEscapedErrorHandlers(onClosedPipe?: () => void): void {
	if (installed) return;
	installed = true;
	process.on("unhandledRejection", (reason) =>
		reportEscapedError("unhandled rejection", reason, onClosedPipe),
	);
	process.on("uncaughtException", (error) =>
		reportEscapedError("uncaught exception", error, onClosedPipe),
	);
}

/** For `void promise.catch(logFailure("what"))`: log and carry on. */
export const logFailure = (what: string) => (error: unknown) =>
	reportEscapedError(`${what} failed`, error);
