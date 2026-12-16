/**
 * Raw CDP session (M7, ADR-10/ADR-29) — tabs, request observation, and
 * cache off. It also retains an opt-in Fetch navigation-block helper for
 * low-level users and tests. Production recording does not enable that
 * helper: manual traffic is forwarded and flagged under ADR-9.
 *
 * The WebSocket transport (CdpConnection, connectCdp, devtools discovery)
 * lives in ./cdp_connection.js and is re-exported here, so every existing
 * `import ... from "./cdp.js"` keeps working unchanged.
 */

export * from "./cdp_connection.js";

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
 * @typedef {Object} BrowserSessionOptions
 * @property {import("./cdp_connection.js").CdpConnection} connection
 * @property {(url: string) => boolean} [isInScope] - opt-in helper only;
 *   when it returns false a Document request is failed. Absent = observation
 *   only, no Fetch.enable (the production recorder configuration, ADR-29).
 * @property {(info: CdpRequestInfo) => void} [onRequest] - every HTTP(S)
 *   request the browser is about to send (feeds the correlator)
 * @property {(info: NavBlockedInfo) => void} [onNavBlocked]
 */

/**
 * Browser-level CDP session: tracks tabs, auto-attaches to pages, observes
 * requests, and disables cache. Supplying `isInScope` opts into the separate
 * best-effort, fail-open Fetch navigation helper; production leaves it absent
 * so tier-1 proxy forwarding (ADR-9/ADR-29) is never blocked.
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
	 * Optional helper's document-stage pause: out-of-scope navigations are
	 * failed with BlockedByClient (reported via onNavBlocked), everything else
	 * continues untouched. Production never arms this pause path (ADR-29).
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
