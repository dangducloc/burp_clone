// Chain operator API client (Stage 5), split from api.ts so no file crosses
// the 400-line rule. Approval, denial and step resolution are OPERATOR
// actions — the UI records channel=ui; no MCP tool reaches these routes.
import { get, send } from "./http";
import type {
	ChainApprovalInput,
	ChainDetail,
	ChainQueueRow,
	ChainResolution,
} from "./types";

export const chainApi = {
	/** The run queue; `status` filters (pending-approval = approval queue). */
	listChains: (status?: string) =>
		get<{ runs: ChainQueueRow[] }>(
			`/v1/chains${status === undefined ? "" : `?status=${encodeURIComponent(status)}`}`,
		),
	getChain: (id: number) => get<ChainDetail>(`/v1/chains/${id}`),
	approveChain: (id: number, body: ChainApprovalInput) =>
		send<{ status: string }>("POST", `/v1/chains/${id}/approve`, body),
	denyChain: (id: number) =>
		send<{ status: string }>("POST", `/v1/chains/${id}/deny`, {}),
	cancelChain: (id: number) =>
		send<{ status: string }>("POST", `/v1/chains/${id}/cancel`, {}),
	runChain: (id: number) =>
		send<{ run_id: number; status: string }>(
			"POST",
			`/v1/chains/${id}/run`,
			{},
		),
	resolveChainStep: (
		id: number,
		stepId: string,
		resolution: ChainResolution,
		reason: string,
	) =>
		send<{ status: string }>(
			"POST",
			`/v1/chains/${id}/steps/${encodeURIComponent(stepId)}/resolve`,
			{ resolution, reason },
		),
	verifyChain: (id: number) =>
		get<{ run_id: number; valid: boolean; problems: string[] }>(
			`/v1/chains/${id}/verify`,
		),
	/** Chain runs whose recorded flows carry one case's evidence. */
	caseChains: (id: number) =>
		get<{ runs: ChainDetail[] }>(`/v1/cases/${id}/chains`),
};
