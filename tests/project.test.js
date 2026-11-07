import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	exportProjectSnapshot,
	restoreProjectSnapshot,
} from "../engine/project/snapshot.js";
import { BlobStore } from "../engine/store/blobs.js";
import { getFlowBody, listFlows, openDb } from "../engine/store/repo.js";

/** @type {string[]} */
const tempDirs = [];

afterEach(() => {
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

/** @returns {string} */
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
 * A live project with one small flow (inline body) and one large flow
 * (blob body), recorded through the same store path the proxy uses.
 * @param {string} blobDir
 */
function seedProject(blobDir) {
	const db = openDb(":memory:");
	const store = new BlobStore(blobDir);
	// small: inline body
	db.prepare(
		`INSERT INTO flow (ts_ms, scheme, host, port, method, target, state,
			 source, req_head, req_body, req_body_len, status, res_head, res_body, res_body_len)
		 VALUES (1, 'http', 'lab.local', 80, 'GET', '/', 'complete',
			 'proxy', ?, ?, ?, 200, ?, ?, ?)`,
	).run(
		Buffer.from("GET / HTTP/1.1\r\nHost: lab.local\r\n\r\n", "latin1"),
		Buffer.from("small", "latin1"),
		5,
		Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n", "latin1"),
		Buffer.from("hello", "latin1"),
		5,
	);
	// large: blob body over INLINE_MAX
	const big = Buffer.alloc(300_000, 0x61);
	const written = store.write(big);
	db.prepare(
		`INSERT INTO flow (ts_ms, scheme, host, port, method, target, state,
			 source, req_head, status, res_head, res_body_ref, res_body_len)
		 VALUES (2, 'http', 'lab.local', 80, 'GET', '/big', 'complete',
			 'proxy', ?, 200, ?, ?, ?)`,
	).run(
		Buffer.from("GET /big HTTP/1.1\r\nHost: lab.local\r\n\r\n", "latin1"),
		Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 300000\r\n\r\n", "latin1"),
		written.ref,
		300_000,
	);
	return db;
}

describe("project snapshots", () => {
	it("round-trips a project through a single file (inline + blob bodies)", () => {
		const blobDir = tempDir("bc-proj-blobs-");
		const outDir = tempDir("bc-proj-out-");
		const snapshotPath = join(outDir, "project.sqlite");
		const db = seedProject(blobDir);

		const stats = exportProjectSnapshot(db, blobDir, snapshotPath);
		expect(stats.flows).toBe(2);
		expect(stats.blobs).toBe(1);
		expect(statSync(snapshotPath).size).toBeGreaterThan(0);

		// restore into fresh locations, as on a new machine
		const restoredDir = tempDir("bc-proj-restore-");
		const restoredDbPath = join(restoredDir, "proxy.sqlite");
		const restoredBlobDir = join(restoredDir, "blobs");
		const restored = restoreProjectSnapshot(
			snapshotPath,
			restoredDbPath,
			restoredBlobDir,
		);
		expect(restored.flows).toBe(2);
		expect(restored.blobs).toBe(1);

		const restoredDb = openDb(restoredDbPath);
		const flows = listFlows(restoredDb, {});
		expect(flows).toHaveLength(2);
		const small = flows.find((f) => f.target === "/");
		const big = flows.find((f) => f.target === "/big");
		if (small === undefined || big === undefined) {
			throw new Error("restored project is missing the seeded flows");
		}
		expect(small.fidelity).toBe("raw");
		// the small body was inline and survives
		expect(getFlowBody(restoredDb, null, small.id, "res")?.toString()).toBe(
			"hello",
		);
		// the large body was a blob ref — restored as a blob file again
		expect(big.res_body_ref).toBeTypeOf("string");
		/** @type {Buffer | null} */
		const body = getFlowBody(
			restoredDb,
			new BlobStore(restoredBlobDir),
			big.id,
			"res",
		);
		expect(body?.length).toBe(300_000);
		// and the bytes round-trip exactly
		expect(body?.equals(Buffer.alloc(300_000, 0x61))).toBe(true);
		// the export table is gone after restore
		/** @type {{ n: number }} */
		const left = /** @type {{ n: number }} */ (
			restoredDb
				.prepare(
					"SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_export_blob'",
				)
				.get()
		);
		expect(left.n).toBe(0);
		restoredDb.close();
	});

	it("refuses to overwrite an existing snapshot file", () => {
		const blobDir = tempDir("bc-proj-blobs-");
		const outDir = tempDir("bc-proj-out-");
		const snapshotPath = join(outDir, "project.sqlite");
		const db = seedProject(blobDir);
		exportProjectSnapshot(db, blobDir, snapshotPath);
		expect(() => exportProjectSnapshot(db, blobDir, snapshotPath)).toThrow();
	});

	it("rejects files that are not burpclone snapshots", () => {
		const outDir = tempDir("bc-proj-out-");
		const notASnapshot = join(outDir, "junk.sqlite");
		const db = openDb(notASnapshot);
		db.exec("CREATE TABLE t (x)");
		db.close();
		expect(() =>
			restoreProjectSnapshot(
				notASnapshot,
				join(outDir, "out.sqlite"),
				join(outDir, "blobs"),
			),
		).toThrow(/not a burpclone project snapshot/);
	});

	it("a restored blob is byte-identical to the original capture", () => {
		const blobDir = tempDir("bc-proj-blobs-");
		const outDir = tempDir("bc-proj-out-");
		const snapshotPath = join(outDir, "project.sqlite");
		const db = seedProject(blobDir);
		/** @type {{ ref: string }} */
		const refRow = /** @type {{ ref: string }} */ (
			db
				.prepare("SELECT res_body_ref AS ref FROM flow WHERE target = '/big'")
				.get()
		);
		const originalRef = refRow.ref;
		const original = readFileSync(join(blobDir, `${originalRef}.blob`));
		exportProjectSnapshot(db, blobDir, snapshotPath);
		const restoredDir = tempDir("bc-proj-restore-");
		restoreProjectSnapshot(
			snapshotPath,
			join(restoredDir, "proxy.sqlite"),
			join(restoredDir, "blobs"),
		);
		const restored = readFileSync(
			join(restoredDir, "blobs", `${originalRef}.blob`),
		);
		expect(restored.equals(original)).toBe(true);
	});
});
