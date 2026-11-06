/**
 * Minimal raw CDP client (M7, ADR-10). Speaks the DevTools WebSocket
 * protocol directly with Node's built-in global WebSocket — no
 * Playwright, no extra dependencies. Deliberately limited to the four
 * domains M7 needs: Target (tabs), Network (request observation +
 * cache off), Page (frame info), Fetch (out-of-scope navigation
 * blocking). The socket is injectable so tests drive the session with
 * synthetic protocol traffic and no real browser.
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
 * @typedef {Object} CdpRequestInfo
 * @property {string | null} tabId - CDP targetId of the owning tab
 * @property {string | null} frameId
 * @property {string | null} requestId
 * @property {string} url
 * @property {string} method
 * @property {string | null} resourceType
 * @property {unknown} initiator - CDP initiator object
 */

/**
 * @typedef {Object} NavBlockedInfo
 * @property {string | null} tabId
 * @property {string | null} frameId
 * @property {string} url
 * @property {string} method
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

/**
 * @typedef {Object} BrowserSessionOptions
 * @property {CdpConnection} connection
 * @property {(url: string) => boolean} [isInScope] - URL-level scope test;
 *   when it returns false a Document request is failed. Absent = allow all.
 * @property {(info: CdpRequestInfo) => void} [onRequest] - every HTTP(S)
 *   request the browser is about to send (feeds the correlator)
 * @property {(info: NavBlockedInfo) => void} [onNavBlocked]
 */

/**
 * Browser-level CDP session: tracks tabs, auto-attaches to pages,
 * observes requests, disables cache, and blocks out-of-scope document
 * navigations via the Fetch domain. Scope blocking is best-effort and
 * fails open — tier-1 proxy forwarding (ADR-9) must never break.
 */
export class CdpBrowserSession {
	/** @param {BrowserSessionOptions} opts */
	constructor(opts) {
		this.connection = opts.connection;
		this.isInScope = opts.isInScope;
		this.onRequest = opts.onRequest;
		this.onNavBlocked = opts.onNavBlocked;
		/** @type {Map<string, { targetId: string, url: string, title: string }>} */
		this.pages = new Map();
		/** @type {Map<string, string>} sessionId -> targetId */
		this.sessionToTab = new Map();
	}

	/** Live tab list (CDP targets of type "page"). */
	tabs() {
		return [...this.pages.values()];
	}

	async start() {
		const conn = this.connection;
		conn.on("Target.targetCreated", (p) => this.upsertTarget(p.targetInfo));
		conn.on("Target.targetInfoChanged", (p) => this.upsertTarget(p.targetInfo));
		conn.on("Target.targetDestroyed", (p) => this.pages.delete(p.targetId));
		conn.on("Target.attachedToTarget", (p) => {
			void this.attached(p);
		});
		conn.on("Target.detachedFromTarget", (p) => {
			this.sessionToTab.delete(p.sessionId);
		});
		conn.on("Network.requestWillBeSent", (p, sessionId) => {
			this.requestWillBeSent(p, sessionId);
		});
		conn.on("Fetch.requestPaused", (p, sessionId) => {
			void this.requestPaused(p, sessionId);
		});
		await conn.send("Target.setDiscoverTargets", { discover: true });
		await conn.send("Target.setAutoAttach", {
			autoAttach: true,
			waitForDebuggerOnStart: false,
			flatten: true,
		});
	}

	/** @param {any} info */
	upsertTarget(info) {
		if (info?.type !== "page" || typeof info.targetId !== "string") return;
		this.pages.set(info.targetId, {
			targetId: info.targetId,
			url: info.url ?? "",
			title: info.title ?? "",
		});
	}

	/** @param {any} p */
	async attached(p) {
		const sessionId = p?.sessionId;
		const targetInfo = p?.targetInfo;
		if (
			typeof sessionId !== "string" ||
			!targetInfo ||
			(targetInfo.type !== "page" && targetInfo.type !== "iframe")
		) {
			return;
		}
		this.sessionToTab.set(sessionId, targetInfo.targetId);
		try {
			await this.connection.send("Network.enable", {}, sessionId);
			await this.connection.send(
				"Network.setCacheDisabled",
				{
					cacheDisabled: true,
				},
				sessionId,
			);
			await this.connection.send("Page.enable", {}, sessionId);
			if (this.isInScope !== undefined) {
				await this.connection.send(
					"Fetch.enable",
					{ patterns: [{ requestStage: "Request", resourceType: "Document" }] },
					sessionId,
				);
			}
		} catch {
			// target may have gone away mid-attach; nothing to observe then
		}
	}

	/** @param {any} p @param {string | undefined} sessionId */
	requestWillBeSent(p, sessionId) {
		if (this.onRequest === undefined) return;
		const url = p?.request?.url;
		if (typeof url !== "string" || !/^https?:/i.test(url)) return;
		this.onRequest({
			tabId:
				sessionId === undefined
					? null
					: (this.sessionToTab.get(sessionId) ?? null),
			frameId: typeof p.frameId === "string" ? p.frameId : null,
			requestId: typeof p.requestId === "string" ? p.requestId : null,
			url,
			method: typeof p?.request?.method === "string" ? p.request.method : "GET",
			resourceType: typeof p.type === "string" ? p.type : null,
			initiator: p.initiator ?? null,
		});
	}

	/**
	 * Document-stage pause: out-of-scope navigations are failed with
	 * BlockedByClient (recorded by the caller via onNavBlocked),
	 * everything else continues untouched.
	 * @param {any} p @param {string | undefined} sessionId
	 */
	async requestPaused(p, sessionId) {
		const requestId = p?.requestId;
		const url = p?.request?.url;
		if (typeof requestId !== "string") return;
		let outOfScope = false;
		if (typeof url === "string" && this.isInScope !== undefined) {
			try {
				outOfScope = !this.isInScope(url);
			} catch {
				outOfScope = false; // fail open: never leave a pause hanging
			}
		}
		try {
			if (outOfScope) {
				await this.connection.send(
					"Fetch.failRequest",
					{ requestId, errorReason: "BlockedByClient" },
					sessionId,
				);
				this.onNavBlocked?.({
					tabId:
						sessionId === undefined
							? null
							: (this.sessionToTab.get(sessionId) ?? null),
					frameId: typeof p.frameId === "string" ? p.frameId : null,
					url,
					method:
						typeof p?.request?.method === "string" ? p.request.method : "GET",
				});
			} else {
				await this.connection.send(
					"Fetch.continueRequest",
					{ requestId },
					sessionId,
				);
			}
		} catch {
			// page closed mid-pause: nothing to block or continue
		}
	}

	/**
	 * Navigates the first live page tab to `url`. Chromium treats the
	 * command-line URL as best-effort — the startup navigation may never
	 * run at all — so Open Browser drives the navigation over CDP.
	 * @param {string} url
	 */
	async navigate(url) {
		const deadline = Date.now() + 5000;
		for (;;) {
			const page = [...this.pages.values()][0];
			const entry = [...this.sessionToTab.entries()].find(
				([, targetId]) => page !== undefined && targetId === page.targetId,
			);
			if (page !== undefined && entry !== undefined) {
				await this.connection.send("Page.navigate", { url }, entry[0]);
				return;
			}
			if (Date.now() > deadline) {
				throw new Error("no attached browser tab to navigate");
			}
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	}

	async close() {
		this.connection.close();
	}
}
