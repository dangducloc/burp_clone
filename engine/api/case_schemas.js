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
/** Retest outcome vocabulary (legacy; mapped by the verdict service). */
const VERDICT = z.enum(["fixed", "vulnerable", "inconclusive"]);
/** Conclusion vocabulary (Stage 2.1); legacy `vulnerable` maps to `draft`. */
const VERDICT_TARGET = z.enum([
	"draft",
	"confirmed",
	"inconclusive",
	"fixed",
	"changed",
	"vulnerable",
]);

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
		verdict: VERDICT_TARGET.optional(),
		reason: z.string().max(4096).optional(),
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
		repetitions: z.number().int().min(1).max(10).optional(),
	})
	.strict();

export const VERDICT_INPUT = z
	.object({
		verdict: VERDICT_TARGET,
		reason: z.string().max(4096).optional(),
	})
	.strict();

/** Stage 6 — plan a retest from a POC v1 template (nothing sends here). */
export const RETEST_PACK_INPUT = z
	.object({
		poc_id: z.number().int().positive(),
		repetitions: z.number().int().min(1).max(10).optional(),
		mode: z.enum(["confirm", "fixed"]).default("confirm"),
		positive_control_flow_id: z.number().int().positive().optional(),
	})
	.strict();

export const EVALUATE_INPUT = z
	.object({
		rule_id: z.string().min(1).max(128),
		mode: z.enum(["confirm", "fixed"]).default("confirm"),
		inputs: z.record(z.string(), z.unknown()),
	})
	.strict();

export const POC_CREATE_INPUT = z
	.object({
		name: z.string().max(120).optional(),
		template: z.unknown(),
		expectation: z.record(z.string(), z.unknown()).optional(),
		expires_ms: z.number().int().positive().optional(),
	})
	.strict();

export const CASE_LIST_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(500).default(200),
});
