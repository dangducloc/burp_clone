// The Repeater tab shape and the rules for opening a new one. Kept out of
// RepeaterTab.tsx so the tab file stays under the 400-line rule and the POC
// hand-off (ADR-24) and the History import share one code path.

export interface SendRecord {
	flowId: number;
	status: number | null;
	target: string;
	ts: number;
}

export interface RTab {
	id: number;
	name: string;
	reqText: string;
	follow: boolean;
	/** The captured flow's scheme — sent as a hint so an https flow does not
	 * leave as plaintext http. */
	scheme?: "http" | "https";
	/** The captured flow's port — used only when the request states none. */
	port?: number;
	/** Repeater "Update Content-Length": recalculates the header from the
	 * actual body before every send (like Burp's option). */
	updateCL: boolean;
	res: { status: number | null; text: string; flowId: number } | null;
	history: SendRecord[];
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
	name?: string;
	scheme?: "http" | "https";
	port?: number;
	/** What the request demonstrates (a parked POC's notes). */
	notes?: string;
}

let nextTabId = 1;

export function newTab(): RTab {
	return {
		id: nextTabId,
		name: `Tab ${nextTabId++}`,
		reqText: "",
		follow: false,
		updateCL: true,
		res: null,
		history: [],
		sending: false,
	};
}

/** Keeps the tab ids unique after a reload restored older tabs. */
export function ensureTabIds(ids: number[]): void {
	if (ids.length === 0) return;
	nextTabId = Math.max(...ids) + 1;
}

/**
 * Builds the tab for an imported request: a NEW tab, never an overwrite —
 * two flows of the same host must not clobber each other, and an edited
 * request must never be silently replaced.
 */
export function tabFromImport(imported: RepeaterImport): RTab {
	return {
		...newTab(),
		...(imported.name !== undefined && imported.name !== ""
			? { name: imported.name }
			: {}),
		reqText: imported.text,
		scheme: imported.scheme,
		port: imported.port,
		...(imported.notes !== undefined && imported.notes !== ""
			? { notes: imported.notes }
			: {}),
	};
}
