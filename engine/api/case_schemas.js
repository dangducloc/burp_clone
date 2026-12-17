import { z } from "zod";
import {
	CASE_SEVERITIES,
	CASE_STATUSES,
	EVIDENCE_KINDS,
	EVIDENCE_ROLES,
} from "../cases/repo.js";

const TITLE = z.string().trim().min(1).max(256);
const TEXT = z.string().max(65536);
const SEVERITY = z.enum(CASE_SEVERITIES);
const STATUS = z.enum(CASE_STATUSES);
const VERDICT = z.enum(["fixed", "vulnerable", "inconclusive"]);

export const CASE_CREATE = z
	.object({
		title: TITLE,
		summary: TEXT.optional(),
		severity: SEVERITY.optional(),
		notes: TEXT.optional(),
		remediation: TEXT.optional(),
		baseline_flow_id: z.number().int().positive().optional(),
	})
	.strict();

export const CASE_PATCH = z
	.object({
		title: TITLE.optional(),
		summary: TEXT.optional(),
		severity: SEVERITY.optional(),
		status: STATUS.optional(),
		notes: TEXT.optional(),
		remediation: TEXT.optional(),
		verdict: VERDICT.optional(),
	})
	.strict();

export const EVIDENCE_INPUT = z
	.object({
		kind: z.enum(EVIDENCE_KINDS),
		evidence_id: z.number().int().positive(),
		role: z.enum(EVIDENCE_ROLES),
		note: z.string().max(4096).optional(),
	})
	.strict();

export const RETEST_INPUT = z
	.object({
		baseline_flow_id: z.number().int().positive(),
		raw_b64: z
			.string()
			.min(1)
			.max(4 * 1024 * 1024),
		scheme: z.enum(["http", "https"]).optional(),
		port: z.number().int().min(1).max(65535).optional(),
		verdict: VERDICT.optional(),
	})
	.strict();

export const CASE_LIST_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(500).default(200),
});
