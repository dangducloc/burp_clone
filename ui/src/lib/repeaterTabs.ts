// The Repeater tab shape and the rules for opening a new one. Kept out of
// RepeaterTab.tsx so the tab file stays under the 400-line rule and the POC
// hand-off (ADR-24) and the History import share one code path.

import { api } from "./api";
import type { FlowDetail } from "./types";

export interface SendRecord {
	flowId: number;
	status: number | null;
	target: string;
	ts: number;
}

export interface RTab {
	/** The flow id when the tab was seeded from one — one flow = one tab,
	 * and /repeater/<id> names it. Flow-less tabs (scratch tabs, POC
	 * hand-offs) carry a negative local id so the two never collide. */
	id: number;
	name: string;
	reqText: string;
	follow: boolean;
	/** Per-send cookie jar: the engine seeds it from this request's Cookie
	 * header, merges each redirect hop's Set-Cookie, and rebuilds the
	 * Cookie header for the next hop. Nothing persists between sends. */
	jar: boolean;
	/** The captured flow's scheme - sent as a hint so an https flow does not
	 * leave as plaintext http. */
	scheme?: "http" | "https";
	/** The captured flow's port — used only when the request states none. */
	port?: number;
	/** Repeater "Update Content-Length": recalculates the header from the
	 * actual body before every send (like Burp's option). */
	updateCL: boolean;
	res: { status: number | null; text: string; flowId: number } | null;
	history: SendRecord[];
	/** The redirect chain of the last send, as flow ids in order — hop 1 is
	 * the request as sent, each later hop was routed from its Location
	 * header. One entry even when redirects were not followed. */
	hops: number[];
	/** Which hop the panes show (index into `hops`) while a chain is on. */
	hopSel: number;
	sending: boolean;
	/** The request text before the Pretty toggle reformatted it, so the
	 * toggle can be switched back off. */
	prettyBase?: string;
	/** The pretty-printed text — the toggle is only "on" while it is still
	 * what the editor holds. */
	prettyApplied?: string;
	/** What this request demonstrates (a parked POC's notes). */
	notes?: string;
}

/** A request handed to the Repeater: from History, from the sitemap or from
 * a parked POC. */
export interface RepeaterImport {
	text: string;
	/** A bump counter: the same payload is never applied twice. */
	seq: number;
	/** The source flow's id — becomes the tab's id (one flow = one tab).
	 * Re-importing a flow already on the strip focuses its tab instead
	 * (applyImport). */
	flowId?: number;
	name?: string;
	scheme?: "http" | "https";
	port?: number;
	/** What the request demonstrates (a parked POC's notes). */
	notes?: string;
	/** The source flow's recorded response, when it has one — the tab opens
	 * showing it instead of "not sent". */
	res?: RTab["res"];
}

/** Flow-less tabs count down through the negatives — flow ids only ever
 * count up, so a scratch tab can never collide with a flow's tab. */
let nextLocalId = 0;
/** Default names for flow-less tabs: Tab 1, Tab 2, … */
let nextNameSeq = 1;

export function newTab(): RTab {
	nextLocalId -= 1;
	return {
		id: nextLocalId,
		name: `Tab ${nextNameSeq++}`,
		reqText: "",
		follow: false,
		jar: false,
		updateCL: true,
		res: null,
		history: [],
		hops: [],
		hopSel: 0,
		sending: false,
	};
}

/** Keeps the local ids and default names unique after a reload restored
 * older tabs (flow-seeded tabs need no counter — they own their flow id). */
export function ensureTabIds(tabs: Pick<RTab, "id" | "name">[]): void {
	if (tabs.length === 0) return;
	nextLocalId = Math.min(
		nextLocalId,
		...tabs.map((t) => t.id).filter((id) => id < 0),
	);
	for (const name of tabs.map((t) => t.name)) {
		const m = /^Tab (\d+)$/.exec(name);
		if (m !== null) nextNameSeq = Math.max(nextNameSeq, Number(m[1]) + 1);
	}
}

/**
 * Builds the tab for an imported request: a NEW tab, never an overwrite —
 * two flows of the same host must not clobber each other, and an edited
 * request must never be silently replaced.
 * @param taken - ids already on the strip; a flow id that is taken falls
 *   back to a unique local id instead of colliding
 */
export function tabFromImport(
	imported: RepeaterImport,
	taken: readonly number[] = [],
): RTab {
	const tab: RTab = {
		...newTab(),
		...(imported.name !== undefined && imported.name !== ""
			? { name: imported.name }
			: {}),
		reqText: imported.text,
		scheme: imported.scheme,
		port: imported.port,
		...(imported.res !== undefined ? { res: imported.res } : {}),
		...(imported.notes !== undefined && imported.notes !== ""
			? { notes: imported.notes }
			: {}),
	};
	// a flow-seeded tab IS that flow: /repeater/<flowId> names it
	if (imported.flowId !== undefined && !taken.includes(imported.flowId)) {
		tab.id = imported.flowId;
	}
	return tab;
}

