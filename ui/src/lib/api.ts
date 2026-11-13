import type {
	AgentStep,
	AgentTask,
	BrowserEvent,
	BrowserTab,
	ChatConfirmation,
	ChatMessage,
	ChatProviderInfo,
	ChatSession,
	ChatStreamEvent,
	CompareResult,
	DecodeResult,
	DomSinkEvent,
	FlowDetail,
	FlowRow,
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
	RepeaterSendResult,
	ScanFinding,
	ScanJob,
	ScanPlan,
	ScanSeverity,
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
	/** Creates a multi-step agent task; the run starts in the background. */
	createAgentTask: (body: { goal: string; step_limit?: number }) =>
		send<{ task: AgentTask }>("POST", "/v1/agent/tasks", body),
	listAgentTasks: () => get<{ tasks: AgentTask[] }>("/v1/agent/tasks"),
	getAgentTask: (id: number) =>
		get<{ task: AgentTask; steps: AgentStep[] }>(`/v1/agent/tasks/${id}`),
	cancelAgentTask: (id: number) =>
		send<{ task?: AgentTask }>("POST", `/v1/agent/tasks/${id}/cancel`, {}),
	deleteAgentTask: (id: number) =>
		send<{ ok: boolean }>("DELETE", `/v1/agent/tasks/${id}`),
	listFlows: (params: Record<string, string>) =>
		get<{ flows: FlowRow[]; total: number }>(
			`/v1/flows?${new URLSearchParams(params)}`,
		),
	getFlow: (id: number) =>
		get<{ flow: FlowDetail; ws_count: number }>(`/v1/flows/${id}`),
	/** The WebSocket messages of an upgraded flow (empty for other flows). */
	flowWs: (id: number) =>
		get<{ messages: WsMessage[]; total: number }>(`/v1/flows/${id}/ws`),
	/**
	 * The active scanner (backlog). `planScan` sends nothing: it returns what
	 * would run and the hash the user confirms, which `startScan` echoes back
	 * (the engine refuses a start whose plan no longer hashes to it).
	 */
	scannerPlan: (body: {
		flow_id: number;
		checks?: string[];
		points?: string[];
	}) => send<{ plan: ScanPlan }>("POST", "/v1/scanner/plan", body),
	startScan: (body: {
		flow_id: number;
		checks?: string[];
		points?: string[];
		max_requests?: number;
		confirm_hash: string;
		config?: {
			concurrency?: number;
			delay_ms?: number;
			rate_per_sec?: number;
			timeout_ms?: number;
		};
	}) => send<{ scan: ScanJob | null }>("POST", "/v1/scanner/scans", body),
	listScans: () => get<{ scans: ScanJob[] }>("/v1/scanner/scans"),
	scanFindings: (id: number, severity?: ScanSeverity) =>
		get<{ findings: ScanFinding[]; total: number }>(
			`/v1/scanner/scans/${id}/findings${severity === undefined ? "" : `?severity=${severity}`}`,
		),
	cancelScan: (id: number) =>
		send<{ scan: ScanJob | null }>("POST", `/v1/scanner/scans/${id}/cancel`),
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
	repeaterSend: (
		rawB64: string,
		followRedirects: boolean,
		macroIds: number[] = [],
		scheme?: "http" | "https",
		port?: number,
	) =>
		send<RepeaterSendResult>("POST", "/v1/repeater/send", {
			raw_b64: rawB64,
			follow_redirects: followRedirects,
			...(macroIds.length > 0 ? { macro_ids: macroIds } : {}),
			...(scheme !== undefined ? { scheme } : {}),
			...(port !== undefined ? { port } : {}),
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
		send<{
			pid: number;
			debugPort?: number;
		}>("POST", "/v1/browser/open", { url }),
	browserTabs: () => get<{ tabs: BrowserTab[] }>("/v1/browser/tabs"),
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
	// ---- chat (M8, read-only) ------------------------------------------
	chatProvider: () => get<ChatProviderInfo>("/v1/chat/provider"),
	chatProviders: () =>
		get<{
			current: ChatProviderInfo;
			available: Record<string, boolean>;
		}>("/v1/chat/providers"),
	listChatModels: (provider?: string) =>
		get<{ provider: string; models: string[] }>(
			`/v1/chat/models${provider ? `?provider=${provider}` : ""}`,
		),
	setChatModel: (model: string, provider?: string) =>
		send<{ provider: ChatProviderInfo }>("PUT", "/v1/chat/model", {
			model,
			...(provider !== undefined ? { provider } : {}),
		}),
	listChatSessions: () => get<{ sessions: ChatSession[] }>("/v1/chat/sessions"),
	createChatSession: (title?: string) =>
		send<{ session: ChatSession }>("POST", "/v1/chat/sessions", { title }),
	getChatSession: (id: number) =>
		get<{ session: ChatSession; messages: ChatMessage[] }>(
			`/v1/chat/sessions/${id}`,
		),
	deleteChatSession: (id: number) =>
		send<{ ok: boolean }>("DELETE", `/v1/chat/sessions/${id}`),
	/** M11: flips a session between read-only and write mode. */
	setChatSessionMode: (id: number, mode: "readonly" | "write") =>
		send<{ session: ChatSession }>("PUT", `/v1/chat/sessions/${id}/mode`, {
			mode,
		}),
	/** M11: pending write confirmations of a session (reconnect path). */
	listChatConfirmations: (id: number) =>
		get<{ confirmations: ChatConfirmation[] }>(
			`/v1/chat/sessions/${id}/confirmations`,
		),
	/** M11: approves or denies one pending write confirmation. */
	decideChatConfirmation: (id: string, approved: boolean) =>
		send<{ ok: boolean }>("POST", `/v1/chat/confirmations/${id}/decision`, {
			approved,
		}),
	/** Sends one message and consumes the SSE stream, invoking `onEvent`
	 * per frame. Resolves when the stream ends (done / error / close). */
	sendChatMessage: async (
		sessionId: number,
		content: string,
		pinnedFlowIds: number[],
		onEvent: (event: ChatStreamEvent) => void,
		signal?: AbortSignal,
	): Promise<void> => {
		const res = await fetch(`/v1/chat/sessions/${sessionId}/messages`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				content,
				...(pinnedFlowIds.length > 0 ? { pinned_flow_ids: pinnedFlowIds } : {}),
			}),
			signal,
		});
		if (!res.ok) {
			const reason = await explain(res);
			throw new Error(
				`chat -> ${res.status}${reason === "" ? "" : ` ${reason}`}`,
			);
		}
		const reader = res.body?.getReader();
		if (reader === undefined) throw new Error("chat: empty stream body");
		const decoder = new TextDecoder();
		let buffer = "";
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let sep = buffer.indexOf("\n\n");
			while (sep !== -1) {
				const block = buffer.slice(0, sep);
				buffer = buffer.slice(sep + 2);
				const event = parseSseBlock(block);
				if (event !== null) onEvent(event);
				sep = buffer.indexOf("\n\n");
			}
		}
	},
	eventsUrl: () =>
		`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/events`,
};

/** Parses one `event: <name>\ndata: <json>` block into a ChatStreamEvent. */
function parseSseBlock(block: string): ChatStreamEvent | null {
	const lines = block.split("\n");
	const event = lines.find((l) => l.startsWith("event: "))?.slice(7) ?? "";
	const data = lines.find((l) => l.startsWith("data: "))?.slice(6) ?? "";
	if (event === "" || data === "") return null;
	try {
		const parsed = JSON.parse(data) as { type?: string };
		return { ...parsed, type: event } as unknown as ChatStreamEvent;
	} catch {
		return null;
	}
}
