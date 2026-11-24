// Pending write confirmations (M11, Gate C).
//
// When the agent calls send_request, the tool does NOT send — it parks the
// exact bytes here and the chat stream surfaces a confirmation card. The
// turn blocks on awaitDecision() until the user approves or denies via
// POST /v1/chat/confirmations/:id/decision, or until the timeout elapses
// (auto-deny — a forgotten confirmation must never linger half-open).
// An abort of the owning agent turn (user pressed Stop, SSE dropped)
// auto-denies too: approving a stale card after the turn died must never
// send bytes nobody is watching.
//
// The registry is in-memory by design: a pending confirmation is a live
// conversation state, not a record. The audit trail (requested / approved
// / denied / timed-out) is the durable trace.
const DEFAULT_TIMEOUT_MS = 300_000;

export class Confirmations {
	constructor() {
		/** @type {Map<string, {
		 *   sessionId: number,
		 *   raw: Buffer,
		 *   scheme: "http" | "https",
		 *   port: number | undefined,
		 *   hash: string,
		 *   resolve: (d: { approved: boolean, hash?: string, reason?: string }) => void,
		 *   timer: NodeJS.Timeout,
		 *   signal: AbortSignal | undefined,
		 *   onAbort: (() => void) | undefined,
		 * }>} */
		this.pending = new Map();
		this.nextId = 1;
	}

	/**
	 * Parks a write for user confirmation.
	 * @param {{
	 *   sessionId: number,
	 *   raw: Buffer,
	 *   scheme: "http" | "https",
	 *   port?: number,
	 *   hash: string,
	 * }} entry
	 * @param {number} [timeoutMs]
	 * @param {AbortSignal} [signal] - the agent turn's abort signal; when the
	 *   turn dies the pending write auto-denies ("turn-cancelled")
	 * @returns {{ id: string, decision: Promise<{ approved: boolean, hash?: string, reason?: string }> }}
	 */
	create(
		{ sessionId, raw, scheme, port, hash },
		timeoutMs = DEFAULT_TIMEOUT_MS,
		signal,
	) {
		const id = `c${this.nextId++}`;
		/** @type {(d: { approved: boolean, hash?: string, reason?: string }) => void} */
		let resolve = () => {};
		const decision = new Promise((res) => {
			resolve = res;
		});
		const timer = setTimeout(() => {
			if (this.pending.delete(id)) {
				this.#detach(id);
				resolve({ approved: false, reason: "confirmation-timeout" });
			}
		}, timeoutMs);
		/** Abort of the owning turn beats the timer — same auto-deny path. */
		const onAbort = () => {
			if (this.pending.delete(id)) {
				clearTimeout(timer);
				resolve({ approved: false, reason: "turn-cancelled" });
			}
		};
		if (signal !== undefined) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		this.pending.set(id, {
			sessionId,
			raw,
			scheme,
			port,
			hash,
			resolve: /** @type {any} */ (resolve),
			timer,
			signal,
			onAbort: signal !== undefined ? onAbort : undefined,
		});
		return { id, decision };
	}

	/**
	 * Removes the turn-abort listener once the entry is settled (a human
	 * decision landed or the timer fired) — the signal may outlive the entry.
	 * @param {string} id
	 */
	#detach(id) {
		const entry = this.pending.get(id);
		if (
			entry !== undefined &&
			entry.signal !== undefined &&
			entry.onAbort !== undefined
		) {
			entry.signal.removeEventListener("abort", entry.onAbort);
		}
	}

	/**
	 * Resolves a pending confirmation. Unknown or expired ids are a no-op
	 * (the awaiting tool call resolves itself via the timeout).
	 * @param {string} id
	 * @param {boolean} approved
	 * @returns {boolean} whether a pending confirmation was resolved
	 */
	decide(id, approved) {
		const entry = this.pending.get(id);
		if (entry === undefined) return false;
		clearTimeout(entry.timer);
		this.#detach(id);
		this.pending.delete(id);
		entry.resolve({ approved, ...(approved ? { hash: entry.hash } : {}) });
		return true;
	}

	/**
	 * @param {string} id
	 * @returns {boolean}
	 */
	isPending(id) {
		return this.pending.has(id);
	}

	/**
	 * @param {number} sessionId
	 * @returns {{ id: string, hash: string }[]} pending confirmations of one session
	 */
	listForSession(sessionId) {
		const out = [];
		for (const [id, entry] of this.pending) {
			if (entry.sessionId === sessionId) out.push({ id, hash: entry.hash });
		}
		return out;
	}
}
