// Secret boundary tests (Phase 3 Stage 1.2).
//
// The gate: zero secrets cross egress. Every secret SHAPE documented in
// docs/egress.md is seeded into recorded traffic, then every MCP surface is
// called and the outputs are scanned: the raw value must appear NOWHERE in
// MCP output, the audit log or a case report — and the raw project backup is
// explicitly EXCLUDED (it is trusted-local by design and legitimately holds
// raw bytes).
//
// The shapes: credential header values, bearer tokens, JSON password-like
// fields, URL query tokens, Luhn-valid PANs, provider API keys, and an
// operator custom pattern (BC_REDACT_EXTRA) end to end.

import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import { exportProjectSnapshot } from "../engine/project/snapshot.js";
import { openSnapshot } from "../engine/project/snapshot_io.js";
import {
	addScopeRule,
	listAuditEntries,
	listFlows,
	openDb,
} from "../engine/store/repo.js";

/** The secret shapes under test — each must never appear in egress output. */
const SECRETS = {
	bearer: "Bearer v1.SuPerSecRetBearerTokenValue.abcdefghijklmnopqrstuvwx",
	cookieValue: "sessionid=deadbeefcafebabe1234567890",
	password: "hunter2-s3cr3t-pa55word",
	accessToken: "ya29.a0ARW5m74-SUPER-SECRET-ACCESS-TOKEN-value",
	queryToken: "QUERYTOK-9f8e7d6c5b4a321",
	pan: "4111 1111 1111 1111",
	providerKey: "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890",
	internal: "INTERNAL-482913",
};
/**
 * The raw values the outputs must never contain (marker kinds may show).
 * SECRETS.internal is NOT here: it is an operator CUSTOM pattern — masked
 * only when BC_REDACT_EXTRA carries it (checked in its own test).
 */
const RAW_VALUES = [
	SECRETS.bearer.replace("Bearer ", ""),
	SECRETS.cookieValue,
	SECRETS.password,
	SECRETS.accessToken,
	SECRETS.queryToken,
	SECRETS.pan,
	SECRETS.providerKey,
];

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
/** @type {Array<[string, string | undefined]>} */
const envSaved = [];

beforeEach(() => {
	process.env.BC_ROLE_KEY_PATH = join(
		mkdtempSync(join(tmpdir(), "bc-secrets-")),
		"role-key",
	);
});

afterEach(async () => {
	delete process.env.BC_ROLE_KEY_PATH;
	for (const [key, value] of envSaved.reverse()) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	envSaved.length = 0;
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	}
});

/** @type {string[]} */
const tempDirs = [];

/**
 * @param {string} key
 * @param {string} value
 */
function setEnv(key, value) {
	envSaved.push([key, process.env[key]]);
	process.env[key] = value;
}

/**
 * An origin that answers with every secret shape at once.
 * @returns {Promise<number>} the port
 */
async function secretOrigin() {
	const body = JSON.stringify({
		user: "admin",
		password: SECRETS.password,
		access_token: SECRETS.accessToken,
		card: SECRETS.pan,
		provider: SECRETS.providerKey,
		ref: SECRETS.internal,
		link: `https://cdn.example/x?token=${SECRETS.queryToken}`,
	});
	const server = http.createServer((req, res) => {
		res.writeHead(200, {
			"content-type": "application/json",
			"content-length": Buffer.byteLength(body),
		});
		res.end(body);
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	cleanups.push(
		() =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve(undefined));
			}),
	);
	return /** @type {import("node:net").AddressInfo} */ (server.address()).port;
}

/**
 * A fresh engine MCP client (scope: 127.0.0.1) + the shared db handle.
 */
