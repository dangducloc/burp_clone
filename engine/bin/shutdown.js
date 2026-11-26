// Graceful shutdown.
//
// Without a signal handler a killed engine loses the writes the batch
// writer had queued and leaves its write-ahead log behind un-checkpointed
// (a 43 MB WAL was found on disk after one hard kill). The handlers below
// flush the writer, close the proxy and close the database, so the project
// file is consistent when the process goes away.

/**
 * Installs SIGINT/SIGTERM handlers that run `close` once and then exit.
 *
 * @param {() => void | Promise<void>} close - graceful shutdown routine
 * @param {{ onExit?: () => void }} [opts] - `onExit` runs synchronously on
 *   process exit (last-resort flush; it cannot await anything)
 * @returns {() => void} removes the handlers again
 */
export function installShutdownHandlers(close, opts = {}) {
	let closing = false;
	/**
	 * @param {NodeJS.Signals} signal
	 */
	const handle = (signal) => {
		if (closing) return;
		closing = true;
		void Promise.resolve()
			.then(() => close())
			.catch((err) => {
				console.error(
					`shutdown failed (${signal}):`,
					err instanceof Error ? err.message : String(err),
				);
			})
			.finally(() => {
				process.exit(0);
			});
	};
	const onSigint = () => handle("SIGINT");
	const onSigterm = () => handle("SIGTERM");
	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);
	if (opts.onExit !== undefined) {
		process.on("exit", () => {
			try {
				opts.onExit?.();
			} catch {
				// the process is going away anyway
			}
		});
	}
	return () => {
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
	};
}
