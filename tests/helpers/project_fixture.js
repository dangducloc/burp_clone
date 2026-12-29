import { BlobStore } from "../../engine/store/blobs.js";
import { openDb } from "../../engine/store/repo.js";

/**
 * Creates a deterministic project covering every Stage 2.1 merge policy.
 * @param {string} blobDir
 */
export function seedGoldenProject(blobDir) {
	const db = openDb(":memory:");
	const store = new BlobStore(blobDir);
	const big = Buffer.alloc(300_000, 0x5a);
	const bigRef = store.write(big).ref;
	const insertFlow = db.prepare(
		`INSERT INTO flow (ts_ms, scheme, host, port, method, target, state, source,
		 req_head, status, res_head, res_body_ref, res_body_len, tls_info, tags,
		 notes, parent_flow_id, exchange_id)
		 VALUES (@ts, 'https', 'golden.local', 443, 'GET', @target, 'complete',
		 'proxy', @req, 200, @res, @bodyRef, @bodyLen,
		 '{"protocol":"TLSv1.3","cipher":"AES"}', '["golden","parity"]',
		 @notes, @parent, @exchange)`,
	);
	const parentId = Number(
		insertFlow.run({
			ts: 1,
			target: "/parent",
			req: Buffer.from("GET /parent HTTP/1.1\r\nHost: golden.local\r\n\r\n"),
			res: Buffer.from("HTTP/1.1 302 Found\r\nLocation: /child\r\n\r\n"),
			bodyRef: null,
			bodyLen: 0,
			notes: "baseline redirect",
			parent: null,
			exchange: "exchange-parent",
		}).lastInsertRowid,
	);
	const childId = Number(
		insertFlow.run({
			ts: 2,
			target: "/child",
			req: Buffer.from("GET /child HTTP/1.1\r\nHost: golden.local\r\n\r\n"),
			res: Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 300000\r\n\r\n"),
			bodyRef: bigRef,
			bodyLen: big.length,
			notes: "proof notes",
			parent: parentId,
			exchange: "exchange-child",
		}).lastInsertRowid,
	);
	db.prepare(
		`INSERT INTO flow_text (flow_id, host, target, req_headers, res_headers, req_body, res_body)
		 VALUES (?, 'golden.local', '/child', 'Host: golden.local', 'Content-Type: text/plain', '', 'golden-needle')`,
	).run(childId);
	const findingId = Number(
		db
			.prepare(
				`INSERT INTO passive_finding (flow_id, ts_ms, check_id, severity, title, detail)
		 VALUES (?, 3, 'golden-check', 'high', 'Golden finding', 'proof detail')`,
			)
			.run(childId).lastInsertRowid,
	);
	const browserInsert = db.prepare(
		`INSERT INTO browser_event (flow_id, tab_id, frame_id, initiator, resource_type,
		 request_id, confidence, kind, url, ts_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	browserInsert.run(
		childId,
		"tab-1",
		"frame-1",
		'{"type":"script"}',
		"document",
		"cdp-1",
		0.9,
		"correlation",
		"https://golden.local/child",
		4,
	);
	browserInsert.run(
		null,
		null,
		null,
		null,
		null,
		null,
		0,
		"nav_blocked",
		"https://outside.local/",
		5,
	);
	const connInsert = db.prepare(
		"INSERT INTO conn_event (flow_id, ts_ms, host, port, kind, detail) VALUES (?, ?, ?, ?, ?, ?)",
	);
	connInsert.run(childId, 6, "golden.local", 443, "ws_upgrade", "linked");
	connInsert.run(null, 7, "tls.local", 443, "tls_handshake_fail", "standalone");
	const wsInsert = db.prepare(
		`INSERT INTO ws_message (flow_id, direction, opcode, payload, ts_ms, size, note,
		 disposition, via, original_payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	wsInsert.run(
		childId,
		"client_to_server",
		1,
		Buffer.from("hello"),
		8,
		5,
		null,
		"forwarded",
		null,
		null,
	);
	wsInsert.run(
		childId,
		"server_to_client",
		2,
		Buffer.from([0, 1, 2]),
		9,
		20,
		"truncated",
		"edited",
		"intercept",
		Buffer.from("original"),
	);
	const trailerInsert = db.prepare(
		"INSERT INTO flow_trailer (flow_id, direction, name, value, ts_ms) VALUES (?, ?, ?, ?, ?)",
	);
	trailerInsert.run(childId, "response", "x-proof", "one", 10);
	trailerInsert.run(childId, "response", "x-proof", "two", 11);
	const domInsert = db.prepare(
		`INSERT INTO dom_sink_event (flow_id, ts_ms, sink, target, page_url, frame_url, value, value_len, truncated)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const domSinkId = Number(
		domInsert.run(
			childId,
			12,
			"innerHTML",
			"#result",
			"https://golden.local/child",
			"",
			"<b>proof</b>",
			11,
			0,
		).lastInsertRowid,
	);
	domInsert.run(
		null,
		13,
		"eval",
		"worker",
		"https://unknown.local/",
		"",
		"proof()",
		7,
		0,
	);
	const tokenId = Number(
		db
			.prepare(
				"INSERT INTO oast_token (token, ts_ms, note, flow_id, label) VALUES ('golden-oast', 14, 'token note', ?, 'payload-label')",
			)
			.run(childId).lastInsertRowid,
	);
	const interactionInsert = db.prepare(
		`INSERT INTO oast_interaction (token_id, token, ts_ms, remote_addr, method, path,
		 host_header, headers, body, body_len, truncated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const interactionId = Number(
		interactionInsert.run(
			tokenId,
			"golden-oast",
			15,
			"127.0.0.1",
			"POST",
			"/callback",
			"oast.local",
			'[["x","y"]]',
			Buffer.from("callback"),
			8,
			0,
		).lastInsertRowid,
	);
	interactionInsert.run(
		null,
		"unknown-oast",
		16,
		"127.0.0.2",
		"GET",
		"/unknown",
		"oast.local",
		"[]",
		null,
		0,
		0,
	);
	const pocInsert = db.prepare(
		`INSERT INTO repeater_poc (ts_ms, name, scheme, port, host, target, method,
		 req_head, req_body, req_body_ref, req_body_len, flow_id, notes, claimed_at)
		 VALUES (?, ?, 'https', 443, 'golden.local', ?, 'POST', ?, NULL, ?, ?, ?, ?, ?)`,
	);
	const pendingPocId = Number(
		pocInsert.run(
			17,
			"pending-poc",
			"/pending",
			Buffer.from("POST /pending HTTP/1.1\r\n\r\n"),
			bigRef,
			big.length,
			childId,
			"pending notes",
			null,
		).lastInsertRowid,
	);
	pocInsert.run(
		18,
		"claimed-poc",
		"/claimed",
		Buffer.from("POST /claimed HTTP/1.1\r\n\r\n"),
		bigRef,
		big.length,
		null,
		"claimed notes",
		19,
	);
	db.prepare(
		"INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note) VALUES ('include', 'golden\\.local', '/private', 1, 'scope note')",
	).run();
	db.prepare(
		"INSERT INTO rule (target, regex, replacement, order_index, enabled) VALUES ('request', 'a', 'b', 3, 1)",
	).run();
	db.prepare(
		"INSERT INTO hook (created_ms, name, event, url, include_body, redact_secrets, max_bytes, timeout_ms, enabled) VALUES (20, 'golden-hook', 'on_request', 'https://hook.local/', 1, 0, 1234, 2222, 1)",
	).run();
	db.prepare(
		"INSERT INTO macro (ts_ms, name, request_b64, extractions, tokens, last_run_ms, last_status, last_error, notes) VALUES (21, 'golden-macro', 'R0VUIC8gSFRUUC8xLjENCg0K', '[{\"name\":\"csrf\"}]', '{\"csrf\":\"secret\"}', 22, 200, 'old error', 'macro notes')",
	).run();
	db.prepare(
		"INSERT INTO audit_log (ts_ms, actor, action, params, result_summary) VALUES (23, 'system', 'golden-audit', '{}', 'do not merge')",
	).run();
	const jobId = Number(
		db
			.prepare(`INSERT INTO intruder_job (ts_ms, state, mode, scheme, host, port, method, target, template_b64)
		 VALUES (24, 'done', 'sniper', 'http', 'golden.local', 80, 'GET', '/', 'R0VUIC8gSFRUUC8xLjENCg0K')`)
			.run().lastInsertRowid,
	);
	db.prepare(
		"INSERT INTO intruder_result (job_id, seq, position, payload, flow_id, status, res_len, matched, ts_ms) VALUES (?, 1, 0, 'proof', ?, 200, 10, 1, 25)",
	).run(jobId, childId);
	const caseId = Number(
		db
			.prepare(
				`INSERT INTO investigation (title, summary, severity, status, notes, remediation, verdict, created_ms, updated_ms)
		 VALUES ('golden case', 'proof case', 'high', 'retested', 'operator notes', 'fix it', 'vulnerable', 26, 27)`,
			)
			.run().lastInsertRowid,
	);
	const evidenceInsert = db.prepare(
		`INSERT INTO evidence_link (investigation_id, kind, evidence_id, role, note, created_ms)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	evidenceInsert.run(caseId, "flow", childId, "baseline", "baseline", 28);
	evidenceInsert.run(
		caseId,
		"oast_interaction",
		interactionId,
		"proof",
		"callback",
		29,
	);
	evidenceInsert.run(caseId, "dom_sink_event", domSinkId, "proof", "dom", 30);
	evidenceInsert.run(
		caseId,
		"passive_finding",
		findingId,
		"proof",
		"finding",
		31,
	);
	evidenceInsert.run(caseId, "repeater_poc", pendingPocId, "proof", "poc", 32);
	db.prepare(
		`INSERT INTO flow_relation (investigation_id, from_flow_id, to_flow_id, kind, created_ms)
		 VALUES (?, ?, ?, 'derived_from', 33)`,
	).run(caseId, childId, parentId);
	return { db, parentId, childId, tokenId, caseId, big, bigRef };
}
