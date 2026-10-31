/**
 * Queues write operations and applies them in a single transaction, flushing
 * when the batch is full or the timer fires — so the synchronous
 * better-sqlite3 calls never run per-item on the event loop (ADR-3).
 */
export class BatchWriter {
	/**
	 * @param {import("better-sqlite3").Database} db
	 * @param {{ flushMs?: number, maxBatch?: number }} [opts]
	 */
	constructor(db, opts = {}) {
		this.db = db;
		this.flushMs = opts.flushMs ?? 50;
		this.maxBatch = opts.maxBatch ?? 100;
		/** @type {Array<() => void>} */
		this.queue = [];
		/** @type {NodeJS.Timeout | null} */
		this.timer = null;
	}

	/**
	 * @param {() => void} op - a closure performing one write via the db
	 */
	enqueue(op) {
		this.queue.push(op);
		if (this.queue.length >= this.maxBatch) {
			this.flush();
			return;
		}
		if (this.timer === null) {
			this.timer = setTimeout(() => {
				this.timer = null;
				this.flush();
			}, this.flushMs);
			this.timer.unref();
		}
	}

	/**
	 * Applies all queued operations inside one transaction.
	 * @returns {number} number of operations applied
	 */
	flush() {
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.queue.length === 0) {
			return 0;
		}
		const ops = this.queue;
		this.queue = [];
		this.db.transaction(() => {
			for (const op of ops) {
				try {
					op();
				} catch (error) {
					// one failed write must neither roll back the whole batch
					// nor take the engine down (e.g. a flow deleted while its
					// text row was still queued)
					console.error("BATCH WRITE FAILED:", error);
				}
			}
		})();
		return ops.length;
	}

	/** Flushes any pending operations and stops the timer. */
	stop() {
		this.flush();
	}
}
