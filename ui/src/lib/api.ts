import { chainApi } from "./apiChains";
import { explain, get, send } from "./http";
import type {
	BrowserEvent,
	BrowserTab,
	CaseBundle,
	CaseVerdict,
	CompareResult,
	DecodeResult,
	DomSinkEvent,
	FlowDetail,
	FlowRow,
	FlowSummary,
	InterceptItem,
	InterceptItemDetail,
	IntruderJob,
	IntruderMode,
	IntruderResult,
	Macro,
	MacroExtraction,
	MacroResolveResult,
	MacroRunResult,
	MrrRule,
	OastInteraction,
	OastPayload,
	RepeaterPoc,
	RepeaterSendResult,
	ScopeRule,
	Sitemap,
	WsMessage,
} from "./types";

export type PayloadSource =
	| { type: "manual"; values: string[] }
	| { type: "range"; from: number; to: number; step?: number }
	| { type: "file"; path: string };

export interface IntruderProcessors {
	prefix?: string;
	suffix?: string;
	encode?: "none" | "url" | "base64" | "hex";
	hash?: "none" | "md5" | "sha1" | "sha256";
}

export interface IntruderJobOptions {
	concurrency?: number;
	delay_ms?: number;
	rate_per_sec?: number;
	follow_redirects?: boolean;
	timeout_ms?: number;
	baseline?: boolean;
}

