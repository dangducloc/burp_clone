// Stage 2.1/2.2 — conclusion semantics: the verdict service is the only
// writer of conclusion state, rules are the only path to confirmed/fixed,
// operator overrides are labelled and audited, and deleted evidence
// invalidates rule-derived verdicts.
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
	evaluateFixedRule,
	evaluateVerdictRule,
} from "../engine/cases/evaluate.js";
import { environmentFingerprint } from "../engine/cases/fingerprint.js";
import { normalizeEvidence } from "../engine/cases/normalize.js";
import { attachEvidenceLink } from "../engine/cases/repo.js";
import { listVerdictRules } from "../engine/cases/rules.js";
import { createCase, updateCase } from "../engine/cases/service.js";
import {
	getCaseVerdict,
	listCaseVerdicts,
	mapLegacyVerdict,
	recordVerdict,
	setOperatorVerdict,
} from "../engine/cases/verdict.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import { listAuditEntries, openDb } from "../engine/store/repo.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {Array<import("node:http").Server | undefined>} */
const origins = [];
/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
	for (const origin of origins.reverse()) {
		if (origin === undefined) continue;
		origin.closeAllConnections?.();
		await new Promise((resolve) => origin.close(resolve));
	}
	origins.length = 0;
});

/**
 * A loopback origin answering a scripted sequence per path.
 * @param {(req: import("node:http").IncomingMessage) => { status: number, body: string }} responder
 */
