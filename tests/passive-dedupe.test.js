// Phase 3 Stage 0.8 — cross-flow passive dedupe. Findings group by the
// versioned root-cause signature (check_id, signature_version, root_cause_key)
// derived from stable rule/evidence fields, never from free-text detail.
// Per-flow occurrence provenance is retained; rescan stays idempotent.
import { describe, expect, it } from "vitest";
import { parseResponse } from "../engine/http/parser.js";
import {
	listPassiveFindingGroups,
	listPassiveFindings,
	listPassiveGroupOccurrences,
	openDb,
	savePassiveFindings,
} from "../engine/store/repo.js";
import { runPassiveChecks } from "../engine/tools/passive/checks.js";

/** @param {string} s */
const buf = (s) => Buffer.from(s, "latin1");

/**
 * @param {{ host?: string, cookie?: string, server?: string }} [opts]
 */
function response(opts = {}) {
	const cookie =
		opts.cookie === undefined ? "" : `Set-Cookie: ${opts.cookie}\r\n`;
	const server = opts.server === undefined ? "" : `Server: ${opts.server}\r\n`;
	const html = "<html><body>hi</body></html>";
	return buf(
		`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n${cookie}${server}Content-Length: ${html.length}\r\n\r\n${html}`,
	);
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} flowId
 * @param {Buffer} raw
 * @param {string} [bodyText]
 * @param {"http" | "https"} [scheme]
 */
function scanAndSave(db, flowId, raw, bodyText = "", scheme) {
	const res = parseResponse(typeof raw === "string" ? buf(raw) : raw);
	savePassiveFindings(
		db,
		flowId,
		runPassiveChecks(res, bodyText, scheme === undefined ? {} : { scheme }),
	);
}

