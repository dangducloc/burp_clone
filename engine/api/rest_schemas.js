// Zod request schemas + constants for the engine API (split out of rest.js
// so no file crosses the 400-line rule). ADR-4: zod stays the schema source.
import { z } from "zod";
import { isValidRuleRegex } from "../pipeline/rules.js";
import { isValidRegex } from "../pipeline/scope.js";
import { DECODER_DIRECTIONS, DECODER_OPS } from "../tools/decoder.js";
import { EXPORT_FORMATS } from "../tools/export/index.js";
import { isValidMatchPattern } from "../tools/intruder/diff.js";
import { isValidExtractionPattern } from "../tools/macro/extract.js";

/** Only the shape the import consumes is validated; entries are lenient. */
export const HAR_SCHEMA = z.object({
	log: z.object({
		entries: z.array(z.unknown()),
	}),
});

export const LIST_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(10000).default(100),
	offset: z.coerce.number().int().min(0).default(0),
	before_ts: z.coerce.number().int().min(0).optional(),
	before_id: z.coerce.number().int().min(1).optional(),
	source: z
		.enum([
			"proxy",
			"repeater",
			"intruder",
			"macro",
			"agent",
			"browser",
			"import",
			"ws_repeater",
		])
		.optional(),
	host: z.string().min(1).max(253).optional(),
	target: z.string().min(1).max(2048).optional(),
	in_scope: z
		.enum(["0", "1"])
		.transform((v) => v === "1")
		.optional(),
	q: z.string().min(1).max(256).optional(),
});

export const ANNOTATIONS = z
	.object({
		tags: z.array(z.string().max(64)).max(32).optional(),
		notes: z.string().max(65536).optional(),
		in_scope: z.boolean().optional(),
	})
	.strict();

export const SCOPE_INPUT = z.object({
	kind: z.enum(["include", "exclude"]),
	host_regex: z.string().min(1).max(512).refine(isValidRegex, {
		message: "host_regex is not a valid regular expression",
	}),
	path_regex: z
		.string()
		.max(512)
		.refine(isValidRegex, {
			message: "path_regex is not a valid regular expression",
		})
		.optional(),
	note: z.string().max(512).optional(),
});

export const SCOPE_PATCH = z.object({
	enabled: z.boolean(),
});

export const DELETE_FLOWS = z.union([
	z
		.object({ ids: z.array(z.number().int().positive()).min(1).max(10000) })
		.strict(),
	z.object({ all: z.literal(true) }).strict(),
]);

export const BROWSER_OPEN = z.object({
	url: z.url().max(2048).optional(),
});

export const RULE_INPUT = z.object({
	target: z.enum([
		"request",
		"response",
		"header",
		"body",
		"ws_client_to_server",
		"ws_server_to_client",
	]),
	regex: z.string().min(1).max(512).refine(isValidRuleRegex, {
		message: "regex is not a valid RE2 pattern",
	}),
	replacement: z.string().max(2048).optional(),
});

export const RULE_PATCH = z.object({ enabled: z.boolean() }).strict();

export const INTERCEPT_TOGGLE = z.object({ enabled: z.boolean() }).strict();

export const INTERCEPT_FORWARD = z.object({
	raw_b64: z
		.string()
		.max(4 * 1024 * 1024)
		.optional(),
	payload_b64: z
		.string()
		.max(4 * 1024 * 1024)
		.optional(),
});

export const REPEATER_SEND = z.object({
	raw_b64: z
		.string()
		.min(1)
		.max(4 * 1024 * 1024),
	follow_redirects: z.boolean().optional(),
	cookie_jar: z.boolean().optional(),
	macro_ids: z.array(z.number().int().positive()).max(16).optional(),
	scheme: z.enum(["http", "https"]).optional(),
	port: z.number().int().min(1).max(65535).optional(),
});

