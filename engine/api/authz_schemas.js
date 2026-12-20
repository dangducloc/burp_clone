import { z } from "zod";

/**
 * A role is referenced by NAME (Stage 1.7): configured roles (`bc roles set`)
 * resolve to their headers inside the engine — the values never travel in the
 * call. `headers` is the DEPRECATED one-shot inline mode: accepted with a
 * warning because inline values transit the caller's transcript, and never
 * copied into results, evidence or audit.
 */
export const AUTHZ_ROLE = z
	.object({
		name: z.string().trim().min(1).max(64),
		headers: z
			.record(z.string().min(1).max(128), z.string().max(8192))
			.optional(),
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
