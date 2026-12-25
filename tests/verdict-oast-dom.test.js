// Verdict rule catalog expansion (2026-12-25): `oast-interaction@1` (class
// oob) and `dom-sink@1` (class dom). Both rules confirm findings whose
// mechanism lives OUTSIDE the HTTP response body — OAST callbacks and DOM
// sink executions — with the same control + repeatability + mechanism
// skeleton as `response-differential@1`.
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateVerdictRule } from "../engine/cases/evaluate.js";
import { attachEvidenceLink } from "../engine/cases/repo.js";
import { createCase } from "../engine/cases/service.js";
import { getCaseVerdict } from "../engine/cases/verdict.js";
import { validatePlan } from "../engine/chain/plan.js";
import { executeNonSendStep } from "../engine/chain/steps.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import { openDb } from "../engine/store/repo.js";

/** @type {Array<import("node:http").Server | undefined>} */
const origins = [];
afterEach(async () => {
	for (const origin of origins.reverse()) {
		if (origin === undefined) continue;
		origin.closeAllConnections?.();
		await new Promise((resolve) => origin.close(resolve));
	}
	origins.length = 0;
});

/** @param {(req: import("node:http").IncomingMessage) => { status: number, body: string }} responder */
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
	return {
		port: /** @type {import("node:net").AddressInfo} */ (server.address()).port,
	};
}

/** @param {import("better-sqlite3").Database} db */
function labScope(db) {
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', '127[.]0[.]0[.]1', NULL, 1, 'verdict lab')`,
	).run();
}

/**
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

/** @param {import("better-sqlite3").Database} db @param {number} id */
function flowTs(db, id) {
	return /** @type {{ ts_ms: number }} */ (
		db.prepare("SELECT ts_ms FROM flow WHERE id = ?").get(id)
	).ts_ms;
}

/**
 * Three probe flows each paired with an OAST token that drew one callback
 * after the probe, plus a silent benign control token/flow.
 */
async function oobSetup() {
	const db = openDb(":memory:");
	labScope(db);
	const { port } = await makeOrigin(() => ({ status: 200, body: "ok" }));
	const caseId = createCase(db, { title: "blind ssrf" }).investigation.id;
	const probes = [];
	const probeTokens = [];
	for (let i = 0; i < 3; i++) {
		const token = `bcprobe${i}token`;
		const tokenId = createOastTokenRow(db, token);
		const flowId = (await recordGet(db, port, `/fetch?u=${token}`)).flowId;
		attachEvidenceLink(db, {
			investigationId: caseId,
			kind: "flow",
			evidenceId: flowId,
			role: "proof",
		});
		addOastHit(db, token, tokenId, flowTs(db, flowId) + 50);
		probes.push(flowId);
		probeTokens.push(tokenId);
	}
	const controlToken = "bccontroltoken";
	const controlTokenId = createOastTokenRow(db, controlToken);
	const control = (await recordGet(db, port, "/fetch?u=benign")).flowId;
	attachEvidenceLink(db, {
		investigationId: caseId,
		kind: "flow",
		evidenceId: control,
		role: "baseline",
	});
	return {
		db,
		port,
		caseId,
		probes,
		probeTokens,
		control,
		controlToken,
		controlTokenId,
		inputs: {
			probe_flow_ids: probes,
			oast_token_ids: probeTokens,
			control_flow_ids: [control],
			control_oast_token_ids: [controlTokenId],
		},
	};
}