export const api = {
	listFlows: (params: Record<string, string>) =>
		get<{ flows: FlowSummary[]; total: number }>(
			`/v1/flows?${new URLSearchParams(params)}`,
		),
	listCases: () => get<{ cases: CaseBundle["investigation"][] }>("/v1/cases"),
	createCase: (body: {
		title: string;
		summary?: string;
		severity?: CaseBundle["investigation"]["severity"];
		notes?: string;
		remediation?: string;
		baseline_flow_id?: number;
	}) => send<CaseBundle>("POST", "/v1/cases", body),
	getCase: (id: number) => get<CaseBundle>(`/v1/cases/${id}`),
	updateCase: (
		id: number,
		patch: Partial<{
			title: string;
			summary: string;
			severity: CaseBundle["investigation"]["severity"];
			status: CaseBundle["investigation"]["status"];
			notes: string;
			remediation: string;
			verdict: CaseVerdict;
			reason: string;
		}>,
	) => send<CaseBundle>("PATCH", `/v1/cases/${id}`, patch),
	/** Operator verdict override (Stage 2.1): audited, never rule-derived. */
	setCaseVerdict: (
		id: number,
		body: { verdict: CaseVerdict; reason?: string },
	) =>
		send<{ verdict: CaseBundle["verdict"] }>(
			"POST",
			`/v1/cases/${id}/verdict`,
			body,
		),
	/** Structured verdict history for one case. */
	caseVerdicts: (id: number) =>
		get<{ verdict: CaseBundle["verdict"]; history: CaseBundle["verdict"][] }>(
			`/v1/cases/${id}/verdicts`,
		),
	attachCaseEvidence: (
		id: number,
		body: {
			kind: CaseBundle["evidence"][number]["kind"];
			evidence_id: number;
			role: CaseBundle["evidence"][number]["role"];
			note?: string;
		},
	) => send<CaseBundle>("POST", `/v1/cases/${id}/evidence`, body),
	recordCaseRetest: (
		id: number,
		body: {
			baseline_flow_id: number;
			raw_b64: string;
			scheme?: "http" | "https";
			port?: number;
			verdict?: CaseVerdict;
		},
	) =>
		send<CaseBundle & { comparison: Record<string, unknown>; res_b64: string }>(
			"POST",
			`/v1/cases/${id}/retest`,
			body,
		),
	caseMarkdown: async (id: number): Promise<string> => {
		const res = await fetch(`/v1/cases/${id}/export`);
		if (!res.ok) throw new Error(`GET /v1/cases/${id}/export -> ${res.status}`);
		return res.text();
	},
	getFlow: (id: number) =>
		get<{ flow: FlowDetail; ws_count: number }>(`/v1/flows/${id}`),
	/** The WebSocket messages of an upgraded flow (empty for other flows). */
	flowWs: (id: number) =>
		get<{ messages: WsMessage[]; total: number }>(`/v1/flows/${id}/ws`),
	/** DOM sinks reported by the browser extension (backlog: MV3 bridge). */
	domSinks: (params: { limit?: number; flow_id?: number }) =>
		get<{ events: DomSinkEvent[] }>(
			`/v1/browser/dom-sinks?${new URLSearchParams(
				Object.fromEntries(
					Object.entries(params).map(([k, v]) => [k, String(v)]),
				),
			)}`,
		),
	/** OAST (backlog): payload URLs to plant, and the callbacks they bring. */
	oastPayloads: () =>
		get<{ payloads: OastPayload[]; base_url: string }>("/v1/oast/payloads"),
	createOastPayload: (body: {
		note?: string;
		label?: string;
		flow_id?: number;
	}) => send<{ payload: OastPayload }>("POST", "/v1/oast/payloads", body),
	oastInteractions: (token?: string) =>
		get<{ interactions: OastInteraction[]; total: number }>(
			`/v1/oast/interactions${token === undefined ? "" : `?token=${encodeURIComponent(token)}`}`,
		),
	clearOastInteractions: () =>
		send<{ cleared: number }>("DELETE", "/v1/oast/interactions"),
	getBody: async (id: number, side: "req" | "res"): Promise<string | null> => {
		const res = await fetch(`/v1/flows/${id}/body?side=${side}`);
		return res.ok ? res.text() : null;
	},
	/** Decoded view: chunked framing removed, content-encoding undone —
	 * readable text for gzip/brotli bodies (the raw views stay byte-faithful). */
	getBodyDecoded: async (
		id: number,
		side: "req" | "res",
	): Promise<string | null> => {
		const res = await fetch(`/v1/flows/${id}/body?side=${side}&decoded=1`);
		return res.ok ? res.text() : null;
	},
	/** The Render preview: the engine serves the prepared document (decoded
	 * body, base injected, inert CSP) from this URL. */
	renderUrl: (id: number, side: "req" | "res") =>
		`/v1/flows/${id}/render?side=${side}`,
	/** Whether the engine can preview the body (html or image), and as what. */
	renderMeta: async (id: number, side: "req" | "res") => {
		const res = await fetch(`/v1/flows/${id}/render?side=${side}&meta=1`);
		if (!res.ok) return { renderable: false, kind: null };
		return (await res.json()) as {
			renderable: boolean;
			kind: "html" | "image" | null;
		};
	},
	deleteFlows: (ids: number[]) =>
		send<{ deleted: number }>("DELETE", "/v1/flows", { ids }),
	/** History clear: deletes every flow at once (no id-list cap). */
	clearFlows: () =>
		send<{ deleted: number }>("DELETE", "/v1/flows", { all: true }),
	patchFlow: (
		id: number,
		patch: { tags?: string[]; notes?: string; in_scope?: boolean },
	) => send<{ flow: FlowRow }>("PATCH", `/v1/flows/${id}`, patch),
	listScope: () => get<{ rules: ScopeRule[] }>("/v1/scope"),
	addScope: (rule: {
		kind: "include" | "exclude";
		host_regex: string;
		note?: string;
	}) => send<{ id: number }>("POST", "/v1/scope", rule),
	toggleScope: (id: number, enabled: boolean) =>
		send<{ id: number; enabled: boolean }>("PATCH", `/v1/scope/${id}`, {
			enabled,
		}),
	deleteScope: (id: number) =>
		send<{ deleted: number }>("DELETE", `/v1/scope/${id}`),
	listRules: () => get<{ rules: MrrRule[] }>("/v1/rules"),
	addRule: (rule: {
		target: MrrRule["target"];
		regex: string;
		replacement?: string;
	}) => send<{ id: number }>("POST", "/v1/rules", rule),
	patchRule: (id: number, enabled: boolean) =>
		send<{ id: number; enabled: boolean }>("PATCH", `/v1/rules/${id}`, {
			enabled,
		}),
	deleteRule: (id: number) =>
		send<{ deleted: number }>("DELETE", `/v1/rules/${id}`),
	getIntercept: () =>
		get<{ enabled: boolean; ws_enabled: boolean; items: InterceptItem[] }>(
			"/v1/intercept",
		),
	setInterceptEnabled: (enabled: boolean) =>
		send<{ enabled: boolean }>("PUT", "/v1/intercept/enabled", { enabled }),
	setInterceptWsEnabled: (enabled: boolean) =>
		send<{ ws_enabled: boolean }>("PUT", "/v1/intercept/ws/enabled", {
			enabled,
		}),
	getInterceptItem: (id: number) =>
		get<{ item: InterceptItemDetail }>(`/v1/intercept/${id}`),
	forwardIntercept: (id: number, rawB64?: string, ws = false) =>
		send<{ forwarded: number }>(
			"POST",
			`/v1/intercept/${id}/forward`,
			rawB64 === undefined ? {} : { [ws ? "payload_b64" : "raw_b64"]: rawB64 },
		),
	dropIntercept: (id: number) =>
		send<{ dropped: number }>("POST", `/v1/intercept/${id}/drop`),
	repeaterSend: (
		rawB64: string,
		followRedirects: boolean,
		macroIds: number[] = [],
		scheme?: "http" | "https",
		port?: number,
		cookieJar = false,
	) =>
		send<RepeaterSendResult>("POST", "/v1/repeater/send", {
			raw_b64: rawB64,
			follow_redirects: followRedirects,
			...(macroIds.length > 0 ? { macro_ids: macroIds } : {}),
			...(scheme !== undefined ? { scheme } : {}),
			...(port !== undefined ? { port } : {}),
			...(cookieJar ? { cookie_jar: true } : {}),
		}),
	/** Takes the proof-of-concept requests parked for the Repeater (ADR-24):
	 * the engine marks them handed-off, so a POC lands in exactly one tab. */
	claimRepeaterPocs: () =>
		send<{ pocs: RepeaterPoc[] }>("POST", "/v1/repeater/pocs/claim", {}),
	decode: (
		op: "base64" | "hex" | "url" | "html" | "gzip" | "jwt",
		direction: "encode" | "decode",
		inputB64: string,
	) =>
		send<DecodeResult>("POST", "/v1/decode", {
			op,
			direction,
			input_b64: inputB64,
		}),
	openBrowser: (url?: string) =>
		send<{
			pid: number;
			debugPort?: number;
		}>("POST", "/v1/browser/open", { url }),
	browserTabs: () => get<{ tabs: BrowserTab[] }>("/v1/browser/tabs"),
	/** Downloads the public root CA cert as burpclone-ca.crt (docs/ca.md);
	 * the engine never serves the private key. */
	downloadCaCert: async (): Promise<void> => {
		const res = await fetch("/v1/ca/cert");
		if (!res.ok) {
			const reason = await explain(res);
			throw new Error(
				`CA export -> ${res.status}${reason === "" ? "" : ` ${reason}`}`,
			);
		}
		const blob = await res.blob();
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = "burpclone-ca.crt";
		a.click();
		URL.revokeObjectURL(url);
	},
	startIntruderJob: (body: {
		raw_b64: string;
		mode: IntruderMode;
		payload_sets: PayloadSource[];
		processors?: IntruderProcessors;
		config?: IntruderJobOptions;
		match_pattern?: string;
		macro_ids?: number[];
	}) => send<{ job: IntruderJob }>("POST", "/v1/intruder/jobs", body),
	listIntruderJobs: () => get<{ jobs: IntruderJob[] }>("/v1/intruder/jobs"),
	getIntruderJob: (id: number) =>
		get<{ job: IntruderJob }>(`/v1/intruder/jobs/${id}`),
	listIntruderResults: (
		id: number,
		params: {
			limit?: number;
			offset?: number;
			sort?: string;
			order?: "asc" | "desc";
			matched_only?: "0" | "1";
		} = {},
	) =>
		get<{ results: IntruderResult[] }>(
			`/v1/intruder/jobs/${id}/results?${new URLSearchParams(
				Object.entries(params).map(([k, v]) => [k, String(v)]),
			)}`,
		),
	pauseIntruderJob: (id: number) =>
		send<{ job: IntruderJob }>("POST", `/v1/intruder/jobs/${id}/pause`, {}),
	resumeIntruderJob: (id: number) =>
		send<{ job: IntruderJob }>("POST", `/v1/intruder/jobs/${id}/resume`, {}),
	cancelIntruderJob: (id: number) =>
		send<{ job: IntruderJob }>("POST", `/v1/intruder/jobs/${id}/cancel`, {}),
	browserEvents: (params: { limit?: number; flow_id?: number }) =>
		get<{ events: BrowserEvent[] }>(
			`/v1/browser/events?${new URLSearchParams(
				Object.entries(params).map(([k, v]) => [k, String(v)]),
			)}`,
		),
	listMacros: () => get<{ macros: Macro[] }>("/v1/macros"),
	createMacro: (body: {
		name: string;
		raw_b64: string;
		extractions?: MacroExtraction[];
		notes?: string;
	}) => send<{ macro: Macro }>("POST", "/v1/macros", body),
	updateMacro: (
		id: number,
		patch: {
			name?: string;
			raw_b64?: string;
			extractions?: MacroExtraction[];
			notes?: string;
		},
	) => send<{ macro: Macro }>("PATCH", `/v1/macros/${id}`, patch),
	deleteMacro: (id: number) =>
		send<{ deleted: number }>("DELETE", `/v1/macros/${id}`),
	runMacro: (id: number) =>
		send<MacroRunResult>("POST", `/v1/macros/${id}/run`, {}),
	resolveMacros: (rawB64: string, macroIds: number[]) =>
		send<MacroResolveResult>("POST", "/v1/macros/resolve", {
			raw_b64: rawB64,
			macro_ids: macroIds,
		}),
	sitemap: (params?: { in_scope?: boolean }) =>
		get<Sitemap>(`/v1/sitemap${params?.in_scope ? "?in_scope=1" : ""}`),
	// Chain operator surface (Stage 5) — spread from apiChains.ts so this
	// file stays under the 400-line rule.
	...chainApi,
	/** Export a flow's request as a replayable script (curl / Python). */
	exportRequest: (flowId: number, format: "curl" | "python") =>
		send<{ format: string; code: string }>("POST", "/v1/export", {
			flow_id: flowId,
			format,
		}),
	/** Upload a project snapshot file; its flows are merged into the live
	 * project (nothing is deleted). */
	importProject: async (file: File) => {
		const res = await fetch("/v1/project/import", {
			method: "POST",
			headers: { "content-type": "application/octet-stream" },
			body: file,
		});
		if (!res.ok) {
			const reason = await explain(res);
			throw new Error(
				`project import -> ${res.status}${reason === "" ? "" : ` ${reason}`}`,
			);
		}
		return (await res.json()) as {
			flows: number;
			findings: number;
			events: number;
			blobs: number;
		};
	},
	compare: (
		a: { flow_id: number; side: "req" | "res" },
		b: { flow_id: number; side: "req" | "res" },
	) => send<CompareResult>("POST", "/v1/compare", { a, b }),

	eventsUrl: () =>
		`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/events`,
};
