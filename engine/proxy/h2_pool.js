/**
 * Upstream HTTP/2 session pool (backlog: HTTP/2, stage 2).
 *
 * Stage 1 built one TLS connection and one `http2.connect` session per
 * request and closed both when the stream settled — a browser loading one
 * page over h2 paid a full handshake per subresource. The pool keeps the
 * negotiated `ClientHttp2Session` per origin (host:port) and hands it to
 * every stream, so h2 multiplexing works the way the browser expects.
 *
 * The pool is a Map, nothing more: health is `closed`/`destroyed` on the
 * session (a GOAWAY, a protocol error, or the origin closing the socket
 * all land there through Node's own session lifecycle), and an idle timer
 * closes sessions no stream is using anymore. Refcounts are the stream
 * lifecycle: `add`/`take` count one active stream each, `release` runs
 * once in the stream's settle path — exactly where the per-request
 * session used to be closed.
 *
 * HTTP/1.1 origins are deliberately not pooled: their branch rides the
 * already-negotiated TLS socket one request at a time (h1.1 has no
 * multiplexing to win) and stays per-request, as in stage 1.
 */

/**
 * @typedef {Object} PooledH2Session
 * @property {import("node:http2").ClientHttp2Session} session
 * @property {number} refs - active streams on this session
 * @property {NodeJS.Timeout | null} idleTimer
 */

/**
 * @param {{ idleMs?: number, maxPerOrigin?: number }} [opts]
 *   idleMs: close a session once no stream has used it for this long
 *   (default 10s); maxPerOrigin: sessions kept per origin (default 4)
 * @returns {{
 *   take(key: string): import("node:http2").ClientHttp2Session | null,
 *   add(key: string, session: import("node:http2").ClientHttp2Session): void,
 *   release(key: string, session: import("node:http2").ClientHttp2Session): void,
 *   close(): void,
 *   size(): number,
 * }}
 */
export function createH2SessionPool(opts = {}) {
	const idleMs = opts.idleMs ?? 10_000;
	const maxPerOrigin = opts.maxPerOrigin ?? 4;
	/** @type {Map<string, PooledH2Session[]>} */
	const pool = new Map();

	/**
	 * A session is healthy while Node keeps it open: not closed, not
	 * destroyed, and past its connect handshake. `connecting` covers the
	 * race where eviction is scheduled but has not run yet.
	 * @param {import("node:http2").ClientHttp2Session} session
	 * @returns {boolean}
	 */
	const healthy = (session) =>
		!session.closed && !session.destroyed && !session.connecting;

	/** @param {string} key @param {PooledH2Session} entry */
	const evict = (key, entry) => {
		if (entry.idleTimer !== null) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		const list = pool.get(key);
		if (list === undefined) return;
		const index = list.indexOf(entry);
		if (index !== -1) list.splice(index, 1);
		if (list.length === 0) pool.delete(key);
	};

	/** @param {PooledH2Session} entry */
	const closeEntry = (entry) => {
		// graceful close: in-flight streams may finish; a session that
		// refuses is torn down by Node's own close path
		entry.session.close();
	};

	return {
		/**
		 * Checks out a healthy session for `key`, or null when none exists.
		 * The caller owns one `release(key, session)` per `take`.
		 * @param {string} key
		 * @returns {import("node:http2").ClientHttp2Session | null}
		 */
		take(key) {
			const list = pool.get(key);
			if (list === undefined) return null;
			for (let i = list.length - 1; i >= 0; i -= 1) {
				const entry = list[i];
				if (healthy(entry.session)) {
					if (entry.idleTimer !== null) {
						clearTimeout(entry.idleTimer);
						entry.idleTimer = null;
					}
					entry.refs += 1;
					return entry.session;
				}
				evict(key, entry);
			}
			return null;
		},

		/**
		 * Registers a freshly connected session with one active stream.
		 * @param {string} key
		 * @param {import("node:http2").ClientHttp2Session} session
		 */
		add(key, session) {
			let list = pool.get(key);
			if (list === undefined) {
				list = [];
				pool.set(key, list);
			}
			/** @type {PooledH2Session} */
			const entry = { session, refs: 1, idleTimer: null };
			list.push(entry);
			// make room: drop idle entries first; a list over the cap with
			// every entry busy shrinks as streams settle and release
			while (list.length > maxPerOrigin) {
				const idle = list.find((e) => e.refs === 0);
				if (idle === undefined) break;
				evict(key, idle);
				closeEntry(idle);
			}
			// GOAWAY, protocol error or the origin closing all land here
			// through Node's session lifecycle ('goaway' precedes 'close')
			const onGone = () => evict(key, entry);
			session.once("goaway", onGone);
			session.once("error", onGone);
			session.once("close", onGone);
		},

		/**
		 * Marks one stream done with the origin's session (the settle path).
		 * The last release starts the idle timer; the timer's close is the
		 * pooling win — the next request within `idleMs` skips the
		 * handshake entirely.
		 * @param {string} key
		 * @param {import("node:http2").ClientHttp2Session} session
		 */
		release(key, session) {
			const list = pool.get(key);
			if (list === undefined) return;
			const entry = list.find((e) => e.session === session);
			if (entry === undefined) return;
			entry.refs = Math.max(0, entry.refs - 1);
			if (entry.refs > 0) return;
			if (!healthy(entry.session)) {
				// the session died while the stream ran — nothing to keep
				evict(key, entry);
				return;
			}
			entry.idleTimer = setTimeout(() => {
				evict(key, entry);
				closeEntry(entry);
			}, idleMs);
		},

		/** Closes every pooled session (bridge shutdown). */
		close() {
			for (const [key, list] of pool) {
				for (const entry of list) {
					evict(key, entry);
					closeEntry(entry);
				}
			}
			pool.clear();
		},

		/** @returns {number} pooled sessions across all origins */
		size() {
			let n = 0;
			for (const list of pool.values()) n += list.length;
			return n;
		},
	};
}
