import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BatchWriter } from "../engine/store/batch_writer.js";
import {
	BlobStore,
	decodeText,
	INLINE_MAX,
	storeBody,
} from "../engine/store/blobs.js";
import {
	addAuditEntry,
	addConnEvent,
	addIntruderResult,
	addScopeRule,
	applyMigrations,
	createFlow,
	createIntruderJob,
	deleteFlows,
	finishFlow,
	getFlow,
	getFlowBody,
	getIntruderJob,
	listAuditEntries,
	listFlows,
	listIntruderResults,
	listScopeRules,
	openDb,
	recordFlowText,
	searchFlows,
} from "../engine/store/repo.js";

/** @returns {import("better-sqlite3").Database} */
function memoryDb() {
	return openDb(":memory:");
}

/** @returns {import("../engine/store/repo.js").FlowInput} */
function flowInput() {
	return {
		source: "proxy",
		scheme: "http",
		host: "localhost",
		port: 3000,
		method: "GET",
		target: "/",
		reqHead: Buffer.from("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n", "latin1"),
	};
}

/** @type {string[]} */
const tempDirs = [];

afterEach(() => {
	// maxRetries: Windows can hold a just-closed SQLite file for a moment
	for (const d of tempDirs) {
		rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
	tempDirs.length = 0;
});

/** @returns {string} */
function tempBlobDir() {
	const d = mkdtempSync(join(tmpdir(), "bc-blobs-"));
	tempDirs.push(d);
	return d;
}

describe("migrations", () => {
	it("applies the schema and records user_version", () => {
		const db = memoryDb();
		expect(db.pragma("user_version", { simple: true })).toBeGreaterThan(0);
		const tables = /** @type {{ name: string }[]} */ (
			db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
		).map((r) => r.name);
		for (const t of [
			"scope_rule",
			"flow",
			"flow_text",
			"flow_fts",
			"conn_event",
			"audit_log",
		]) {
			expect(tables).toContain(t);
		}
	});

	it("020 drops the tables no code writes any more", () => {
		const db = memoryDb();
		const tables = /** @type {{ name: string }[]} */ (
			db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
		).map((r) => r.name);
		// the chatbot feature was removed again — its tables are dead weight
		expect(tables).not.toContain("chat_session");
		expect(tables).not.toContain("chat_message");
		// `project` was declared but never written
		expect(tables).not.toContain("project");
	});

	it("re-opening an already-migrated database is a no-op", () => {
		const db = memoryDb();
		expect(() => applyMigrations(db)).not.toThrow();
		expect(db.pragma("user_version", { simple: true })).toBeGreaterThan(0);
	});

	it("fails loudly when migrations re-run against an unknown database", () => {
		const db = memoryDb();
		// simulate a database the runner has never seen but that already has
		// conflicting tables: user_version reset to 0
		db.pragma("user_version = 0");
		expect(() => applyMigrations(db)).toThrow();
	});

	it("010 widens the intruder mode to clusterbomb without losing rows", () => {
		// 010 rebuilds intruder_job to change its CHECK constraint, which is
		// the riskiest kind of migration. Replay 001-009 into a temp dir so a
		// real pre-010 database can be built and seeded, then let the shipped
		// 010 run on it.
		const dir = mkdtempSync(join(tmpdir(), "bc-mig-"));
		tempDirs.push(dir);
		const src = fileURLToPath(
			new URL("../engine/store/migrations/", import.meta.url),
		);
		for (const file of readdirSync(src)) {
			if (Number(file.slice(0, 3)) <= 9) {
				copyFileSync(join(src, file), join(dir, file));
			}
		}
		const dbPath = join(dir, "v9.sqlite");
		/** @param {import("better-sqlite3").Database} db @param {"pitchfork" | "clusterbomb"} mode */
		const seedJob = (db, mode) =>
			createIntruderJob(db, {
				state: "done",
				mode,
				scheme: "http",
				host: "127.0.0.1",
				port: 8080,
				method: "POST",
				target: "/login",
				templateB64: Buffer.from(
					"POST /login HTTP/1.1\r\nHost: h\r\n\r\n",
					"latin1",
				).toString("base64"),
				positions: 2,
				payloadCount: 2,
				config: {},
				processors: {},
				payloads: [],
				total: 2,
			});

		// connections are closed in `finally`: Windows keeps a handle on the
		// file, and a failed assertion must not leak it into the temp cleanup
		const before = openDb(dbPath, dir);
		/** @type {number} */
		let jobId;
		try {
			expect(before.pragma("user_version", { simple: true })).toBe(9);
			jobId = seedJob(before, "pitchfork");
			addIntruderResult(before, {
				jobId,
				seq: 0,
				position: 0,
				payload: "admin",
				resLen: 12,
			});
		} finally {
			before.close();
		}

		// the real migrations directory applies 010 (and everything after it)
		const after = openDb(dbPath);
		try {
			const version = after.pragma("user_version", { simple: true });
			expect(typeof version === "number" && version >= 10).toBe(true);
			expect(getIntruderJob(after, jobId)?.mode).toBe("pitchfork");
			expect(listIntruderResults(after, jobId).map((r) => r.payload)).toEqual([
				"admin",
			]);
			// the widened CHECK accepts the new attack type
			const clusterId = seedJob(after, "clusterbomb");
			expect(clusterId).toBeGreaterThan(jobId);
			// the rebuilt foreign key still cascades
			after.prepare("DELETE FROM intruder_job WHERE id = ?").run(jobId);
			expect(listIntruderResults(after, jobId)).toEqual([]);
		} finally {
			after.close();
		}
	});

	it("032 widens WS rule targets without losing rule or ws_message rows", () => {
		const dir = mkdtempSync(join(tmpdir(), "bc-mig-"));
		tempDirs.push(dir);
		const src = fileURLToPath(
			new URL("../engine/store/migrations/", import.meta.url),
		);
		for (const file of readdirSync(src)) {
			if (Number(file.slice(0, 3)) <= 31) {
				copyFileSync(join(src, file), join(dir, file));
			}
		}
		const dbPath = join(dir, "v31.sqlite");
		const before = openDb(dbPath, dir);
		let flowId = 0;
		try {
			expect(before.pragma("user_version", { simple: true })).toBe(31);
			before
				.prepare(
					"INSERT INTO rule (target, regex, replacement, order_index, enabled) VALUES ('request', 'a', 'b', 2, 1)",
				)
				.run();
			flowId = createFlow(before, flowInput());
			// v31 schema predates disposition/via/original_payload
			before
				.prepare(
					"INSERT INTO ws_message (flow_id, direction, opcode, payload, ts_ms, size) VALUES (?, 'client_to_server', 1, ?, 7, 2)",
				)
				.run(flowId, Buffer.from("hi"));
		} finally {
			before.close();
		}
		const after = openDb(dbPath);
		try {
			expect(
				after.pragma("user_version", { simple: true }),
			).toBeGreaterThanOrEqual(32);
			expect(
				after
					.prepare("SELECT target, regex, replacement, order_index FROM rule")
					.all(),
			).toEqual([
				{ target: "request", regex: "a", replacement: "b", order_index: 2 },
			]);
			expect(
				after
					.prepare(
						"SELECT disposition, via, original_payload FROM ws_message WHERE flow_id = ?",
					)
					.get(flowId),
			).toEqual({
				disposition: "forwarded",
				via: null,
				original_payload: null,
			});
			after
				.prepare(
					"INSERT INTO rule (target, regex, replacement) VALUES ('ws_server_to_client', 'x', 'y')",
				)
				.run();
			expect(() =>
				after
					.prepare(
						"INSERT INTO rule (target, regex, replacement) VALUES ('bogus', 'x', 'y')",
					)
					.run(),
			).toThrow(/CHECK constraint/);
		} finally {
			after.close();
		}
	});
});

describe("flow lifecycle", () => {
	it("creates a pending flow and finishes it once", () => {
		const db = memoryDb();
		const id = createFlow(db, flowInput());
		const pending = getFlow(db, id);
		expect(pending?.state).toBe("pending");
		expect(pending?.in_scope).toBe(0);
		expect(pending?.fidelity).toBe("raw");
		expect(pending?.req_body_len).toBe(0);

		const ok = finishFlow(db, id, {
			status: 200,
			durationMs: 5,
			resHead: Buffer.from("HTTP/1.1 200 OK\r\n\r\n", "latin1"),
			resBody: {
				inline: Buffer.from("hi"),
				ref: null,
				len: 2,
				seen: null,
				truncated: 0,
			},
		});
		expect(ok).toBe(true);
		const done = getFlow(db, id);
		expect(done?.state).toBe("complete");
		expect(done?.status).toBe(200);
		expect(done?.res_body?.toString()).toBe("hi");
		expect(done?.res_body_len).toBe(2);

		const second = finishFlow(db, id, { status: 500 });
		expect(second).toBe(false);
		expect(getFlow(db, id)?.status).toBe(200);
	});

	it("freezes the wire record after finish, annotations stay editable", () => {
		const db = memoryDb();
		const id = createFlow(db, flowInput());
		finishFlow(db, id, { status: 200 });
		expect(() =>
			db.prepare("UPDATE flow SET req_head = X'' WHERE id = ?").run(id),
		).toThrow(/immutable/);
		expect(() =>
			db
				.prepare("UPDATE flow SET in_scope = 1, notes = 'checked' WHERE id = ?")
				.run(id),
		).not.toThrow();
	});

	it("supports aborted and error terminal states", () => {
		const db = memoryDb();
		const a = createFlow(db, flowInput());
		expect(finishFlow(db, a, { state: "aborted" })).toBe(true);
		const e = createFlow(db, flowInput());
		expect(finishFlow(db, e, { state: "error", error: "boom" })).toBe(true);
		expect(getFlow(db, e)?.error).toBe("boom");
	});

	it("accepts port 0 for unresolvable targets and links parent flows", () => {
		const db = memoryDb();
		const bad = createFlow(db, { ...flowInput(), host: "unknown", port: 0 });
		expect(getFlow(db, bad)?.port).toBe(0);

		const original = createFlow(db, flowInput());
		const edited = createFlow(db, {
			...flowInput(),
			method: "POST",
			target: "/edit",
			parentFlowId: original,
		});
		expect(getFlow(db, edited)?.parent_flow_id).toBe(original);
	});

	it("lists with filters, newest first", () => {
		const db = memoryDb();
		createFlow(db, flowInput());
		createFlow(db, { ...flowInput(), host: "other.local" });
		const all = listFlows(db, { limit: 10 });
		expect(all).toHaveLength(2);
		expect(listFlows(db, { host: "other.local" })).toHaveLength(1);
		expect(listFlows(db, { source: "proxy" })).toHaveLength(2);
		expect(listFlows(db, { limit: 1 })[0]?.host).toBe("other.local");
	});
});

describe("body storage", () => {
	it("stores small bodies inline and empty bodies as null", () => {
		const small = storeBody(null, Buffer.from("hello"));
		expect(small).toEqual({
			inline: Buffer.from("hello"),
			ref: null,
			len: 5,
			seen: null,
			truncated: 0,
		});
		const empty = storeBody(null, Buffer.alloc(0));
		expect(empty.len).toBe(0);
		expect(empty.inline).toBeNull();
	});

	it("stores large bodies as blob files and reads them back", () => {
		const db = memoryDb();
		const blobStore = new BlobStore(tempBlobDir());
		const body = Buffer.alloc(INLINE_MAX + 1, 0x61);
		const stored = storeBody(blobStore, body);
		expect(stored.inline).toBeNull();
		expect(stored.ref).toMatch(/^[0-9a-f]{64}$/);
		expect(stored.len).toBe(body.length);
		expect(stored.truncated).toBe(0);

		const id = createFlow(db, { ...flowInput(), reqBody: stored });
		expect(getFlowBody(db, blobStore, id, "req")?.equals(body)).toBe(true);
		expect(getFlowBody(db, null, id, "req")).toBeNull();
		expect(getFlowBody(db, blobStore, id, "res")).toBeNull();
	});

	it("truncates bodies over the blob store cap and records seen", () => {
		const blobStore = new BlobStore(tempBlobDir(), { maxBytes: 300_000 });
		const stored = storeBody(blobStore, Buffer.alloc(500_000, 0x62));
		expect(stored.truncated).toBe(1);
		expect(stored.seen).toBe(500_000);
		expect(stored.len).toBe(300_000);
	});

	it("degrades to a truncated inline capture without a blob store", () => {
		const stored = storeBody(null, Buffer.alloc(INLINE_MAX + 10, 0x63));
		expect(stored.truncated).toBe(1);
		expect(stored.seen).toBe(INLINE_MAX + 10);
		expect(stored.inline?.length).toBe(INLINE_MAX);
	});
});

describe("flow text and search", () => {
	it("indexes flow text and finds it via FTS", () => {
		const db = memoryDb();
		const id = createFlow(db, flowInput());
		recordFlowText(db, id, {
			host: "localhost",
			target: "/",
			reqHeaders: decodeText(Buffer.from("User-Agent: specialtoken\r\n")),
			resBody: "uniquebodytext",
		});
		expect(searchFlows(db, "specialtoken").map((f) => f.id)).toContain(id);
		expect(searchFlows(db, "uniquebodytext")).toHaveLength(1);
		expect(searchFlows(db, "nomatchanything")).toHaveLength(0);
	});

	it("falls back to a quoted phrase for invalid FTS syntax", () => {
		const db = memoryDb();
		const id = createFlow(db, flowInput());
		recordFlowText(db, id, {
			host: "localhost",
			target: "/",
			reqHeaders: 'User-Agent: "quoted-agent"',
		});
		expect(() => searchFlows(db, 'unclosed "')).not.toThrow();
		expect(searchFlows(db, "quoted-agent").map((f) => f.id)).toContain(id);
	});

	it("deleteFlows removes the flow and its indexed text", () => {
		const db = memoryDb();
		const id = createFlow(db, flowInput());
		recordFlowText(db, id, {
			host: "localhost",
			target: "/",
			reqHeaders: "deletemarker",
		});
		expect(searchFlows(db, "deletemarker")).toHaveLength(1);
		expect(deleteFlows(db, [id])).toBe(1);
		expect(getFlow(db, id)).toBeUndefined();
		expect(searchFlows(db, "deletemarker")).toHaveLength(0);
	});

	it("records text for a flow that was deleted while the row was queued", () => {
		// the batch writer can still hold a text row for a flow the user just
		// deleted — the foreign key then fails and must not take the engine down
		const db = memoryDb();
		const id = createFlow(db, flowInput());
		deleteFlows(db, [id]);
		expect(() =>
			recordFlowText(db, id, {
				host: "localhost",
				target: "/",
				reqHeaders: "late-marker",
			}),
		).not.toThrow();
	});

	it("deletes more flows than SQLite can bind in one statement", () => {
		// SQLite binds at most 32,766 parameters per statement; a bulk
		// delete above that limit used to fail with "too many SQL variables"
		const db = memoryDb();
		const count = 33_000;
		const insert = db.prepare(
			`INSERT INTO flow (ts_ms, scheme, host, port, method, target, state, source, req_head)
			 VALUES (1, 'http', 'lab.local', 80, 'GET', '/bulk', 'complete', 'proxy', ?)`,
		);
		const insertAll = db.transaction(() => {
			for (let i = 0; i < count; i += 1) {
				insert.run(Buffer.from("GET /bulk HTTP/1.1\r\n\r\n", "latin1"));
			}
		});
		insertAll();
		/** @type {{ n: number }} */
		const before = /** @type {{ n: number }} */ (
			db.prepare("SELECT COUNT(*) AS n FROM flow").get()
		);
		expect(before.n).toBe(count);
		const ids = /** @type {{ id: number }[]} */ (
			db.prepare("SELECT id FROM flow").all()
		).map((r) => r.id);
		expect(deleteFlows(db, ids)).toBe(count);
		/** @type {{ n: number }} */
		const after = /** @type {{ n: number }} */ (
			db.prepare("SELECT COUNT(*) AS n FROM flow").get()
		);
		expect(after.n).toBe(0);
	});

	it("lists the newest flows through the ts_ms index", () => {
		const db = memoryDb();
		/** @type {{ detail: string }[]} */
		const plan = /** @type {{ detail: string }[]} */ (
			db
				.prepare(
					"EXPLAIN QUERY PLAN SELECT * FROM flow ORDER BY ts_ms DESC, id DESC LIMIT 10",
				)
				.all()
		);
		expect(plan.map((p) => p.detail).join(" ")).toContain("idx_flow_ts");
	});
});

describe("audit log and conn events", () => {
	it("records audit entries with confirmed hash", () => {
		const db = memoryDb();
		const id = createFlow(db, flowInput());
		addAuditEntry(db, {
			actor: "agent",
			action: "send_request",
			params: '{"method":"POST"}',
			approvedBy: "user",
			confirmedHash: "a".repeat(64),
			flowId: id,
		});
		const entries = listAuditEntries(db);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.actor).toBe("agent");
		expect(entries[0]?.confirmed_hash).toBe("a".repeat(64));
		expect(entries[0]?.flow_id).toBe(id);
	});

	it("allows the system actor and rejects malformed confirmed hashes", () => {
		const db = memoryDb();
		addAuditEntry(db, { actor: "system", action: "startup" });
		expect(listAuditEntries(db)[0]?.actor).toBe("system");
		expect(() =>
			addAuditEntry(db, { actor: "user", action: "x", confirmedHash: "abc" }),
		).toThrow();
	});

	it("is append-only: updates and deletes are blocked", () => {
		const db = memoryDb();
		addAuditEntry(db, { actor: "user", action: "x" });
		expect(() => db.prepare("UPDATE audit_log SET action = 'y'").run()).toThrow(
			/append-only/,
		);
		expect(() => db.prepare("DELETE FROM audit_log").run()).toThrow(
			/append-only/,
		);
	});

	it("records connection events, port nullable", () => {
		const db = memoryDb();
		addConnEvent(db, {
			host: "pin.local",
			port: 443,
			kind: "tls_handshake_fail",
			detail: "alert bad certificate",
		});
		addConnEvent(db, { host: "opaque.local", kind: "timeout" });
		const rows =
			/** @type {import("../engine/store/repo.js").ConnEventRow[]} */ (
				db.prepare("SELECT * FROM conn_event ORDER BY id").all()
			);
		expect(rows[0]?.port).toBe(443);
		expect(rows[0]?.flow_id).toBeNull();
		expect(rows[1]?.port).toBeNull();
	});
});

