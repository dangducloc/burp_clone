import { z } from "zod";

export const DISCOVERY_SPA = z
	.object({
		target_url: z.string().url().max(2048),
		max_pages: z.number().int().min(1).max(10).default(3),
		max_requests: z.number().int().min(1).max(200).default(50),
		timeout_ms: z.number().int().min(1000).max(60000).default(10000),
		case_id: z.number().int().positive().optional(),
	})
	.strict();
