import {
	existsSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	collectBlobGarbage,
	collectStaleTempFiles,
} from "../engine/store/blob_gc.js";
import { BlobStore } from "../engine/store/blobs.js";
import {
	compactDatabase,
	optimizeSearchIndex,
	pruneOrphanEvents,
} from "../engine/store/maintenance.js";
import { addConnEvent, createFlow, openDb } from "../engine/store/repo.js";

/** @type {string[]} */
const tempDirs = [];

afterEach(() => {
	for (const d of tempDirs) {
		rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
	tempDirs.length = 0;
});

/**
 * @param {string} prefix
 * @returns {string}
 */
function tempDir(prefix) {
	const d = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(d);
	return d;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {string} host
 */
function seedFlow(db, host) {
	return createFlow(db, {
		source: "proxy",
		scheme: "http",
		host,
		port: 80,
		method: "GET",
		target: "/",
		reqHead: Buffer.from("GET / HTTP/1.1\r\nHost: h\r\n\r\n", "latin1"),
	});
}

describe("blob garbage collection", () => {
	it("removes blobs no flow references and keeps the referenced ones", () => {
		const dir = tempDir("bc-gc-blobs-");
		const db = openDb(":memory:");
		const store = new BlobStore(dir);
		const kept = store.write(Buffer.from("kept body"));
		const orphan = store.write(Buffer.from("orphan body"));
		const id = seedFlow(db, "lab.local");
		db.prepare("UPDATE flow SET res_body_ref = ? WHERE id = ?").run(
			kept.ref,
			id,
		);

		const result = collectBlobGarbage(db, store);
		expect(result.removed).toBe(1);
		expect(result.kept).toBe(1);
		expect(result.bytes).toBeGreaterThan(0);
		expect(existsSync(join(dir, `${kept.ref}.blob`))).toBe(true);
		expect(existsSync(join(dir, `${orphan.ref}.blob`))).toBe(false);
		db.close();
	});

	it("keeps every file when it only reports what it would delete", () => {
		const dir = tempDir("bc-gc-dry-");
		const db = openDb(":memory:");
		const store = new BlobStore(dir);
		const orphan = store.write(Buffer.from("orphan body"));
		const result = collectBlobGarbage(db, store, { dryRun: true });
		expect(result.removed).toBe(1);
		expect(existsSync(join(dir, `${orphan.ref}.blob`))).toBe(true);
		db.close();
	});
});

describe("temporary file cleanup", () => {
	it("removes stale export files and keeps fresh ones", () => {
		const dir = tempDir("bc-gc-temp-");
		const old = join(dir, "burpclone-project-old.sqlite");
		const fresh = join(dir, "burpclone-project-new.sqlite");
		writeFileSync(old, "old");
		writeFileSync(fresh, "fresh");
		// only the first file is old enough to be swept
		const longAgo = new Date(Date.now() - 7200_000);
		utimesSync(old, longAgo, longAgo);

		const result = collectStaleTempFiles(dir, { maxAgeMs: 1000 });
		expect(result.removed).toBe(1);
		expect(existsSync(old)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
		expect(result.bytes).toBeGreaterThan(0);
	});

	it("ignores files that are not snapshots", () => {
		const dir = tempDir("bc-gc-temp-");
		const other = join(dir, "payloads.bin");
		writeFileSync(other, "x");
		const longAgo = new Date(Date.now() - 7200_000);
		utimesSync(other, longAgo, longAgo);
		const result = collectStaleTempFiles(dir, { maxAgeMs: 1000 });
		expect(result.removed).toBe(0);
		expect(existsSync(other)).toBe(true);
	});
});

describe("event retention", () => {
	it("deletes old events that lost their flow and keeps the rest", () => {
		const db = openDb(":memory:");
		const day = 24 * 60 * 60 * 1000;
		const now = Date.now();
		addConnEvent(db, {
			host: "lab.local",
			port: 443,
			kind: "tls_handshake_fail",
			detail: "old",
			tsMs: now - 90 * day,
		});
		addConnEvent(db, {
			host: "lab.local",
			port: 443,
			kind: "tls_handshake_fail",
			detail: "recent",
			tsMs: now - day,
		});
		const linked = seedFlow(db, "lab.local");
		addConnEvent(db, {
			host: "lab.local",
			port: 443,
			kind: "timeout",
			detail: "linked",
			tsMs: now - 90 * day,
			flowId: linked,
		});

		const results = pruneOrphanEvents(db, { beforeMs: now - 30 * day });
		const conn = results.find((r) => r.table === "conn_event");
		expect(conn?.deleted).toBe(1);
		/** @type {{ detail: string }[]} */
		const rows = /** @type {{ detail: string }[]} */ (
			db.prepare("SELECT detail FROM conn_event").all()
		);
		const left = rows.map((r) => r.detail);
		expect(left).toContain("recent");
		expect(left).toContain("linked");
		expect(left).not.toContain("old");
		db.close();
	});
});

describe("database compaction", () => {
	it("reclaims the pages of deleted flows", () => {
		const db = openDb(":memory:");
		const insert = db.prepare(
			`INSERT INTO flow (ts_ms, scheme, host, port, method, target, state, source, req_head, notes)
			 VALUES (1, 'http', 'lab.local', 80, 'GET', '/bulk', 'complete', 'proxy', ?, 'x')`,
		);
		const insertAll = db.transaction(() => {
			for (let i = 0; i < 3000; i += 1) {
				insert.run(Buffer.from("GET /bulk HTTP/1.1\r\n\r\n", "latin1"));
			}
		});
		insertAll();
		db.prepare("DELETE FROM flow").run();
		const before = Number(db.pragma("page_count", { simple: true }));
		const result = compactDatabase(db);
		const after = Number(db.pragma("page_count", { simple: true }));
		expect(after).toBeLessThan(before);
		expect(result.freedPages).toBeGreaterThan(0);
		db.close();
	});

	it("merges the search index", () => {
		const db = openDb(":memory:");
		expect(optimizeSearchIndex(db)).toBe(true);
		db.close();
	});
});