/** @param {import("better-sqlite3").Database} db @param {string} token */
function createOastTokenRow(db, token) {
	return Number(
		db
			.prepare(
				"INSERT INTO oast_token (token, ts_ms, note, label) VALUES (?, ?, '', '')",
			)
			.run(token, Date.now()).lastInsertRowid,
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} token
 * @param {number} tokenId
 * @param {number} tsMs
 */
function addOastHit(db, token, tokenId, tsMs) {
	return Number(
		db
			.prepare(
				"INSERT INTO oast_interaction (token_id, token, ts_ms, method, path) VALUES (?, ?, ?, 'GET', ?)",
			)
			.run(tokenId, token, tsMs, `/${token}`).lastInsertRowid,
	);
}

/**
 * Three probe page flows with linked innerHTML sink events carrying the
 * marker, plus a clean benign control page load.
 */
async function domSetup() {
	const db = openDb(":memory:");
	labScope(db);
	const { port } = await makeOrigin(() => ({
		status: 200,
		body: "<div id=out></div>",
	}));
	const caseId = createCase(db, { title: "dom xss" }).investigation.id;
	const probes = [];
	const sinkIds = [];
	for (let i = 0; i < 3; i++) {
		const target = `/page?q=payload${i}`;
		const flowId = (await recordGet(db, port, target)).flowId;
		attachEvidenceLink(db, {
			investigationId: caseId,
			kind: "flow",
			evidenceId: flowId,
			role: "proof",
		});
		const sinkId = addDomSink(db, {
			sink: "innerHTML",
			pageUrl: `http://127.0.0.1:${port}${target}`,
			value: `<img src=x onerror=__bc_marker_${i}>`,
			flowId,
		});
		attachEvidenceLink(db, {
			investigationId: caseId,
			kind: "dom_sink_event",
			evidenceId: sinkId,
			role: "proof",
		});
		probes.push(flowId);
		sinkIds.push(sinkId);
	}
	const control = (await recordGet(db, port, "/page")).flowId;
	attachEvidenceLink(db, {
		investigationId: caseId,
		kind: "flow",
		evidenceId: control,
		role: "baseline",
	});
	return {
		db,
		port,
		caseId,
		probes,
		sinkIds,
		control,
		inputs: {
			probe_flow_ids: probes,
			control_flow_ids: [control],
			dom_sink_event_ids: sinkIds,
			expectation: { sink: "innerHTML", contains: "__bc_marker" },
		},
	};
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ sink: string, pageUrl: string, value: string, flowId: number | null }} event
 */
function addDomSink(db, event) {
	return Number(
		db
			.prepare(
				`INSERT INTO dom_sink_event (ts_ms, sink, target, page_url, value, value_len, flow_id)
				 VALUES (?, ?, 'div#out', ?, ?, ?, ?)`,
			)
			.run(
				Date.now(),
				event.sink,
				event.pageUrl,
				event.value,
				event.value.length,
				event.flowId,
			).lastInsertRowid,
	);
}

describe("oast-interaction rule (class oob)", () => {
	it("confirms from paired probe tokens that each drew a callback, with a silent control token", async () => {
		const s = await oobSetup();
		const verdict = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "oast-interaction",
			inputs: s.inputs,
		});
		expect(verdict).toMatchObject({
			verdict: "confirmed",
			verdict_source: "rule",
			rule_id: "oast-interaction",
			rule_version: 1,
		});
		expect(String(verdict.verdict_reason)).toContain(
			"out-of-band differential",
		);
		expect(getCaseVerdict(s.db, s.caseId)?.verdict).toBe("confirmed");
	});

	it("never confirms when a probe token drew no callback", async () => {
		const s = await oobSetup();
		s.db
			.prepare("DELETE FROM oast_interaction WHERE token_id = ?")
			.run(s.probeTokens[0]);
		const verdict = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "oast-interaction",
			inputs: s.inputs,
		});
		expect(verdict.verdict).toBe("inconclusive");
		expect(String(verdict.verdict_reason)).toContain("no OAST callback");
	});

	it("ignores callbacks that predate the probe exchange", async () => {
		const s = await oobSetup();
		s.db
			.prepare("UPDATE oast_interaction SET ts_ms = ? WHERE token_id = ?")
			.run(flowTs(s.db, s.probes[0]) - 1000, s.probeTokens[0]);
		const verdict = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "oast-interaction",
			inputs: s.inputs,
		});
		expect(verdict.verdict).toBe("inconclusive");
		expect(String(verdict.verdict_reason)).toContain("no OAST callback");
	});

	it("honours window_ms and min_interactions", async () => {
		const s = await oobSetup();
		s.db
			.prepare("UPDATE oast_interaction SET ts_ms = ? WHERE token_id = ?")
			.run(flowTs(s.db, s.probes[0]) + 5000, s.probeTokens[0]);
		const late = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "oast-interaction",
			inputs: { ...s.inputs, window_ms: 1000 },
		});
		expect(late.verdict).toBe("inconclusive");
		const few = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "oast-interaction",
			inputs: { ...s.inputs, min_interactions: 2 },
		});
		expect(few.verdict).toBe("inconclusive");
		expect(String(few.verdict_reason)).toContain("only 1 of 2");
	});

	it("treats a callback on a benign control token as a broken control", async () => {
		const s = await oobSetup();
		addOastHit(s.db, s.controlToken, s.controlTokenId, Date.now());
		const verdict = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "oast-interaction",
			inputs: s.inputs,
		});
		expect(verdict.verdict).toBe("inconclusive");
		expect(String(verdict.verdict_reason)).toContain("control broken");
	});

	it("rejects pairing mismatches, unknown tokens, reused tokens and unlinked flows", async () => {
		const s = await oobSetup();
		/** @param {Record<string, unknown>} inputs */
		const run = (inputs) =>
			evaluateVerdictRule(s.db, null, {
				caseId: s.caseId,
				ruleId: "oast-interaction",
				inputs,
			});
		expect(() =>
			run({ ...s.inputs, oast_token_ids: s.probeTokens.slice(0, 2) }),
		).toThrow(/must pair 1:1/);
		expect(() =>
			run({
				...s.inputs,
				control_oast_token_ids: [s.probeTokens[0]],
			}),
		).toThrow(/referenced twice/);
		expect(() =>
			run({ ...s.inputs, oast_token_ids: [9999, ...s.probeTokens.slice(1)] }),
		).toThrow(/unknown-oast-token/);
		const stranger = (await recordGet(s.db, s.port, "/stranger")).flowId;
		expect(() =>
			run({
				...s.inputs,
				probe_flow_ids: [...s.probes.slice(0, 2), stranger],
			}),
		).toThrow(/evidence-not-linked/);
	});
});

