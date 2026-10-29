import type {
	BrowserEvent,
	BrowserTab,
	DecodeResult,
	FlowDetail,
	FlowRow,
	InterceptItem,
	InterceptItemDetail,
	IntruderJob,
	IntruderMode,
	IntruderResult,
	MrrRule,
	RepeaterSendResult,
	ScopeRule,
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

async function get<T>(url: string): Promise<T> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
	return (await res.json()) as T;
}

/** Extracts a readable reason from an error response body, when present. */
async function explain(res: Response): Promise<string> {
	try {
		const data = (await res.json()) as {
			error?: string;
			message?: string;
			host?: string;
			port?: number;
		};
		let out = data.error ?? "";
		if (data.host !== undefined)
			out += ` ${data.host}${data.port !== undefined ? `:${data.port}` : ""}`;
		if (data.message !== undefined && data.message !== "")
			out += out === "" ? data.message : ` — ${data.message}`;
		return out;
	} catch {
		return "";
	}
}

async function send<T>(
	method: string,
	url: string,
	body?: unknown,
): Promise<T> {
	const res = await fetch(url, {
		method,
		headers:
			body === undefined ? undefined : { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	if (!res.ok) {
		const reason = await explain(res);
		throw new Error(
			`${method} ${url} -> ${res.status}${reason === "" ? "" : ` ${reason}`}`,
		);
	}
	return (await res.json()) as T;
}

export const api = {
	listFlows: (params: Record<string, string>) =>
		get<{ flows: FlowRow[]; total: number }>(
			`/v1/flows?${new URLSearchParams(params)}`,
		),
	getFlow: (id: number) => get<{ flow: FlowDetail }>(`/v1/flows/${id}`),
	getBody: async (id: number, side: "req" | "res"): Promise<string | null> => {
		const res = await fetch(`/v1/flows/${id}/body?side=${side}`);
		return res.ok ? res.text() : null;
	},
	deleteFlows: (ids: number[]) =>
		send<{ deleted: number }>("DELETE", "/v1/flows", { ids }),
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
		get<{ enabled: boolean; items: InterceptItem[] }>("/v1/intercept"),
	setInterceptEnabled: (enabled: boolean) =>
		send<{ enabled: boolean }>("PUT", "/v1/intercept/enabled", { enabled }),
	getInterceptItem: (id: number) =>
		get<{ item: InterceptItemDetail }>(`/v1/intercept/${id}`),
	forwardIntercept: (id: number, rawB64?: string) =>
		send<{ forwarded: number }>(
			"POST",
			`/v1/intercept/${id}/forward`,
			rawB64 === undefined ? {} : { raw_b64: rawB64 },
		),
	dropIntercept: (id: number) =>
		send<{ dropped: number }>("POST", `/v1/intercept/${id}/drop`),
	repeaterSend: (rawB64: string, followRedirects: boolean) =>
		send<RepeaterSendResult>("POST", "/v1/repeater/send", {
			raw_b64: rawB64,
			follow_redirects: followRedirects,
		}),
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
		send<{ pid: number }>("POST", "/v1/browser/open", { url }),
	browserTabs: () => get<{ tabs: BrowserTab[] }>("/v1/browser/tabs"),
	startIntruderJob: (body: {
		raw_b64: string;
		mode: IntruderMode;
		payload_sets: PayloadSource[];
		processors?: IntruderProcessors;
		config?: IntruderJobOptions;
		match_pattern?: string;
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
	eventsUrl: () =>
		`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/events`,
};