/** A request parked for the Repeater (nothing is sent). */
export const REPEATER_POC_INPUT = z.object({
	name: z.string().min(1).max(120).optional(),
	raw_b64: z
		.string()
		.min(1)
		.max(4 * 1024 * 1024),
	scheme: z.enum(["http", "https"]).optional(),
	port: z.number().int().min(1).max(65535).optional(),
	flow_id: z.number().int().positive().optional(),
	notes: z.string().max(4096).optional(),
});

/** `claimed` absent lists every POC; "0" the pending ones, "1" the taken. */
export const REPEATER_POC_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(200).default(50),
	claimed: z
		.enum(["0", "1"])
		.transform((v) => v === "1")
		.optional(),
});

/** One extraction rule of a macro (M10). */
export const MACRO_EXTRACTION = z.object({
	name: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[A-Za-z0-9_.-]+$/, "token names use letters, digits, _ - ."),
	pattern: z.string().min(1).max(512).refine(isValidExtractionPattern, {
		message: "pattern is not a valid RE2 pattern",
	}),
});

export const MACRO_INPUT = z.object({
	name: z.string().min(1).max(128),
	raw_b64: z
		.string()
		.min(1)
		.max(4 * 1024 * 1024),
	extractions: z.array(MACRO_EXTRACTION).max(16).optional(),
	notes: z.string().max(4096).optional(),
});

export const MACRO_PATCH = z
	.object({
		name: z.string().min(1).max(128).optional(),
		raw_b64: z
			.string()
			.min(1)
			.max(4 * 1024 * 1024)
			.optional(),
		extractions: z.array(MACRO_EXTRACTION).max(16).optional(),
		notes: z.string().max(4096).optional(),
	})
	.strict();

export const MACRO_RESOLVE = z.object({
	raw_b64: z
		.string()
		.min(1)
		.max(4 * 1024 * 1024),
	macro_ids: z.array(z.number().int().positive()).max(16).default([]),
	// Stage 0.2: explicit target scheme for the macro's own requests
	scheme: z.enum(["http", "https"]).optional(),
	port: z.number().int().min(1).max(65535).optional(),
});

export const COMPARE_SIDE = z.object({
	flow_id: z.number().int().positive(),
	side: z.enum(["req", "res"]).default("res"),
});

export const COMPARE_INPUT = z
	.object({ a: COMPARE_SIDE, b: COMPARE_SIDE })
	.strict();

export const DECODE_INPUT = z.object({
	op: z.enum(DECODER_OPS),
	direction: z.enum(DECODER_DIRECTIONS),
	input_b64: z
		.string()
		.min(1)
		.max(16 * 1024 * 1024),
});

export const BODY_QUERY = z.object({
	side: z.enum(["req", "res"]).default("res"),
	decoded: z
		.enum(["0", "1"])
		.transform((v) => v === "1")
		.optional(),
	meta: z
		.enum(["0", "1"])
		.transform((v) => v === "1")
		.optional(),
});

export const PAYLOAD_SOURCE = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("manual"),
		values: z.array(z.string().max(4096)).max(100000),
	}),
	z.object({
		type: z.literal("range"),
		from: z.number().int(),
		to: z.number().int(),
		step: z.number().int().positive().optional(),
	}),
	z.object({
		type: z.literal("file"),
		path: z.string().min(1).max(512),
	}),
]);

export const INTRUDER_PROCESSORS = z.object({
	prefix: z.string().max(512).optional(),
	suffix: z.string().max(512).optional(),
	encode: z.enum(["none", "url", "base64", "hex"]).optional(),
	hash: z.enum(["none", "md5", "sha1", "sha256"]).optional(),
});