describe("dom-sink rule (class dom)", () => {
	it("confirms from correlated sink events against a clean control page", async () => {
		const s = await domSetup();
		const verdict = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "dom-sink",
			inputs: s.inputs,
		});
		expect(verdict).toMatchObject({
			verdict: "confirmed",
			verdict_source: "rule",
			rule_id: "dom-sink",
			rule_version: 1,
		});
		expect(String(verdict.verdict_reason)).toContain("DOM sink differential");
	});

	it("correlates by exact page URL when the extension could not link the flow", async () => {
		const s = await domSetup();
		const target = `/page?q=payload0`;
		const byUrl = addDomSink(s.db, {
			sink: "innerHTML",
			pageUrl: `http://127.0.0.1:${s.port}${target}`,
			value: "unlinked-row __bc_marker",
			flowId: null,
		});
		attachEvidenceLink(s.db, {
			investigationId: s.caseId,
			kind: "dom_sink_event",
			evidenceId: byUrl,
			role: "proof",
		});
		const verdict = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "dom-sink",
			inputs: s.inputs,
		});
		expect(verdict.verdict).toBe("confirmed");
	});

	it("never confirms a probe with no correlated sink event or a mismatched signal", async () => {
		const s = await domSetup();
		const extra = (await recordGet(s.db, s.port, "/page?q=nosink")).flowId;
		attachEvidenceLink(s.db, {
			investigationId: s.caseId,
			kind: "flow",
			evidenceId: extra,
			role: "proof",
		});
		const noSink = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "dom-sink",
			inputs: {
				...s.inputs,
				probe_flow_ids: [...s.probes.slice(0, 2), extra],
			},
		});
		expect(noSink.verdict).toBe("inconclusive");
		expect(String(noSink.verdict_reason)).toContain(
			"no correlated DOM sink event",
		);
		const wrongType = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "dom-sink",
			inputs: {
				...s.inputs,
				expectation: { sink: "eval", contains: "__bc_marker" },
			},
		});
		expect(wrongType.verdict).toBe("inconclusive");
		expect(String(wrongType.verdict_reason)).toContain(
			"did not match the declared expectation",
		);
	});

	it("treats a control page load showing the sink signal as a broken control", async () => {
		const s = await domSetup();
		addDomSink(s.db, {
			sink: "innerHTML",
			pageUrl: `http://127.0.0.1:${s.port}/page`,
			value: "benign page __bc_marker",
			flowId: s.control,
		});
		const verdict = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "dom-sink",
			inputs: s.inputs,
		});
		expect(verdict.verdict).toBe("inconclusive");
		expect(String(verdict.verdict_reason)).toContain("control broken");
	});

	it("respects min_repetitions and rejects unknown/unlinked evidence and bad expectations", async () => {
		const s = await domSetup();
		const single = evaluateVerdictRule(s.db, null, {
			caseId: s.caseId,
			ruleId: "dom-sink",
			inputs: {
				...s.inputs,
				probe_flow_ids: [s.probes[0]],
				dom_sink_event_ids: [s.sinkIds[0]],
			},
		});
		expect(single.verdict).toBe("inconclusive");
		expect(String(single.verdict_reason)).toContain("only 1 of 3");
		/** @param {Record<string, unknown>} inputs */
		const run = (inputs) =>
			evaluateVerdictRule(s.db, null, {
				caseId: s.caseId,
				ruleId: "dom-sink",
				inputs,
			});
		expect(() => run({ ...s.inputs, dom_sink_event_ids: [9999] })).toThrow(
			/unknown-dom-sink-event/,
		);
		const unlinked = addDomSink(s.db, {
			sink: "innerHTML",
			pageUrl: `http://127.0.0.1:${s.port}/page?q=payload0`,
			value: "__bc_marker",
			flowId: s.probes[0],
		});
		expect(() =>
			run({ ...s.inputs, dom_sink_event_ids: [...s.sinkIds, unlinked] }),
		).toThrow(/evidence-not-linked: dom sink event/);
		expect(() =>
			run({ ...s.inputs, expectation: { sink: "innerHTML", marker: "x" } }),
		).toThrow(/unknown expectation key/);
	});
});

