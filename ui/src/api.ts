import type { FlowDetail, FlowRow, ScopeRule } from "./types";

async function get<T>(url: string): Promise<T> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
	return (await res.json()) as T;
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
	if (!res.ok) throw new Error(`${method} ${url} -> ${res.status}`);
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
	openBrowser: (url?: string) =>
		send<{ pid: number }>("POST", "/v1/browser/open", { url }),
	eventsUrl: () =>
		`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/events`,
};
