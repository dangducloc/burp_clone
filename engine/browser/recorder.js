/**
 * M7 wiring: one browser session observed end-to-end. Connects the raw
 * CDP session to the engine's own data path — proxy flows arrive on
 * the store bus, CDP requests arrive over WebSocket, the correlator
 * pairs them into `browser_event` rows. The production recorder never
 * blocks by scope: ADR-9/ADR-29 tier-1 means browsed traffic is always
 * forwarded and flagged. No `isInScope` callback is supplied, so CDP
 * Fetch interception is not armed. `navInScope` supports only the
 * optional low-level navigation-block helper; it is not production wiring.
 */

import { matchScope } from "../pipeline/scope.js";
import { bus } from "../store/bus.js";
import { listScopeRules, recordBrowserEvent } from "../store/repo.js";
import { CdpBrowserSession, connectCdp, waitForDevtoolsUrl } from "./cdp.js";
import { FlowCorrelator } from "./correlate.js";

/**
 * URL-level scope test for the optional CDP navigation-block helper.
 * Production `createBrowserRecorder` does not call this helper (ADR-29).
 * With no enabled include rule the optional helper allows everything,
 * matching ADR-9's guarantee that an empty scope never bricks browsing.
 * @param {import("better-sqlite3").Database} db
 * @param {string} url
 * @returns {boolean}
 */
export function navInScope(db, url) {
	const rules = listScopeRules(db);
	if (!rules.some((r) => r.enabled === 1 && r.kind === "include")) return true;
	try {
		const u = new URL(url);
		// hostname without port — scope rules are written against hosts
		// ("^127\.0\.0\.1$"), and u.host would carry ":3000" along
		return matchScope(rules, u.hostname, `${u.pathname}${u.search}`);
	} catch {
		return true; // unparseable URL: never block, never crash
	}
}

/**
 * @typedef {Object} BrowserRecorder
 * @property {() => Array<{ targetId: string, url: string, title: string }>} tabs
 * @property {(url: string) => Promise<void>} navigate
 * @property {() => Promise<void>} close
 */

/**
 * Attaches to the freshly launched browser's DevTools endpoint and
 * records browser events into `browser_event`. Degrades gracefully:
 * if CDP attach fails the caller gets a rejected promise and simply
 * runs without tab context — the proxy is unaffected.
 * @param {{ db: import("better-sqlite3").Database, debugPort: number }} opts
 * @returns {Promise<BrowserRecorder>}
 */
export async function createBrowserRecorder({ db, debugPort }) {
	const correlator = new FlowCorrelator();

	/**
	 * @param {import("./correlate.js").CorrelationMatch | null} match
	 */
	const recordMatch = (match) => {
		if (match === null) return;
		recordBrowserEvent(db, {
			kind: "correlation",
			flowId: match.flowId,
			tabId: match.tabId,
			frameId: match.frameId,
			requestId: match.requestId,
			resourceType: match.resourceType,
			initiator:
				match.initiator === null || match.initiator === undefined
					? null
					: JSON.stringify(match.initiator),
			confidence: match.confidence,
		});
	};

	const session = new CdpBrowserSession({
		connection: await connectCdp(await waitForDevtoolsUrl(debugPort)),
		onRequest: (info) => {
			recordMatch(
				correlator.observeCdpRequest({
					tabId: info.tabId,
					frameId: info.frameId,
					requestId: info.requestId,
					url: info.url,
					method: info.method,
					resourceType: info.resourceType,
					initiator: info.initiator,
				}),
			);
		},
	});

	// proxy flows (source = "proxy" and tools alike) surface here the
	// moment they are inserted; CDP requests pair with them by key
	const onFlow = /** @param {import("../store/bus.js").FlowEvent} ev */ (
		ev,
	) => {
		if (ev.kind !== "new") return;
		recordMatch(
			correlator.observeFlow({
				flowId: ev.id,
				method: ev.method ?? "GET",
				host: ev.host ?? "",
				port: ev.port ?? 80,
				target: ev.target ?? "/",
			}),
		);
	};
	bus.on("flow", onFlow);

	let closed = false;
	const shutdown = () => {
		if (closed) return;
		closed = true;
		bus.off("flow", onFlow);
		correlator.clear();
	};
	session.connection.onClose(shutdown);

	await session.start();
	return {
		tabs: () => session.tabs(),
		navigate: (url) => session.navigate(url),
		close: async () => {
			shutdown();
			await session.close();
		},
	};
}