describe("chain integration for the new rule classes", () => {
	/** @param {string} id */
	const sendStep = (id) => ({
		id,
		kind: "send",
		params: {
			request_b64: Buffer.from(
				`GET /${id} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`,
				"latin1",
			).toString("base64"),
		},
	});

	it("validates non-flow evidence ids against recorded rows at plan time", () => {
		const db = openDb(":memory:");
		const caseId = createCase(db, { title: "plan" }).investigation.id;
		const tokenId = createOastTokenRow(db, "bcplantoken");
		const controlTokenId = createOastTokenRow(db, "bccontrolplan");
		const sinkId = addDomSink(db, {
			sink: "innerHTML",
			pageUrl: "http://127.0.0.1:3000/p",
			value: "x",
			flowId: null,
		});
		const oobParams = {
			case_id: caseId,
			rule_id: "oast-interaction",
			refs: { probe: ["s1"], control: ["s1"] },
			oast_token_ids: [tokenId],
			control_oast_token_ids: [controlTokenId],
		};
		expect(() =>
			validatePlan(db, [
				sendStep("s1"),
				{ id: "v", kind: "verdict", params: oobParams },
			]),
		).not.toThrow();
		expect(() =>
			validatePlan(db, [
				sendStep("s1"),
				{
					id: "v",
					kind: "verdict",
					params: { ...oobParams, oast_token_ids: [9999] },
				},
			]),
		).toThrow(/unknown-oast-token/);
		const domParams = {
			case_id: caseId,
			rule_id: "dom-sink",
			refs: { probe: ["s1"], control: ["s1"] },
			dom_sink_event_ids: [sinkId],
			expectation: { sink: "innerHTML" },
		};
		expect(() =>
			validatePlan(db, [
				sendStep("s1"),
				{ id: "v", kind: "verdict", params: domParams },
			]),
		).not.toThrow();
		expect(() =>
			validatePlan(db, [
				sendStep("s1"),
				{
					id: "v",
					kind: "verdict",
					params: { ...domParams, dom_sink_event_ids: [9999] },
				},
			]),
		).toThrow(/unknown-dom-sink-event/);
	});

	it("executes an oob verdict step and attaches the callback evidence to the case", async () => {
		const s = await oobSetup();
		const runId = Number(
			s.db
				.prepare(
					`INSERT INTO chain_run (contract_json, contract_hash, plan_json, plan_hash, status, created_ms, expires_at_ms)
					 VALUES ('{}', 'h', '[]', 'h', 'running', ?, ?)`,
				)
				.run(Date.now(), Date.now() + 60000).lastInsertRowid,
		);
		const addStep = (
			/** @type {string} */ stepId,
			/** @type {number} */ flowId,
		) =>
			s.db
				.prepare(
					`INSERT INTO chain_step (run_id, step_id, kind, params_json, status, flow_id)
					 VALUES (?, ?, 'send', '{}', 'complete', ?)`,
				)
				.run(runId, stepId, flowId);
		addStep("p1", s.probes[0]);
		addStep("p2", s.probes[1]);
		addStep("p3", s.probes[2]);
		addStep("c1", s.control);
		const params = {
			case_id: s.caseId,
			rule_id: "oast-interaction",
			refs: { probe: ["p1", "p2", "p3"], control: ["c1"] },
			oast_token_ids: s.probeTokens,
			control_oast_token_ids: [s.controlTokenId],
		};
		const outcome = await executeNonSendStep(
			s.db,
			null,
			runId,
			{ kind: "verdict" },
			params,
		);
		expect(outcome.status).toBe("complete");
		const result = JSON.parse(String(outcome.resultJson));
		expect(result).toMatchObject({
			verdict: "confirmed",
			rule_id: "oast-interaction",
		});
		const kinds = s.db
			.prepare(
				"SELECT kind, COUNT(*) AS n FROM evidence_link WHERE investigation_id = ? GROUP BY kind",
			)
			.all(s.caseId);
		expect(kinds).toContainEqual({ kind: "oast_interaction", n: 3 });
	});
});
