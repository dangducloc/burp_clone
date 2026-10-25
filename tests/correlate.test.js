import { describe, expect, it } from "vitest";
import {
	FlowCorrelator,
	flowKey,
	urlKey,
} from "../engine/browser/correlate.js";

const NOW = 1_700_000_000_000;

/** Injectable clock the tests can step. */
function makeClock() {
	let t = NOW;
	return {
		now: () => t,
		advance: (/** @type {number} */ ms) => {
			t += ms;
		},
	};
}

describe("urlKey / flowKey", () => {
	it("builds matching keys from URL and flow forms", () => {
		expect(urlKey("get", "http://LOCALhost:3000/x?y=1")).toBe(
			"GET localhost:3000/x?y=1",
		);
		expect(flowKey("GET", "LOCALHOST", 3000, "/x?y=1")).toBe(
			"GET localhost:3000/x?y=1",
		);
		expect(flowKey("get", "localhost", 3000, "/x?y=1")).toBe(
			urlKey("GET", "http://localhost:3000/x?y=1"),
		);
	});

	it("resolves default ports the same way on both sides", () => {
		// https without explicit port == port 443 on the flow side
		expect(urlKey("GET", "https://localhost/x")).toBe("GET localhost:443/x");
		expect(flowKey("GET", "localhost", 443, "/x")).toBe(
			urlKey("GET", "https://localhost/x"),
		);
		expect(flowKey("GET", "localhost", 80, "/x")).toBe(
			urlKey("GET", "http://localhost/x"),
		);
	});

	it("rejects non-HTTP URLs", () => {
		expect(urlKey("GET", "about:blank")).toBeNull();
		expect(urlKey("GET", "chrome://newtab/")).toBeNull();
		expect(urlKey("GET", "not a url")).toBeNull();
	});
});

describe("FlowCorrelator", () => {
	it("pairs a CDP request with a later flow (cdp first)", () => {
		const c = new FlowCorrelator();
		expect(
			c.observeCdpRequest({
				tabId: "t1",
				frameId: "f1",
				requestId: "r1",
				url: "http://localhost:3000/",
				method: "GET",
				resourceType: "Document",
				initiator: { type: "other" },
			}),
		).toBeNull();
		const match = c.observeFlow({
			flowId: 7,
			method: "GET",
			host: "localhost",
			port: 3000,
			target: "/",
		});
		expect(match).toEqual({
			kind: "correlation",
			flowId: 7,
			tabId: "t1",
			frameId: "f1",
			requestId: "r1",
			resourceType: "Document",
			initiator: { type: "other" },
			confidence: 0.9,
		});
	});

	it("pairs a flow with a later CDP request (flow first)", () => {
		const c = new FlowCorrelator();
		expect(
			c.observeFlow({
				flowId: 3,
				method: "POST",
				host: "localhost",
				port: 3000,
				target: "/login",
			}),
		).toBeNull();
		const match = c.observeCdpRequest({
			tabId: "t2",
			frameId: null,
			requestId: "r9",
			url: "http://localhost:3000/login",
			method: "POST",
			resourceType: "XHR",
			initiator: null,
		});
		expect(match?.flowId).toBe(3);
		expect(match?.tabId).toBe("t2");
		expect(match?.confidence).toBe(0.9);
	});

	it("stays unpaired when the key differs", () => {
		const c = new FlowCorrelator();
		c.observeCdpRequest({
			tabId: "t",
			frameId: null,
			requestId: "r",
			url: "http://localhost:3000/a",
			method: "GET",
			resourceType: null,
			initiator: null,
		});
		expect(
			c.observeFlow({
				flowId: 1,
				method: "GET",
				host: "localhost",
				port: 3000,
				target: "/b",
			}),
		).toBeNull();
	});

	it("marks ambiguous matches (same key from two tabs) with low confidence", () => {
		const c = new FlowCorrelator();
		for (const tab of ["t1", "t2"]) {
			c.observeCdpRequest({
				tabId: tab,
				frameId: null,
				requestId: `r-${tab}`,
				url: "http://localhost:3000/same.js",
				method: "GET",
				resourceType: "Script",
				initiator: null,
			});
		}
		const m1 = c.observeFlow({
			flowId: 10,
			method: "GET",
			host: "localhost",
			port: 3000,
			target: "/same.js",
		});
		const m2 = c.observeFlow({
			flowId: 11,
			method: "GET",
			host: "localhost",
			port: 3000,
			target: "/same.js",
		});
		// first pairing faced two candidate tabs -> low confidence; the
		// second flow paired against the single remaining candidate
		expect(m1?.confidence).toBe(0.4);
		expect(m2?.confidence).toBe(0.9);
		// FIFO: the first pending CDP request pairs first
		expect(m1?.requestId).toBe("r-t1");
		expect(m2?.requestId).toBe("r-t2");
	});

	it("expires candidates outside the arrival window", () => {
		const clock = makeClock();
		const c = new FlowCorrelator({ windowMs: 1000, now: clock.now });
		c.observeCdpRequest({
			tabId: "t",
			frameId: null,
			requestId: "r",
			url: "http://localhost:3000/",
			method: "GET",
			resourceType: null,
			initiator: null,
		});
		clock.advance(2000);
		expect(
			c.observeFlow({
				flowId: 1,
				method: "GET",
				host: "localhost",
				port: 3000,
				target: "/",
			}),
		).toBeNull();
	});

	it("keeps only the newest candidates per key", () => {
		const clock = makeClock();
		const c = new FlowCorrelator({ maxPerKey: 2, now: clock.now });
		for (const requestId of ["r1", "r2", "r3"]) {
			c.observeCdpRequest({
				tabId: "t",
				frameId: null,
				requestId,
				url: "http://localhost:3000/",
				method: "GET",
				resourceType: null,
				initiator: null,
			});
			clock.advance(1);
		}
		const first = c.observeFlow({
			flowId: 1,
			method: "GET",
			host: "localhost",
			port: 3000,
			target: "/",
		});
		expect(first?.requestId).toBe("r2"); // r1 was evicted
	});

	it("clear drops all pending state", () => {
		const c = new FlowCorrelator();
		c.observeCdpRequest({
			tabId: "t",
			frameId: null,
			requestId: "r",
			url: "http://localhost:3000/",
			method: "GET",
			resourceType: null,
			initiator: null,
		});
		c.clear();
		expect(
			c.observeFlow({
				flowId: 1,
				method: "GET",
				host: "localhost",
				port: 3000,
				target: "/",
			}),
		).toBeNull();
	});
});
