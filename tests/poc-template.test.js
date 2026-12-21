// Stage 2.3 — POC format v1: replay templates with role placeholders and
// declared derived-value placeholders. The template hash covers placeholders
// only (stable across token rotation); materialization happens engine-side,
// re-extracts the derived value from the named control response on every
// replay, and its only egress is the raw local repeater_poc hand-off.
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
	createPocTemplate,
	getPocTemplate,
	listPocTemplates,
	materializePoc,
	pocTemplateHash,
} from "../engine/cases/poc_v1.js";
import { attachEvidenceLink } from "../engine/cases/repo.js";
import {
	createCase,
	materializePocToRepeater,
} from "../engine/cases/service.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import { listAuditEntries, listFlows, openDb } from "../engine/store/repo.js";
import { takeRepeaterPocs } from "../engine/tools/repeater.js";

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

/**
 * A login page whose CSRF token rotates on every fetch.
 * @param {string} tokenPrefix
 */
async function csrfOrigin(tokenPrefix) {
	let counter = 0;
	const server = http.createServer((_req, res) => {
		const token = `${tokenPrefix}-${++counter}-deadbeef`;
		const body = `<form method="POST" action="/login"><input type="hidden" name="csrf" value="${token}"><input name="user"></form>`;
		res.writeHead(200, {
			"content-type": "text/html",
			"content-length": Buffer.byteLength(body),
		});
		res.end(body);
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	origins.push(server);
	const port = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	return { port, current: () => `${tokenPrefix}-${counter}-deadbeef` };
}

/** @param {import("better-sqlite3").Database} db */
function labScope(db) {
	db.prepare(
		`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
		 VALUES ('include', '127[.]0[.]0[.]1', NULL, 1, 'poc lab')`,
	).run();
}

/**
 * Records one baseline GET of the CSRF page and links it to the case.
 * @param {import("better-sqlite3").Database} db
 * @param {number} caseId
 * @param {number} port
 */
async function recordBaseline(db, caseId, port) {
	const raw = Buffer.from(
		"GET /login HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
		"latin1",
	);
	const { flowId } = await sendRaw({
		db,
		raw,
		source: "repeater",
		scheme: "http",
		port,
	});
	attachEvidenceLink(db, {
		investigationId: caseId,
		kind: "flow",
		evidenceId: flowId,
		role: "baseline",
	});
	return flowId;
}

/** A v1 template posting to /login with a derived csrf placeholder. */
function loginTemplate() {
	return {
		version: 1,
		request: {
			method: "POST",
			scheme: "http",
			host: "127.0.0.1",
			port: 80,
			path: "/login",
			headers: [
				{ name: "Content-Type", value: "application/x-www-form-urlencoded" },
			],
			body_b64: Buffer.from(
				"user=admin&password=hunter2&csrf={{csrf}}",
				"latin1",
			).toString("base64"),
		},
		derived: [
			{
				name: "csrf",
				from_role: "baseline",
				pattern: 'name="csrf" value="([^"]+)"',
			},
		],
	};
}

describe("POC format v1 (Stage 2.3)", () => {
	it("materializes a fresh token from the control response on every replay", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port, current } = await csrfOrigin("tok");
		const caseId = createCase(db, { title: "csrf poc" }).investigation.id;
		await recordBaseline(db, caseId, port);
		const template = {
			...loginTemplate(),
			request: { ...loginTemplate().request, port },
		};
		const poc = /** @type {Record<string, any>} */ (
			createPocTemplate(db, {
				investigationId: caseId,
				name: "csrf replay",
				template,
			})
		);
		const first = materializePoc(db, null, poc.id);
		expect(first.tokens.csrf).toBe(current());
		expect(first.raw.toString("latin1")).toContain(`csrf=${current()}`);
		// new baseline evidence → the next replay extracts the fresh token
		await recordBaseline(db, caseId, port);
		const second = materializePoc(db, null, poc.id);
		expect(second.tokens.csrf).toBe(current());
		expect(second.tokens.csrf).not.toBe(first.tokens.csrf);
	});

	it("hashes the template, not the materialized values", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await csrfOrigin("tok");
		const caseId = createCase(db, { title: "hash" }).investigation.id;
		await recordBaseline(db, caseId, port);
		const template = {
			...loginTemplate(),
			request: { ...loginTemplate().request, port },
		};
		const poc = /** @type {Record<string, any>} */ (
			createPocTemplate(db, { investigationId: caseId, template })
		);
		expect(poc.template_hash).toBe(pocTemplateHash(template));
		materializePoc(db, null, poc.id);
		await recordBaseline(db, caseId, port);
		materializePoc(db, null, poc.id);
		expect(
			/** @type {Record<string, any>} */ (getPocTemplate(db, poc.id))
				.template_hash,
		).toBe(poc.template_hash);
	});

	it("stores no secret values in the template, the case bundle or the export", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await csrfOrigin("sk-secret");
		const caseId = createCase(db, { title: "no secrets" }).investigation.id;
		await recordBaseline(db, caseId, port);
		const template = {
			...loginTemplate(),
			request: { ...loginTemplate().request, port },
		};
		const poc = /** @type {Record<string, any>} */ (
			createPocTemplate(db, { investigationId: caseId, template })
		);
		const serialized = JSON.stringify(listPocTemplates(db, caseId));
		expect(serialized).not.toContain("sk-secret-1-deadbeef");
		// the placeholder travels inside the base64 body; decoded it is there
		const stored = JSON.parse(
			/** @type {Record<string, any>} */ (getPocTemplate(db, poc.id))
				.template_json,
		);
		const decodedBody = Buffer.from(stored.request.body_b64, "base64").toString(
			"latin1",
		);
		expect(decodedBody).toContain("csrf={{csrf}}");
		expect(decodedBody).not.toContain("sk-secret-1-deadbeef");
		// the materialized artifact is raw local (repeater_poc), not egress
		const parked = materializePocToRepeater(db, null, poc.id);
		expect(parked.sent).toBe(false);
		expect(
			listAuditEntries(db).some((e) => e.action === "poc-to-repeater"),
		).toBe(true);
		const taken = takeRepeaterPocs({ db, blobStore: null, limit: 5 });
		expect(taken).toHaveLength(1);
		expect(
			taken[0]?.request_b64
				? Buffer.from(taken[0].request_b64, "base64").toString("latin1")
				: "",
		).toContain("sk-secret-1-deadbeef");
	});

	it("creates and materializes without sending anything", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await csrfOrigin("tok");
		const caseId = createCase(db, { title: "no send" }).investigation.id;
		const baseline = await recordBaseline(db, caseId, port);
		const template = {
			...loginTemplate(),
			request: { ...loginTemplate().request, port },
		};
		createPocTemplate(db, { investigationId: caseId, template });
		const pocs = listPocTemplates(db, caseId);
		for (const poc of pocs)
			materializePoc(db, null, /** @type {number} */ (poc.id));
		expect(listFlows(db).length).toBe(1);
		expect(listFlows(db)[0]?.id).toBe(baseline);
	});

	it("refuses an expired template", async () => {
		const db = openDb(":memory:");
		labScope(db);
		const { port } = await csrfOrigin("tok");
		const caseId = createCase(db, { title: "expiry" }).investigation.id;
		await recordBaseline(db, caseId, port);
		const template = {
			...loginTemplate(),
			request: { ...loginTemplate().request, port },
		};
		const poc = /** @type {Record<string, any>} */ (
			createPocTemplate(db, {
				investigationId: caseId,
				template,
				expiresMs: Date.now() - 1,
			})
		);
		expect(() => materializePoc(db, null, poc.id)).toThrow(/poc-expired/);
	});

	it("refuses inline credentials and traversal in the template", () => {
		const db = openDb(":memory:");
		const base = loginTemplate();
		expect(() =>
			createPocTemplate(db, {
				template: {
					...base,
					request: {
						...base.request,
						headers: [{ name: "Authorization", value: "Bearer abc123" }],
					},
				},
			}),
		).toThrow(/poc-credential-inline/);
		expect(() =>
			createPocTemplate(db, {
				template: {
					...base,
					request: { ...base.request, path: "/a/../admin" },
				},
			}),
		).toThrow(/dot segment/);
	});
});
