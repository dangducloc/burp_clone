import http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportCaseMarkdown } from "../engine/cases/report.js";
import {
	attachCaseEvidence,
	createCase,
	getCase,
	recordCaseRetest,
	updateCase,
} from "../engine/cases/service.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import {
	addDomSinkEvent,
	addOastInteraction,
	addRepeaterPoc,
	createOastToken,
	listAuditEntries,
	listFlows,
	openDb,
	savePassiveFindings,
} from "../engine/store/repo.js";

/** @type {http.Server | null} */
let origin = null;
/** @type {import("better-sqlite3").Database} */
let db = /** @type {any} */ (undefined);
let originPort = 0;

beforeEach(async () => {
	const server = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain", "content-length": 10 });
		res.end("vulnerable");
	});
	origin = server;
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	originPort = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	db = openDb(":memory:");
	db.prepare(
		"INSERT INTO scope_rule (kind, host_regex, enabled) VALUES ('include', '^127\\.0\\.0\\.1$', 1)",
	).run();
});

afterEach(async () => {
	db?.close();
	if (origin !== null) {
		origin.closeAllConnections?.();
		await new Promise((resolve) => origin?.close(resolve));
	}
	origin = null;
	db = /** @type {any} */ (undefined);
});

/** @param {number} id */
function caseById(id) {
	const bundle = getCase(db, id);
	if (bundle === undefined) throw new Error(`case ${id} missing`);
	return bundle;
}

function raw(path = "/case") {
	return Buffer.from(
		`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nAuthorization: Bearer topsecret\r\nConnection: close\r\n\r\n`,
		"latin1",
	);
}

async function baseline() {
	return await sendRaw({
		scheme: "http",
		db,
		blobStore: null,
		raw: raw(),
		source: "repeater",
		port: originPort,
	});
}

describe("Case Files service", () => {
	it("records an explicit retest with lineage, verdict, and a redacted report", async () => {
		const base = await baseline();
		const created = createCase(db, {
			title: "Case <demo>",
			summary: "proof",
			baselineFlowId: base.flowId,
		});
		expect(created.investigation.status).toBe("draft");
		const retest = await recordCaseRetest(db, null, {
			caseId: created.investigation.id,
			baselineFlowId: base.flowId,
			raw: raw(),
			port: originPort,
			verdict: "fixed",
		});
		expect(retest.comparison.equal).toBe(true);
		const bundle = caseById(created.investigation.id);
		expect(bundle.investigation.status).toBe("fixed");
		expect(bundle.investigation.verdict).toBe("fixed");
		expect(bundle.relations).toHaveLength(1);
		expect(bundle.relations[0]).toMatchObject({
			from_flow_id: retest.flow_id,
			to_flow_id: base.flowId,
			kind: "retest_of",
		});
		expect(bundle.evidence.map((link) => link.role).sort()).toEqual([
			"baseline",
			"retest",
		]);
		expect(listFlows(db)).toHaveLength(2);
		const markdown = exportCaseMarkdown(db, null, bundle);
		expect(markdown).toContain("Case \\<demo\\>");
		expect(markdown).toContain("equal=true");
		expect(markdown).toContain("sha256");
		expect(markdown).not.toContain("topsecret");
		expect(markdown).not.toContain("vulnerable\n");
	});

	it("validates evidence existence and case status transitions", async () => {
		const base = await baseline();
		const created = createCase(db, {
			title: "Lifecycle",
			baselineFlowId: base.flowId,
		});
		expect(() =>
			attachCaseEvidence(db, {
				caseId: created.investigation.id,
				kind: "flow",
				evidenceId: 999999,
				role: "proof",
			}),
		).toThrow(/evidence not found/);
		expect(() =>
			updateCase(db, created.investigation.id, { status: "fixed" }),
		).toThrow(/invalid case status transition/);
		const tokenId = createOastToken(db, {
			token: "case-token",
			flowId: base.flowId,
		});
		const interactionId = addOastInteraction(db, {
			tokenId,
			token: "case-token",
			path: "/proof",
		});
		const domId = addDomSinkEvent(db, {
			sink: "innerHTML",
			flowId: base.flowId,
		});
		const findingId = savePassiveFindings(db, base.flowId, [
			{
				id: "header",
				severity: "low",
				title: "Missing header",
				detail: "proof",
			},
		]);
		const pocId = addRepeaterPoc(db, {
			name: "proof",
			scheme: "http",
			host: "127.0.0.1",
			target: "/case",
			method: "GET",
			reqHead: Buffer.from("GET /case HTTP/1.1\r\n\r\n"),
			reqBody: { inline: null, ref: null, len: 0, seen: null, truncated: 0 },
			flowId: base.flowId,
		});
		/** @type {Array<[string, number]>} */
		const proofs = [
			["oast_interaction", interactionId],
			["dom_sink_event", domId],
			["passive_finding", findingId],
			["repeater_poc", pocId],
		];
		for (const [kind, evidenceId] of proofs) {
			const bundle = attachCaseEvidence(db, {
				caseId: created.investigation.id,
				kind,
				evidenceId,
				role: "proof",
			});
			const last = bundle.evidence.at(-1);
			expect(last?.kind).toBe(kind);
		}
		const bundle = caseById(created.investigation.id);
		expect(bundle.evidence).toHaveLength(5);
		const markdown = exportCaseMarkdown(db, null, bundle);
		expect(markdown).toContain("Callback");
		expect(markdown).toContain("innerHTML");
		expect(markdown).toContain("Missing header");
	});

	it("refuses an out-of-scope retest without linking evidence", async () => {
		const base = await baseline();
		const created = createCase(db, {
			title: "Scope guard",
			baselineFlowId: base.flowId,
		});
		await expect(
			recordCaseRetest(db, null, {
				caseId: created.investigation.id,
				baselineFlowId: base.flowId,
				raw: Buffer.from("GET / HTTP/1.1\r\nHost: outside.example\r\n\r\n"),
				verdict: "fixed",
			}),
		).rejects.toThrow(/out-of-scope/);
		expect(caseById(created.investigation.id).evidence).toHaveLength(1);
		expect(
			listAuditEntries(db).some((entry) => entry.action === "case-retest"),
		).toBe(false);
	});
});
