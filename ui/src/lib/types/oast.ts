// OAST listener types (post-MVP backlog).

/** A generated OAST payload URL (backlog: out-of-band interactions). */
export interface OastPayload {
	id: number;
	token: string;
	url: string;
	note: string;
	label: string;
	flow_id: number | null;
	ts_ms: number;
}

/** One callback that landed on the OAST listener. */
export interface OastInteraction {
	id: number;
	token: string;
	token_id: number | null;
	known: boolean;
	ts_ms: number;
	remote_addr: string;
	method: string;
	path: string;
	host_header: string;
	headers: { name: string; value: string }[];
	body_b64: string;
	body_text: string | null;
	body_len: number;
	truncated: boolean;
}