describe("scope rules", () => {
	it("inserts and lists rules, rejects invalid kind", () => {
		const db = memoryDb();
		addScopeRule(db, { kind: "include", hostRegex: ".*\\.lab\\.local" });
		addScopeRule(db, {
			kind: "exclude",
			hostRegex: "ads\\..*",
			pathRegex: "/tracker.*",
			note: "analytics",
			enabled: false,
		});
		const rules = listScopeRules(db);
		expect(rules).toHaveLength(2);
		expect(rules[0]?.path_regex).toBeNull();
		expect(rules[1]?.path_regex).toBe("/tracker.*");
		expect(rules[1]?.note).toBe("analytics");
		expect(rules[1]?.enabled).toBe(0);
		const badKind = /** @type {"include" | "exclude"} */ ("bogus");
		expect(() => addScopeRule(db, { kind: badKind, hostRegex: "x" })).toThrow();
	});
});

describe("BatchWriter", () => {
	it("flushes immediately when the batch is full, and stop() drains the rest", () => {
		const db = memoryDb();
		const writer = new BatchWriter(db, { maxBatch: 100, flushMs: 10_000 });
		for (let i = 0; i < 150; i++) {
			writer.enqueue(() => createFlow(db, flowInput()));
		}
		expect(listFlows(db, { limit: 1000 })).toHaveLength(100);
		writer.stop();
		expect(listFlows(db, { limit: 1000 })).toHaveLength(150);
	});

	it("flushes on the timer", async () => {
		const db = memoryDb();
		const writer = new BatchWriter(db, { maxBatch: 1000, flushMs: 10 });
		writer.enqueue(() => createFlow(db, flowInput()));
		expect(listFlows(db, { limit: 10 })).toHaveLength(0);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(listFlows(db, { limit: 10 })).toHaveLength(1);
		writer.stop();
	});

	it("stop() flushes pending operations", () => {
		const db = memoryDb();
		const writer = new BatchWriter(db, { maxBatch: 1000, flushMs: 60_000 });
		writer.enqueue(() => createFlow(db, flowInput()));
		writer.stop();
		expect(listFlows(db, { limit: 10 })).toHaveLength(1);
	});

	it("keeps the batch alive when one write fails", () => {
		const db = memoryDb();
		const writer = new BatchWriter(db, { maxBatch: 1000, flushMs: 60_000 });
		writer.enqueue(() => {
			throw new Error("write failed");
		});
		writer.enqueue(() => createFlow(db, flowInput()));
		expect(() => writer.stop()).not.toThrow();
		expect(listFlows(db, { limit: 10 })).toHaveLength(1);
	});
});