/**
 * Applies an import to the strip. Re-importing a flow that already has a
 * tab focuses that tab (one flow = one tab — its edited request is never
 * silently replaced); anything else opens a NEW tab.
 * @returns the new tab list and the tab id to focus
 */
export function applyImport(
	tabs: RTab[],
	imported: RepeaterImport,
): { tabs: RTab[]; focusId: number } {
	if (imported.flowId !== undefined) {
		const existing = tabs.find((t) => t.id === imported.flowId);
		if (existing !== undefined) return { tabs, focusId: existing.id };
	}
	const created = tabFromImport(
		imported,
		tabs.map((t) => t.id),
	);
	return { tabs: [...tabs, created], focusId: created.id };
}

/**
 * Rebuilds a flow's response the way a Repeater send shows it: the raw head
 * (already ending in its blank-line terminator) followed by the body — no
 * extra separator, so the pane holds the wire bytes (ADR-2).
 * @returns null when the flow has no response head (pending, aborted)
 */
export async function flowResponse(
	flow: FlowDetail,
): Promise<NonNullable<RTab["res"]> | null> {
	if (flow.res_head_b64 === null) return null;
	let body: string | null = null;
	try {
		body = flow.res_body_len === 0 ? null : await api.getBody(flow.id, "res");
	} catch {
		// a failed body fetch still leaves the head to show — never let it
		// block the tab from opening
	}
	return {
		status: flow.status,
		text: `${atob(flow.res_head_b64)}${body === null ? "" : body}`,
		flowId: flow.id,
	};
}

/** Tabs survive a page reload via localStorage (best-effort; quota errors
 * silently fall back to in-memory state). */
const STORAGE_KEY = "repeater-tabs-v1";

export function loadState(): { tabs: RTab[]; activeId: number } {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (raw === null) throw new Error("empty");
		const parsed = JSON.parse(raw) as {
			tabs: RTab[];
			activeId: number;
		};
		if (!Array.isArray(parsed.tabs) || parsed.tabs.length === 0)
			throw new Error("bad shape");
		const tabs = parsed.tabs.map((t) => ({
			...newTab(),
			...t,
			sending: false, // a reload always kills in-flight sends
		}));
		ensureTabIds(tabs);
		const activeId = tabs.some((t) => t.id === parsed.activeId)
			? parsed.activeId
			: tabs[0].id;
		return { tabs, activeId };
	} catch {
		const tabs = [newTab()];
		return { tabs, activeId: tabs[0].id };
	}
}

export function saveState(tabs: RTab[], activeId: number): void {
	try {
		localStorage.setItem(
			STORAGE_KEY,
			JSON.stringify({
				activeId,
				tabs: tabs.map((t) => ({ ...t, sending: false })),
			}),
		);
	} catch {
		// quota exceeded (huge responses) — keep working in memory
	}
}

/** One hop of a followed redirect chain, rebuilt from its recorded flow:
 * the request bytes as they went out (Location-rewritten, jar cookies
 * applied) plus the response. */
export interface HopView {
	flowId: number;
	status: number | null;
	req: string;
	res: RTab["res"] | null;
}

/** A flow's request as text: raw head followed by the raw body. */
export async function flowRequest(flow: FlowDetail): Promise<string> {
	let body = "";
	if (flow.req_body_len > 0) {
		try {
			body = (await api.getBody(flow.id, "req")) ?? "";
		} catch {
			// a failed body fetch still leaves the head to show
		}
	}
	return `${atob(flow.req_head_b64)}${body}`;
}

/** Fetches a hop's recorded request + response; null when the flow is gone
 * (deleted from History) — the chip just stays without a view. */
export async function fetchHop(flowId: number): Promise<HopView | null> {
	let flow: FlowDetail;
	try {
		flow = (await api.getFlow(flowId)).flow;
	} catch {
		return null;
	}
	const [req, res] = await Promise.all([flowRequest(flow), flowResponse(flow)]);
	return { flowId, status: flow.status, req, res };
}

/** @param {string} text */
export function firstLine(text: string): string {
	return text.split(/\r?\n/, 1)[0] ?? text;
}

/** The colour band of a status code: 2xx green, 3xx blue, 4xx amber,
 * 5xx red. The number is always shown next to it. */
export function statusKindOf(status: number | null): string {
	if (status === null) return "none";
	if (status >= 500) return "err";
	if (status >= 400) return "warn";
	if (status >= 300) return "info";
	return "ok";
}

/** Whether a pasted blob looks like a raw HTTP request (so the paste goes
 * into the empty tab instead of somewhere else). */
export function looksLikeRequest(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed === "") return false;
	return (
		/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)\s/i.test(
			trimmed,
		) ||
		/^HTTP\/[\d.]+\s/i.test(trimmed) ||
		/^Host:/im.test(trimmed)
	);
}