export const INTRUDER_CONFIG = z.object({
	concurrency: z.number().int().min(1).max(64).optional(),
	delay_ms: z.number().int().min(0).max(60000).optional(),
	rate_per_sec: z.number().min(0).max(1000).optional(),
	follow_redirects: z.boolean().optional(),
	timeout_ms: z.number().int().min(100).max(300000).optional(),
	baseline: z.boolean().optional(),
	// Stage 0.2: explicit target resolution — an origin-form template
	// without a scheme is refused `target-ambiguous`
	scheme: z.enum(["http", "https"]).optional(),
	port: z.number().int().min(1).max(65535).optional(),
	// Stage 0.7: macros refreshed before every request, not once per job
	macro_ids: z.array(z.number().int().positive()).max(16).optional(),
});

export const INTRUDER_JOB = z.object({
	raw_b64: z
		.string()
		.min(1)
		.max(4 * 1024 * 1024),
	mode: z.enum(["sniper", "pitchfork", "clusterbomb"]),
	payload_sets: z.array(PAYLOAD_SOURCE).min(1).max(16),
	processors: INTRUDER_PROCESSORS.optional(),
	config: INTRUDER_CONFIG.optional(),
	match_pattern: z
		.string()
		.max(512)
		.refine(isValidMatchPattern, {
			message: "match_pattern is not a valid RE2 pattern",
		})
		.optional(),
	macro_ids: z.array(z.number().int().positive()).max(16).optional(),
});

/** One DOM sink report from the extension. Values are capped, not trusted. */
export const DOM_SINK_EVENT = z.object({
	sink: z.string().min(1).max(64),
	target: z.string().max(256).optional(),
	url: z.string().max(2048).optional(),
	value: z.string().max(8192).optional(),
	value_len: z.number().int().min(0).optional(),
	ts: z.number().int().min(0).optional(),
});

export const DOM_SINKS_INPUT = z.object({
	events: z.array(DOM_SINK_EVENT).min(1).max(100),
});

export const DOM_SINKS_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(1000).default(200),
	offset: z.coerce.number().int().min(0).default(0),
	flow_id: z.coerce.number().int().positive().optional(),
});

export const SEND_TO_REPEATER_INPUT = z.object({
	url: z.string().min(1).max(2048),
});

export const OAST_PAYLOAD_INPUT = z
	.object({
		note: z.string().max(512).optional(),
		label: z.string().max(512).optional(),
		flow_id: z.number().int().positive().optional(),
	})
	.strict();

export const OAST_LIST_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(500).default(100),
	offset: z.coerce.number().int().min(0).default(0),
});

export const OAST_INTERACTIONS_QUERY = z.object({
	token: z.string().min(1).max(128).optional(),
	limit: z.coerce.number().int().min(1).max(1000).default(100),
	offset: z.coerce.number().int().min(0).default(0),
});

export const INTRUDER_RESULTS_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(10000).default(100),
	offset: z.coerce.number().int().min(0).default(0),
	sort: z
		.enum([
			"seq",
			"position",
			"payload",
			"status",
			"res_len",
			"diff",
			"matched",
			"ts_ms",
		])
		.default("seq"),
	order: z.enum(["asc", "desc"]).default("asc"),
	matched_only: z
		.enum(["0", "1"])
		.transform((v) => v === "1")
		.optional(),
});

/** Default POST body cap — a full Juice Shop session export fits below it. */
export const DEFAULT_BODY_LIMIT = 64 * 1024 * 1024;

export const PASSIVE_SCAN = z.object({
	ids: z.array(z.number().int().positive()).min(1).max(1000).optional(),
	limit: z.coerce.number().int().min(1).max(1000).default(200),
});

export const EXPORT_INPUT = z.object({
	flow_id: z.number().int().positive(),
	format: z.enum(EXPORT_FORMATS),
	scheme: z.enum(["http", "https"]).optional(),
});

export const WS_MESSAGES_QUERY = z.object({
	limit: z.coerce.number().int().min(1).max(5000).default(1000),
	offset: z.coerce.number().int().min(0).default(0),
});

/** RFC 6455 opcode names, for display. */
export const WS_OPCODE_NAMES = {
	0: "continuation",
	1: "text",
	2: "binary",
	8: "close",
	9: "ping",
	10: "pong",
};
