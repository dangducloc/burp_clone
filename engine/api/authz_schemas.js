import { z } from "zod";

/** Role credentials travel only in the request body; they are never persisted. */
export const AUTHZ_ROLE = z
	.object({
		name: z.string().trim().min(1).max(64),
		headers: z.record(z.string().min(1).max(128), z.string().max(8192)),
	})
	.strict();

export const AUTHZ_MATRIX = z
	.object({
		baseline_flow_id: z.number().int().positive(),
		roles: z.array(AUTHZ_ROLE).min(1).max(10),
		case_id: z.number().int().positive().optional(),
		timeout_ms: z.number().int().min(100).max(30000).optional(),
	})
	.strict();