async function makeOrigin(responder) {
	const server = http.createServer((req, res) => {
		const { status, body } = responder(req);
		const payload = Buffer.from(body, "utf8");
		res.writeHead(status, {
			"content-type": "text/plain",
			"content-length": payload.length,
		});
		res.end(payload);
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	origins.push(server);
	const port = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	return { port };
}

/** @param {import("better-sqlite3").Database} db */
function labScope(db) {
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', '127[.]0[.]0[.]1', NULL, 1, 'verdict lab')`,
	).run();
}

/**
 * Records one flow through the shared sender (explicit target, Stage 0.2).
 * @param {import("better-sqlite3").Database} db
 * @param {number} port
 * @param {string} path
 */
async function recordGet(db, port, path) {
	const raw = Buffer.from(
		`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
		"latin1",
	);
	return sendRaw({ db, raw, source: "repeater", scheme: "http", port });
}

describe("verdict service (Stage 2.1)", () => {
	it("records rule verdicts only with rule identity and reason", () => {
		const db = openDb(":memory:");
		const caseId = createCase(db, { title: "rule verdict" }).investigation.id;
		expect(() =>
			recordVerdict(db, {
				caseId,
				verdict: "confirmed",
				source: "rule",
				reason: "x",
			}),
		).toThrow(/rule id/);
		expect(() =>
			recordVerdict(db, {
				caseId,
				verdict: "confirmed",
				source: "rule",
				ruleId: "response-differential",
				ruleVersion: 0,
				reason: "x",
			}),
		).toThrow(/rule version/);
		expect(() =>
			recordVerdict(db, {
				caseId,
				verdict: "confirmed",
				source: "rule",
				ruleId: "response-differential",
				ruleVersion: 1,
				reason: " ",
			}),
		).toThrow(/reason/);
		const verdict = recordVerdict(db, {
			caseId,
			verdict: "confirmed",
			source: "rule",
			ruleId: "response-differential",
			ruleVersion: 1,
			reason: "differential observed",
		});
		expect(verdict).toMatchObject({
			verdict: "confirmed",
			verdict_source: "rule",
			rule_id: "response-differential",
			rule_version: 1,
		});
		// compatibility field written by the service, never by PATCH
		const investigation = /** @type {Record<string, any>} */ (
			db.prepare("SELECT * FROM investigation WHERE id = ?").get(caseId)
		);
		expect(investigation.verdict).toBe("confirmed");
		expect(investigation.current_verdict_id).toBe(verdict.id);
	});

	it("labels operator overrides, requires reasons for claimed verdicts, and audits", () => {
		const db = openDb(":memory:");
		const caseId = createCase(db, { title: "operator override" }).investigation
			.id;
		expect(() =>
			setOperatorVerdict(db, { caseId, verdict: "confirmed", reason: "" }),
		).toThrow(/operator override requires a reason/);
		expect(() =>
			setOperatorVerdict(db, {
				caseId,
				verdict: "confirmed",
				reason: "eyewitness",
			}),
		).not.toThrow();
		// a rule identity can never ride on an operator override
		expect(() =>
			recordVerdict(db, {
				caseId,
				verdict: "fixed",
				source: "operator",
				reason: "x",
				ruleId: "response-differential",
				ruleVersion: 1,
			}),
		).toThrow(/cannot carry rule identity/);
		const current = /** @type {Record<string, any>} */ (
			getCaseVerdict(db, caseId)
		);
		expect(current).toMatchObject({
			verdict: "confirmed",
			verdict_source: "operator",
		});
		expect(current.rule_id).toBeNull();
		const actions = listAuditEntries(db).map((entry) => entry.action);
		expect(actions).toContain("case-verdict");
	});

	it("never promotes status-only or legacy values to confirmed/fixed", () => {
		const db = openDb(":memory:");
		const caseId = createCase(db, { title: "status only" }).investigation.id;
		// lifecycle status is not a conclusion: no verdict row exists
		updateCase(db, caseId, { status: "confirmed" });
		expect(getCaseVerdict(db, caseId)).toBeNull();
		// legacy free-text values import as unverified/legacy
		db.prepare(
			"UPDATE investigation SET verdict = 'vulnerable' WHERE id = ?",
		).run(caseId);
		const legacy = /** @type {Record<string, any>} */ (
			getCaseVerdict(db, caseId)
		);
		expect(legacy).toMatchObject({
			verdict: "vulnerable",
			verdict_source: "legacy",
			legacy: true,
		});
		expect(mapLegacyVerdict("vulnerable")).toBe("draft");
		expect(mapLegacyVerdict("fixed")).toBe("fixed");
		// the retest path maps legacy vulnerable to draft, never confirmed
		const record = setOperatorVerdict(db, {
			caseId,
			verdict: "vulnerable",
			reason: "retest still reproduces",
		});
		expect(record.verdict).toBe("draft");
	});

	it("keeps verdict history and falls back to the newest row", () => {
		const db = openDb(":memory:");
		const caseId = createCase(db, { title: "history" }).investigation.id;
		setOperatorVerdict(db, {
			caseId,
			verdict: "inconclusive",
			reason: "first look",
		});
		setOperatorVerdict(db, {
			caseId,
			verdict: "confirmed",
			reason: "operator override after review",
		});
		const history = listCaseVerdicts(db, caseId);
		expect(history).toHaveLength(2);
		expect(history[0]?.verdict).toBe("confirmed");
		expect(getCaseVerdict(db, caseId)?.verdict).toBe("confirmed");
	});
});

describe("verdict rules (Stage 2.2)", () => {
	it("exposes a versioned catalog", () => {
		const rules = listVerdictRules();
		expect(rules).toHaveLength(3);
		expect(rules[0]).toMatchObject({
			id: "response-differential",
			version: 1,
			class: "differential",
		});
		expect(rules[0]?.required_inputs).toContain("probe_flow_ids");
		expect(rules).toContainEqual(
			expect.objectContaining({
				id: "oast-interaction",
				version: 1,
				class: "oob",
			}),
		);
		expect(rules).toContainEqual(
			expect.objectContaining({ id: "dom-sink", version: 1, class: "dom" }),
		);
	});

	it("refuses the fixed variant for confirm-only rule classes", () => {
		const db = openDb(":memory:");
		const caseId = createCase(db, { title: "fixed unsupported" }).investigation
			.id;
		for (const ruleId of ["oast-interaction", "dom-sink"]) {
			expect(() =>
				evaluateFixedRule(db, null, {
					caseId,
					ruleId,
					inputs: { fixed_probe_flow_ids: [1], positive_control_flow_ids: [1] },
				}),
			).toThrow(/fixed-unsupported-for-rule-class/);
		}
	});

	it("confirms from N identical repetitions against a benign control", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin((req) =>
			req.url === "/benign"
				? { status: 200, body: "welcome" }
				: { status: 500, body: "SQL syntax error near '1'" },
		);
		const caseId = createCase(db, { title: "differential" }).investigation.id;
		const control = (await recordGet(db, port, "/benign")).flowId;
		const probes = [];
		for (let i = 0; i < 3; i++)
			probes.push((await recordGet(db, port, "/item?id=1")).flowId);
		for (const id of [control, ...probes]) {
			attachEvidenceLink(db, {
				investigationId: caseId,
				kind: "flow",
				evidenceId: id,
				role: id === control ? "baseline" : "proof",
			});
		}
		const verdict = evaluateVerdictRule(db, null, {
			caseId,
			ruleId: "response-differential",
			inputs: {
				control_flow_ids: [control],
				probe_flow_ids: probes,
				expectation: {
					control_status: 200,
					probe_status: 500,
					probe_contains: "SQL syntax",
				},
			},
		});
		expect(verdict).toMatchObject({
			verdict: "confirmed",
			verdict_source: "rule",
		});
		expect(verdict.environment_fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(String(verdict.verdict_reason)).toContain(
			"3 identical normalized repetitions",
		);
	});

	it("refuses to confirm from a single run", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin(() => ({
			status: 500,
			body: "SQL syntax error",
		}));
		const caseId = createCase(db, { title: "single run" }).investigation.id;
		const control = (await recordGet(db, port, "/benign")).flowId;
		const probe = (await recordGet(db, port, "/x")).flowId;
		for (const id of [control, probe]) {
			attachEvidenceLink(db, {
				investigationId: caseId,
				kind: "flow",
				evidenceId: id,
				role: "proof",
			});
		}
		const verdict = evaluateVerdictRule(db, null, {
			caseId,
			ruleId: "response-differential",
			inputs: {
				control_flow_ids: [control],
				probe_flow_ids: [probe],
				expectation: { probe_status: 500, probe_contains: "SQL syntax" },
			},
		});
		expect(verdict.verdict).toBe("inconclusive");
		expect(String(verdict.verdict_reason)).toContain("only 1 of 3");
	});

	it("marks disagreeing repetitions flaky and never confirms them", async () => {
		const db = openDb(":memory:");
		labScope(db);
		let counter = 0;
		const { port } = await makeOrigin(() =>
			++counter % 2 === 0
				? { status: 500, body: "SQL syntax error near 'a'" }
				: { status: 500, body: "SQL syntax error near 'b'" },
		);
		const caseId = createCase(db, { title: "flaky" }).investigation.id;
		const probes = [];
		for (let i = 0; i < 3; i++)
			probes.push((await recordGet(db, port, "/x")).flowId);
		for (const id of probes) {
			attachEvidenceLink(db, {
				investigationId: caseId,
				kind: "flow",
				evidenceId: id,
				role: "proof",
			});
		}
		const verdict = evaluateVerdictRule(db, null, {
			caseId,
			ruleId: "response-differential",
			inputs: {
				control_flow_ids: [probes[0]],
				probe_flow_ids: probes,
				expectation: { probe_status: 500, probe_contains: "SQL syntax" },
			},
		});
		expect(verdict.verdict).toBe("inconclusive");
		expect(String(verdict.verdict_reason)).toContain("flaky");
	});

	it("treats a WAF block page without the marker as inconclusive, never a length-only confirm", async () => {
		const db = openDb(":memory:");
		labScope(db);
		let counter = 0;
		const { port } = await makeOrigin(() => ({
			status: 403,
			body: `request blocked by waf id=${++counter}${"x".repeat(counter * 40)}`,
		}));
		const caseId = createCase(db, { title: "waf" }).investigation.id;
		const probes = [];
		for (let i = 0; i < 3; i++)
			probes.push((await recordGet(db, port, "/x")).flowId);
		for (const id of probes) {
			attachEvidenceLink(db, {
				investigationId: caseId,
				kind: "flow",
				evidenceId: id,
				role: "proof",
			});
		}
		const verdict = evaluateVerdictRule(db, null, {
			caseId,
			ruleId: "response-differential",
			inputs: {
				control_flow_ids: [probes[0]],
				probe_flow_ids: probes,
				expectation: { probe_contains: "SQL syntax" },
			},
		});
		expect(verdict.verdict).toBe("inconclusive");
		expect(String(verdict.verdict_reason)).toContain(
			"did not match the declared expectation",
		);
	});

	it("normalizes dynamic content so token rotation and clocks never block agreement", async () => {
		const db = openDb(":memory:");
		labScope(db);
		let counter = 0;
		const { port } = await makeOrigin((req) => {
			if (req.url === "/benign") return { status: 200, body: "welcome" };
			const n = ++counter;
			return {
				status: 500,
				body: `<input type="hidden" name="csrf" value="tok${n}${n}"> ts=17${String(n).padStart(8, "0")} SQL syntax error near '1'`,
			};
		});
		const caseId = createCase(db, { title: "normalized" }).investigation.id;
		const control = (await recordGet(db, port, "/benign")).flowId;
		const probes = [];
		for (let i = 0; i < 3; i++)
			probes.push((await recordGet(db, port, "/x")).flowId);
		for (const id of [control, ...probes]) {
			attachEvidenceLink(db, {
				investigationId: caseId,
				kind: "flow",
				evidenceId: id,
				role: id === control ? "baseline" : "proof",
			});
		}
		const verdict = evaluateVerdictRule(db, null, {
			caseId,
			ruleId: "response-differential",
			inputs: {
				control_flow_ids: [control],
				probe_flow_ids: probes,
				expectation: {
					control_status: 200,
					probe_status: 500,
					probe_contains: "SQL syntax",
				},
			},
		});
		expect(verdict.verdict).toBe("confirmed");
	});

	it("never confirms a same-status markerless content change (no observed differential)", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin((req) =>
			req.url === "/benign"
				? { status: 200, body: "welcome" }
				: { status: 200, body: "welcome but longer" },
		);
		const caseId = createCase(db, { title: "no differential" }).investigation
			.id;
		const control = (await recordGet(db, port, "/benign")).flowId;
		const probes = [];
		for (let i = 0; i < 3; i++)
			probes.push((await recordGet(db, port, "/x")).flowId);
		for (const id of [control, ...probes]) {
			attachEvidenceLink(db, {
				investigationId: caseId,
				kind: "flow",
				evidenceId: id,
				role: id === control ? "baseline" : "proof",
			});
		}
		const verdict = evaluateVerdictRule(db, null, {
			caseId,
			ruleId: "response-differential",
			inputs: {
				control_flow_ids: [control],
				probe_flow_ids: probes,
				expectation: { control_status: 200, probe_status: 200 },
			},
		});
		expect(verdict.verdict).toBe("inconclusive");
		expect(String(verdict.verdict_reason)).toContain(
			"status-only differences never confirm",
		);
	});
	it("refuses fixed without a still-vulnerable positive control, grants it with one", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin((req) =>
			req.url === "/positive"
				? { status: 500, body: "SQL syntax error" }
				: { status: 200, body: "patched, welcome" },
		);
		const caseId = createCase(db, { title: "fixed" }).investigation.id;
		const positive = (await recordGet(db, port, "/positive")).flowId;
		const fixed = [];
		for (let i = 0; i < 2; i++)
			fixed.push((await recordGet(db, port, "/patched")).flowId);
		for (const id of [positive, ...fixed]) {
			attachEvidenceLink(db, {
				investigationId: caseId,
				kind: "flow",
				evidenceId: id,
				role: "retest",
			});
		}
		const inputs = {
			fixed_probe_flow_ids: fixed,
			positive_control_flow_ids: [positive],
			expectation: { probe_contains: "SQL syntax", fixed_probe_status: 200 },
		};
		expect(() =>
			evaluateFixedRule(db, null, {
				caseId,
				ruleId: "response-differential",
				inputs: { ...inputs, positive_control_flow_ids: [] },
			}),
		).toThrow();
		// a broken positive control (no marker) refuses fixed outright
		const broken = (await recordGet(db, port, "/patched")).flowId;
		attachEvidenceLink(db, {
			investigationId: caseId,
			kind: "flow",
			evidenceId: broken,
			role: "retest",
		});
		expect(() =>
			evaluateFixedRule(db, null, {
				caseId,
				ruleId: "response-differential",
				inputs: { ...inputs, positive_control_flow_ids: [broken] },
			}),
		).toThrow(/fixed-requires-valid-positive-control/);
		const verdict = evaluateFixedRule(db, null, {
			caseId,
			ruleId: "response-differential",
			inputs,
		});
		expect(verdict).toMatchObject({ verdict: "fixed", verdict_source: "rule" });
		// the same stable fingerprint across evaluations; session metadata is not an input
		const confirm = evaluateVerdictRule(db, null, {
			caseId,
			ruleId: "response-differential",
			inputs: {
				control_flow_ids: [positive],
				probe_flow_ids: fixed,
				expectation: { control_status: 500 },
			},
		});
		expect(
			environmentFingerprint({
				target: { scheme: "http", host: "127.0.0.1", port },
				rule: { id: "response-differential", version: 1 },
			}),
		).toBe(
			environmentFingerprint({
				target: { scheme: "http", host: "127.0.0.1", port },
				rule: { id: "response-differential", version: 1 },
			}),
		);
		expect(confirm.verdict).toBe("inconclusive");
	});

	it("requires referenced flows to be linked case evidence", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin(() => ({ status: 200, body: "hi" }));
		createCase(db, { title: "unlinked" });
		const stranger = (await recordGet(db, port, "/x")).flowId;
		expect(() =>
			evaluateVerdictRule(db, null, {
				caseId: /** @type {number} */ (
					/** @type {Array<{ id: number }>} */ (
						db.prepare("SELECT id FROM investigation").all()
					)[0]?.id
				),
				ruleId: "response-differential",
				inputs: {
					control_flow_ids: [stranger],
					probe_flow_ids: [stranger],
					expectation: { probe_status: 200 },
				},
			}),
		).toThrow(/evidence-not-linked/);
	});

	it("rejects unknown rules", () => {
		const db = openDb(":memory:");
		const caseId = createCase(db, { title: "unknown" }).investigation.id;
		expect(() =>
			evaluateVerdictRule(db, null, {
				caseId,
				ruleId: "nope",
				inputs: {},
			}),
		).toThrow(/unknown-rule/);
	});
});

describe("verdict invalidation (Stage 2.5)", () => {
	it("flags the current verdict stale and audits when its evidence flows are deleted", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin((req) =>
			req.url === "/benign"
				? { status: 200, body: "welcome" }
				: { status: 500, body: "SQL syntax error" },
		);
		const caseId = createCase(db, { title: "invalidate" }).investigation.id;
		const control = (await recordGet(db, port, "/benign")).flowId;
		const probes = [];
		for (let i = 0; i < 3; i++)
			probes.push((await recordGet(db, port, "/x")).flowId);
		for (const id of [control, ...probes]) {
			attachEvidenceLink(db, {
				investigationId: caseId,
				kind: "flow",
				evidenceId: id,
				role: id === control ? "baseline" : "proof",
			});
		}
		evaluateVerdictRule(db, null, {
			caseId,
			ruleId: "response-differential",
			inputs: {
				control_flow_ids: [control],
				probe_flow_ids: probes,
				expectation: {
					control_status: 200,
					probe_status: 500,
					probe_contains: "SQL syntax",
				},
			},
		});
		expect(getCaseVerdict(db, caseId)?.stale).toBeFalsy();
		// deletions run through the API, which owns the invalidation sweep
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());
		const del = await app.inject({
			method: "DELETE",
			url: "/v1/flows",
			payload: { ids: probes },
		});
		expect(del.json()).toMatchObject({ deleted: 3, verdicts_invalidated: 1 });
		const stale = /** @type {Record<string, any>} */ (
			getCaseVerdict(db, caseId)
		);
		expect(stale.stale).toBe(true);
		expect(stale.stale_reason).toContain("no longer exists");
		expect(
			listAuditEntries(db).some((e) => e.action === "case-verdict-invalidated"),
		).toBe(true);
	});

	it("invalidates every rule-derived verdict when history is cleared", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await makeOrigin((req) =>
			req.url === "/benign"
				? { status: 200, body: "welcome" }
				: { status: 500, body: "SQL syntax error" },
		);
		const caseId = createCase(db, { title: "clear" }).investigation.id;
		const control = (await recordGet(db, port, "/benign")).flowId;
		const probes = [];
		for (let i = 0; i < 3; i++)
			probes.push((await recordGet(db, port, "/x")).flowId);
		for (const id of [control, ...probes]) {
			attachEvidenceLink(db, {
				investigationId: caseId,
				kind: "flow",
				evidenceId: id,
				role: id === control ? "baseline" : "proof",
			});
		}
		evaluateVerdictRule(db, null, {
			caseId,
			ruleId: "response-differential",
			inputs: {
				control_flow_ids: [control],
				probe_flow_ids: probes,
				expectation: {
					control_status: 200,
					probe_status: 500,
					probe_contains: "SQL syntax",
				},
			},
		});
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());
		const cleared = await app.inject({
			method: "DELETE",
			url: "/v1/flows",
			payload: { all: true },
		});
		expect(cleared.json()).toMatchObject({
			deleted: 4,
			verdicts_invalidated: 1,
		});
		expect(getCaseVerdict(db, caseId)?.stale).toBe(true);
	});
});

describe("dynamic-content normalizer", () => {
	it("equalizes tokens, timestamps and ids but keeps mechanism content", () => {
		const a = normalizeEvidence(
			`Set-Cookie: sid=abcdef123456; Path=/\ncsrf=<input name="csrfToken" value="aaa111"> at 2026-12-21T10:00:00Z id 7c9e6679-7425-40de-944b-e07fc1f90ae7 SQL syntax error`,
		);
		const b = normalizeEvidence(
			`Set-Cookie: sid=ffff9999aaaa; Path=/\ncsrf=<input name="csrfToken" value="bbb222"> at 2027-01-01T00:00:00Z id 00000000-0000-4000-8000-000000000000 SQL syntax error`,
		);
		expect(a).toBe(b);
		expect(a).toContain("SQL syntax error");
	});
});

describe("verdict REST surface (Stage 2.1)", () => {
	it("records operator overrides with provenance and refuses reasonless claims", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());
		const created = await app.inject({
			method: "POST",
			url: "/v1/cases",
			payload: { title: "rest verdict" },
		});
		const caseId = created.json().investigation.id;
		const refused = await app.inject({
			method: "POST",
			url: `/v1/cases/${caseId}/verdict`,
			payload: { verdict: "confirmed" },
		});
		expect(refused.statusCode).toBe(400);
		expect(refused.json().error).toBe("verdict-refused");
		const ok = await app.inject({
			method: "POST",
			url: `/v1/cases/${caseId}/verdict`,
			payload: { verdict: "confirmed", reason: "manual triage" },
		});
		expect(ok.json().verdict).toMatchObject({
			verdict: "confirmed",
			verdict_source: "operator",
		});
		const history = await app.inject({
			method: "GET",
			url: `/v1/cases/${caseId}/verdicts`,
		});
		expect(history.json().history).toHaveLength(1);
	});

	it("labels a PATCH verdict as an operator override, never rule-derived", async () => {
		const db = openDb(":memory:");
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());
		const created = await app.inject({
			method: "POST",
			url: "/v1/cases",
			payload: { title: "patch verdict" },
		});
		const caseId = created.json().investigation.id;
		const patched = await app.inject({
			method: "PATCH",
			url: `/v1/cases/${caseId}`,
			payload: { verdict: "fixed", reason: "operator verified the patch" },
		});
		expect(patched.json().verdict).toMatchObject({
			verdict: "fixed",
			verdict_source: "operator",
			verified_by: "user",
		});
		expect(listAuditEntries(db).some((e) => e.action === "case-verdict")).toBe(
			true,
		);
	});
});