async function makeClient() {
	const db = openDb(":memory:");
	addScopeRule(db, { kind: "include", hostRegex: "^127\\.0\\.0\\.1$" });
	const server = createMcpServer({ db, blobStore: null });
	const client = new Client({ name: "secret-boundary", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await client.connect(clientT);
	cleanups.push(async () => {
		await client.close();
		db.close();
	});
	return { client, db };
}

/**
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 */
async function call(client, name, args = {}) {
	const res = await client.callTool({ name, arguments: args });
	const first = /** @type {{ content: Array<{ text?: string }> }} */ (res)
		.content[0];
	return { text: first.text ?? "", isError: res.isError === true };
}

/**
 * Records one flow whose request carries credential headers and whose
 * response carries every body secret shape. Returns the flow id.
 * @param {Client} client
 * @param {number} port
 */
async function seedSecretFlow(client, port) {
	const body = `{"password":"${SECRETS.password}"}`;
	const raw =
		`POST /login?token=${SECRETS.queryToken} HTTP/1.1\r\n` +
		`Host: 127.0.0.1:${port}\r\n` +
		`Authorization: ${SECRETS.bearer}\r\n` +
		`Cookie: ${SECRETS.cookieValue}\r\n` +
		"Content-Type: application/json\r\n" +
		`Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n` +
		body;
	const out = await call(client, "send_request", {
		request_b64: Buffer.from(raw, "latin1").toString("base64"),
		scheme: "http",
		port,
	});
	expect(out.isError).toBe(false);
	const flowId = JSON.parse(out.text).flow_id;
	return /** @type {number} */ (flowId);
}

/**
 * Asserts no raw secret value appears in the text.
 * @param {string} text
 * @param {string} label
 */
function assertNoSecrets(text, label) {
	for (const value of RAW_VALUES) {
		expect(text, `${label} leaked ${value.slice(0, 12)}…`).not.toContain(value);
	}
}

describe("the secret boundary (Stage 1.2)", () => {
	it("get_flow returns redacted heads — credential values never leave", async () => {
		const { client } = await makeClient();
		const port = await secretOrigin();
		const flowId = await seedSecretFlow(client, port);
		const flow = await call(client, "get_flow", { id: flowId });
		assertNoSecrets(flow.text, "get_flow");
		const parsed = JSON.parse(flow.text);
		expect(parsed.credential_headers_redacted).toBe(true);
		const reqHead = Buffer.from(parsed.req_head_b64, "base64").toString(
			"latin1",
		);
		expect(reqHead).toContain("[redacted:authorization]");
		expect(reqHead).toContain("[redacted:cookie]");
		// the target's query token is masked too (flowSummary + get_flow)
		expect(parsed.target).toContain("[redacted:query-token]");
		const listed = await call(client, "list_flows", {});
		assertNoSecrets(listed.text, "list_flows");
	});

	it("get_flow_body redacts every body shape and reports the kinds", async () => {
		const { client } = await makeClient();
		const port = await secretOrigin();
		const flowId = await seedSecretFlow(client, port);
		const body = await call(client, "get_flow_body", {
			id: flowId,
			side: "res",
		});
		assertNoSecrets(body.text, "get_flow_body(res)");
		const parsed = JSON.parse(body.text);
		expect(parsed.untrusted).toBe(true);
		expect(parsed.redacted).toEqual(
			expect.arrayContaining(["api-key", "field", "pan", "query-token"]),
		);
		expect(parsed.data).toContain("[redacted:field]");
		// the request body (password field) is redacted as well
		const reqBody = await call(client, "get_flow_body", {
			id: flowId,
			side: "req",
		});
		assertNoSecrets(reqBody.text, "get_flow_body(req)");
	});

	it("export_request and mutate_flow egress redacted, marked, and still valid bytes", async () => {
		const { client } = await makeClient();
		const port = await secretOrigin();
		const flowId = await seedSecretFlow(client, port);

		const exported = await call(client, "export_request", {
			flow_id: flowId,
			format: "curl",
		});
		assertNoSecrets(exported.text, "export_request");
		expect(exported.text).toContain("[redacted:");

		const mutated = await call(client, "mutate_flow", {
			flow_id: flowId,
			mutation: { op: "set_point", point_id: "query.token", value: "probe" },
		});
		assertNoSecrets(mutated.text, "mutate_flow");
		const parsed = JSON.parse(mutated.text);
		expect(parsed.credential_headers_redacted).toBe(true);
		expect(parsed.note).toContain("Stage 1.2");
		// the returned bytes are still a VALID request: head parses, and the
		// Content-Length matches the (redacted) body
		const bytes = Buffer.from(parsed.request_b64, "base64").toString("latin1");
		const headEnd = bytes.indexOf("\r\n\r\n");
		expect(headEnd).toBeGreaterThan(0);
		const head = bytes.slice(0, headEnd);
		const bodyLen = Buffer.byteLength(bytes.slice(headEnd + 4), "latin1");
		expect(head).toContain(`Content-Length: ${bodyLen}`);
	});

	it("compare diffs carry redacted line content", async () => {
		const { client } = await makeClient();
		const port = await secretOrigin();
		const a = await seedSecretFlow(client, port);
		const b = await seedSecretFlow(client, port);
		const diff = await call(client, "compare", {
			a_flow_id: a,
			a_side: "res",
			b_flow_id: b,
			b_side: "res",
		});
		assertNoSecrets(diff.text, "compare");
	});

	it("run_code output is redacted end to end (script echoes tool data)", async () => {
		const { client } = await makeClient();
		const port = await secretOrigin();
		const flowId = await seedSecretFlow(client, port);
		const out = await call(client, "run_code", {
			code: `const r = await bc.get_flow_body({ id: ${flowId}, side: "res" });
				// the facade resolves {ok, data} — data is the tool envelope,
				// and envelope.data is the body text: ALREADY redacted upstream.
				// The constructed string is what run_code-level redaction must catch.
				return { echoed: r.data.data, constructed: '{"password":"${SECRETS.password}"}' };`,
		});
		expect(out.isError).toBe(false);
		assertNoSecrets(out.text, "run_code");
		const parsed = JSON.parse(out.text);
		expect(parsed.ok).toBe(true);
		expect(parsed.result.echoed).toContain("[redacted:field]");
		expect(parsed.result.constructed).toContain("[redacted:field]");
		expect(parsed.redacted).toEqual(expect.arrayContaining(["field"]));
	});

	it("record_retest res_b64 leaves redacted", async () => {
		const { client } = await makeClient();
		const port = await secretOrigin();
		const flowId = await seedSecretFlow(client, port);
		const created = await call(client, "create_case", {
			title: "Retest boundary",
			summary: "retest egress",
			baseline_flow_id: flowId,
		});
		const caseId = JSON.parse(created.text).investigation.id;
		const raw = `GET /login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`;
		const retest = await call(client, "record_retest", {
			case_id: caseId,
			baseline_flow_id: flowId,
			raw_b64: Buffer.from(raw, "latin1").toString("base64"),
			scheme: "http",
			port,
			verdict: "vulnerable",
		});
		expect(retest.isError).toBe(false);
		assertNoSecrets(retest.text, "record_retest");
		// the response body was the JSON with every shape — decoded, it is redacted
		const resB64 = JSON.parse(retest.text).res_b64;
		const decoded = Buffer.from(resB64, "base64").toString("utf8");
		assertNoSecrets(decoded, "record_retest decoded");
		expect(decoded).toContain("[redacted:field]");
	});

	it("audit entries carry no raw secrets", async () => {
		const { client, db } = await makeClient();
		const port = await secretOrigin();
		await seedSecretFlow(client, port);
		const audit = listAuditEntries(db)
			.map((entry) => JSON.stringify(entry))
			.join("\n");
		assertNoSecrets(audit, "audit");
		expect(listFlows(db).length).toBeGreaterThan(0);
	});

	it("applies operator custom patterns end to end (BC_REDACT_EXTRA)", async () => {
		setEnv(
			"BC_REDACT_EXTRA",
			JSON.stringify([{ name: "internal-id", pattern: "INTERNAL-\\d{6}" }]),
		);
		const { client } = await makeClient();
		const port = await secretOrigin();
		const flowId = await seedSecretFlow(client, port);
		const body = await call(client, "get_flow_body", {
			id: flowId,
			side: "res",
		});
		expect(body.text).not.toContain(SECRETS.internal);
		expect(body.text).toContain("[redacted:internal-id]");
	});

	it("the raw project backup is excluded from the egress checks (trusted-local by design)", () => {
		// the snapshot is a RAW LOCAL backup: it legitimately contains the raw
		// bytes. Sharing uses redacted exports (Stage 7) — this test pins the
		// boundary instead of pretending the backup is clean.
		const dir = mkdtempSync(join(tmpdir(), "bc-secrets-snap-"));
		tempDirs.push(dir);
		const db = openDb(join(dir, "project.sqlite"));
		addScopeRule(db, { kind: "include", hostRegex: "^127\\.0\\.0\\.1$" });
		db.prepare(
			`INSERT INTO flow (ts_ms, scheme, host, port, method, target, state, source, req_head, in_scope)
			 VALUES (1, 'http', '127.0.0.1', 80, 'GET', '/', 'complete', 'agent', ?, 1)`,
		).run(
			Buffer.from(
				`GET / HTTP/1.1\r\nAuthorization: ${SECRETS.bearer}\r\n\r\n`,
				"latin1",
			),
		);
		const stats = exportProjectSnapshot(
			db,
			join(dir, "blobs"),
			join(dir, "snap.sqlite"),
		);
		db.close();
		expect(stats.flows).toBe(1);
		// raw bytes are in the backup — that is the documented exclusion
		const snap = openSnapshot(join(dir, "snap.sqlite"));
		const row = /** @type {{ req_head: Buffer }} */ (
			snap.prepare("SELECT req_head FROM flow").get()
		);
		snap.close();
		expect(row.req_head.toString("latin1")).toContain(SECRETS.bearer);
	});
});
