/**
 * Minimal raw CDP WebSocket client (M7, ADR-10) — the transport half of the
 * CDP layer. Speaks the DevTools WebSocket protocol directly with Node's
 * built-in global WebSocket: no Playwright, no extra dependencies. The socket
 * is injectable so tests drive the session with synthetic protocol traffic and
 * no real browser. Session logic (tabs, request observation, Fetch blocking)
 * lives in ./cdp.js, which re-exports this module.
 */

/**
 * Minimal WebSocket surface CdpConnection needs — the global
 * WebSocket (undici) satisfies it.
 * @typedef {Object} CdpSocket
 * @property {(data: string) => void} send
 * @property {() => void} close
 * @property {(type: "message" | "close" | "error", listener: (ev: unknown) => void) => void} addEventListener
 */

/**
 * @param {number} port - DevTools HTTP port (bound to 127.0.0.1)
 * @param {(url: string) => Promise<{ok: boolean, status: number, json(): Promise<unknown>}>} [fetchFn]
 * @returns {Promise<string>} browser-level webSocketDebuggerUrl
 */
export async function discoverDevtoolsUrl(port, fetchFn = fetch) {
	const res = await fetchFn(`http://127.0.0.1:${port}/json/version`);
	if (!res.ok) throw new Error(`devtools http ${res.status}`);
	const info = /** @type {{ webSocketDebuggerUrl?: unknown }} */ (
		await res.json()
	);
	if (typeof info.webSocketDebuggerUrl !== "string") {
		throw new Error("devtools endpoint missing webSocketDebuggerUrl");
	}
	return info.webSocketDebuggerUrl;
}

/**
 * Waits for the freshly launched browser to bring its DevTools
 * endpoint up, then resolves the WebSocket URL.
 * @param {number} port
 * @param {{ tries?: number, intervalMs?: number }} [opts]
 * @returns {Promise<string>}
 */
export async function waitForDevtoolsUrl(port, opts = {}) {
	const tries = opts.tries ?? 40;
	const intervalMs = opts.intervalMs ?? 250;
	let lastError = new Error("devtools endpoint did not come up");
	for (let i = 0; i < tries; i++) {
		try {
			return await discoverDevtoolsUrl(port);
		} catch (e) {
			lastError = /** @type {Error} */ (e);
			await new Promise((r) => setTimeout(r, intervalMs));
		}
	}
	throw lastError;
}

/**
 * One WebSocket to the browser-level DevTools endpoint: routes command
 * ids to pending replies, dispatches events (method + optional
 * per-target sessionId) to subscribers.
 */
export class CdpConnection {
	/** @param {CdpSocket} socket - already open */
	constructor(socket) {
		this.socket = socket;
		this.nextId = 1;
		/** @type {Map<number, {resolve: (v: any) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout>}>} */
		this.pending = new Map();
		/** @type {Map<string, Set<(params: any, sessionId?: string) => void>>} */
		this.handlers = new Map();
		/** @type {Array<() => void>} */
		this.closeCallbacks = [];
		this.closed = false;
		socket.addEventListener("message", (ev) => this.handleMessage(ev));
		socket.addEventListener("close", () => this.handleClose());
		socket.addEventListener("error", () => this.handleClose());
	}

	/**
	 * @param {unknown} ev
	 */
	handleMessage(ev) {
		const data = /** @type {{ data?: unknown }} */ (ev)?.data;
		if (typeof data !== "string") return;
		let msg;
		try {
			msg = JSON.parse(data);
		} catch {
			return; // a malformed frame never breaks the connection
		}
		if (typeof msg.id === "number") {
			const entry = this.pending.get(msg.id);
			if (entry === undefined) return;
			this.pending.delete(msg.id);
			clearTimeout(entry.timer);
			if (msg.error !== undefined) {
				entry.reject(
					new Error(
						`cdp ${msg.error.message ?? "error"} (code ${msg.error.code ?? "?"})`,
					),
				);
			} else {
				entry.resolve(msg.result ?? {});
			}
			return;
		}
		const set = this.handlers.get(msg.method);
		if (set !== undefined) {
			for (const cb of set) {
				try {
					cb(msg.params ?? {}, msg.sessionId);
				} catch {
					// one bad subscriber never kills the event loop
				}
			}
		}
	}

	handleClose() {
		if (this.closed) return;
		this.closed = true;
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(new Error("cdp connection closed"));
		}
		this.pending.clear();
		for (const cb of this.closeCallbacks) cb();
	}

	/**
	 * Sends a command; resolves with the CDP `result` object. Timeouts
	 * keep a dead browser from leaking promises.
	 * @param {string} method
	 * @param {Record<string, unknown>} [params]
	 * @param {string} [sessionId] - per-target session (flatten mode)
	 * @param {number} [timeoutMs] - default 10000
	 * @returns {Promise<any>}
	 */
	send(method, params = {}, sessionId, timeoutMs = 10000) {
		if (this.closed) return Promise.reject(new Error("cdp connection closed"));
		return new Promise((resolve, reject) => {
			const id = this.nextId++;
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`cdp ${method} timed out`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.socket.send(
				JSON.stringify(
					sessionId === undefined
						? { id, method, params }
						: { id, method, params, sessionId },
				),
			);
		});
	}

	/**
	 * @param {string} method
	 * @param {(params: any, sessionId?: string) => void} cb
	 * @returns {() => void} unsubscribe
	 */
	on(method, cb) {
		let set = this.handlers.get(method);
		if (set === undefined) {
			set = new Set();
			this.handlers.set(method, set);
		}
		set.add(cb);
		return () => {
			set?.delete(cb);
		};
	}

	/** @param {() => void} cb - invoked once the socket closes */
	onClose(cb) {
		if (this.closed) cb();
		else this.closeCallbacks.push(cb);
	}

	close() {
		if (!this.closed) this.socket.close();
	}
}

/**
 * Connects to a DevTools WebSocket URL with the global WebSocket.
 * @param {string} wsUrl
 * @returns {Promise<CdpConnection>}
 */
export async function connectCdp(wsUrl) {
	if (typeof WebSocket === "undefined") {
		throw new Error("global WebSocket unavailable (needs Node >= 22)");
	}
	const socket = new WebSocket(wsUrl);
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", () => resolve(undefined), { once: true });
		socket.addEventListener(
			"error",
			() => reject(new Error("cdp ws connect failed")),
			{
				once: true,
			},
		);
	});
	return new CdpConnection(
		/** @type {CdpSocket} */ (/** @type {unknown} */ (socket)),
	);
}