describe("passive dedupe (Stage 0.8)", () => {
	it("collapses the same root cause across many flows into one group with occurrences", () => {
		const db = openDb(":memory:");
		// 10 flows, same vulnerable response shape (the 904-rows-for-6-causes
		// pattern from ENG18)
		for (let i = 1; i <= 10; i++) {
			db.prepare(
				`INSERT INTO flow (ts_ms, source, scheme, host, port, method, target, req_head, fidelity, in_scope, state)
				 VALUES (?, 'proxy', 'http', 'lab.test', 80, 'GET', '/p', ?, 'raw', 1, 'complete')`,
			).run(Date.now() + i, buf("GET /p HTTP/1.1\r\nHost: lab.test\r\n\r\n"));
			scanAndSave(db, i, response());
		}
		const rows = listPassiveFindings(db, { limit: 1000 });
		// per-occurrence rows are unchanged: 10 flows x (CSP + x-content-type
		// + 3 html-only headers) each = 50 rows
		expect(rows.length).toBe(50);
		const groups = listPassiveFindingGroups(db, { limit: 100 });
		// one group per (check, key): 5 distinct missing headers on HTML
		expect(groups.map((g) => g.check_id).sort()).toEqual([
			"missing-content-security-policy",
			"missing-permissions-policy",
			"missing-referrer-policy",
			"missing-x-content-type-options",
			"missing-x-frame-options",
		]);
		const csp = groups.find(
			(g) => g.check_id === "missing-content-security-policy",
		);
		expect(csp?.occurrences).toBe(10);
		expect(csp?.flows).toBe(10);
		expect(csp?.root_cause_key).toBe("header:content-security-policy");
		const occ = listPassiveGroupOccurrences(db, {
			checkId: /** @type {any} */ (csp).check_id,
			signatureVersion: 1,
			rootCauseKey: /** @type {any} */ (csp).root_cause_key,
		});
		expect(occ).toHaveLength(10);
		expect(new Set(occ.map((o) => o.flow_id)).size).toBe(10);
	});

	it("keeps distinct root causes separate (per cookie name, per leaking component)", () => {
		const db = openDb(":memory:");
		db.prepare(
			`INSERT INTO flow (ts_ms, source, scheme, host, port, method, target, req_head, fidelity, in_scope, state)
			 VALUES (?, 'proxy', 'https', 'lab.test', 443, 'GET', '/a', ?, 'raw', 1, 'complete')`,
		).run(Date.now(), buf("GET /a HTTP/1.1\r\nHost: lab.test\r\n\r\n"));
		db.prepare(
			`INSERT INTO flow (ts_ms, source, scheme, host, port, method, target, req_head, fidelity, in_scope, state)
			 VALUES (?, 'proxy', 'https', 'lab.test', 443, 'GET', '/b', ?, 'raw', 1, 'complete')`,
		).run(Date.now(), buf("GET /b HTTP/1.1\r\nHost: lab.test\r\n\r\n"));
		scanAndSave(db, 1, response({ cookie: "session=x; Path=/" }), "", "https");
		scanAndSave(db, 2, response({ cookie: "prefs=y; Path=/" }), "", "https");
		const groups = listPassiveFindingGroups(db, { limit: 100 });
		const cookieGroups = groups.filter(
			(g) => g.check_id === "cookie-missing-secure",
		);
		// two different cookies = two different root causes, even though the
		// free-text details are nearly identical
		expect(cookieGroups.map((g) => g.root_cause_key).sort()).toEqual([
			"cookie:prefs",
			"cookie:session",
		]);
	});

	it("groups version disclosures by leaking component, not version digits", () => {
		const db = openDb(":memory:");
		db.prepare(
			`INSERT INTO flow (ts_ms, source, scheme, host, port, method, target, req_head, fidelity, in_scope, state)
			 VALUES (?, 'proxy', 'http', 'lab.test', 80, 'GET', '/v', ?, 'raw', 1, 'complete')`,
		).run(Date.now(), buf("GET /v HTTP/1.1\r\nHost: lab.test\r\n\r\n"));
		db.prepare(
			`INSERT INTO flow (ts_ms, source, scheme, host, port, method, target, req_head, fidelity, in_scope, state)
			 VALUES (?, 'proxy', 'http', 'lab.test', 80, 'GET', '/w', ?, 'raw', 1, 'complete')`,
		).run(Date.now(), buf("GET /w HTTP/1.1\r\nHost: lab.test\r\n\r\n"));
		scanAndSave(db, 1, response({ server: "Apache/2.4.1" }));
		scanAndSave(db, 2, response({ server: "Apache/2.4.50" }));
		const groups = listPassiveFindingGroups(db, {
			limit: 100,
			severity: "low",
		});
		const versionGroups = groups.filter(
			(g) => g.check_id === "version-disclosure-header",
		);
		expect(versionGroups).toHaveLength(1);
		expect(versionGroups[0]?.root_cause_key).toBe("header-version:server");
		expect(versionGroups[0]?.occurrences).toBe(2);
	});

	it("rescan is idempotent: same flow rescanned yields the same groups", () => {
		const db = openDb(":memory:");
		db.prepare(
			`INSERT INTO flow (ts_ms, source, scheme, host, port, method, target, req_head, fidelity, in_scope, state)
			 VALUES (?, 'proxy', 'http', 'lab.test', 80, 'GET', '/r', ?, 'raw', 1, 'complete')`,
		).run(Date.now(), buf("GET /r HTTP/1.1\r\nHost: lab.test\r\n\r\n"));
		const raw = response({ cookie: "sid=1" });
		scanAndSave(db, 1, raw);
		const first = listPassiveFindingGroups(db, { limit: 100 });
		const rowsFirst = listPassiveFindings(db, { limit: 1000 }).length;
		scanAndSave(db, 1, raw);
		expect(listPassiveFindings(db, { limit: 1000 }).length).toBe(rowsFirst);
		const second = listPassiveFindingGroups(db, { limit: 100 });
		// same groups, modulo the wall clock (first/last_seen are timestamps)
		/** @param {import("../engine/store/repo.js").PassiveGroupRow} g */
		const project = (g) => ({
			check_id: g.check_id,
			root_cause_key: g.root_cause_key,
			severity: g.severity,
			title: g.title,
			occurrences: g.occurrences,
			flows: g.flows,
		});
		expect(second.map(project)).toEqual(first.map(project));
	});
});
