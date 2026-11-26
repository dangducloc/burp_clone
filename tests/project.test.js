import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { restoreProjectSnapshot } from "../engine/project/restore.js";
import {
	exportProjectSnapshot,
	mergeProjectSnapshot,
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

	it("installs the snapshot even when the target kept a stale WAL", () => {
		// A crashed engine leaves a write-ahead log next to the database.
		// SQLite replays that WAL over whatever file sits at the database
		// path, so a restore that copies over the file was silently reverted
		// to the old contents — it reported success while the project kept
		// its previous data.
		const blobDir = tempDir("bc-proj-blobs-");
		const outDir = tempDir("bc-proj-out-");
		const snapshotPath = join(outDir, "project.sqlite");
		const db = seedProject(blobDir);
		expect(exportProjectSnapshot(db, blobDir, snapshotPath).flows).toBe(2);
		db.close();

		// the crashed state: the database file plus a WAL that holds a row
		const staleDir = tempDir("bc-proj-stale-");
		const livePath = join(staleDir, "live.sqlite");
		const live = openDb(livePath);
		live
			.prepare(
				`INSERT INTO flow (ts_ms, scheme, host, port, method, target, state, source, req_head)
				 VALUES (1, 'http', 'stale.local', 80, 'GET', '/stale', 'complete', 'proxy', ?)`,
			)
			.run(Buffer.from("GET /stale HTTP/1.1\r\n\r\n", "latin1"));
		expect(existsSync(`${livePath}-wal`)).toBe(true);
		// copy the pair — the WAL content stays, no process holds it: exactly
		// what a hard kill leaves behind
		const targetPath = join(staleDir, "proxy.sqlite");
		copyFileSync(livePath, targetPath);
		copyFileSync(`${livePath}-wal`, `${targetPath}-wal`);
		live.close();

		const restored = restoreProjectSnapshot(
			snapshotPath,
			targetPath,
			join(staleDir, "blobs"),
		);
		expect(restored.flows).toBe(2);
		const check = openDb(targetPath);
		try {
			/** @type {{ host: string }[]} */
			const rows = /** @type {{ host: string }[]} */ (
				check.prepare("SELECT host FROM flow").all()
			);
			const hosts = rows.map((r) => r.host);
			// the stale WAL content is gone, the snapshot's flows are in place
			expect(hosts).not.toContain("stale.local");
			expect(hosts).toContain("lab.local");
			expect(hosts).toHaveLength(2);
		} finally {
			check.close();
		}
	});

	it("refuses to restore while another process holds the database", () => {
		const blobDir = tempDir("bc-proj-blobs-");
		const outDir = tempDir("bc-proj-out-");
		const snapshotPath = join(outDir, "project.sqlite");
		const db = seedProject(blobDir);
		exportProjectSnapshot(db, blobDir, snapshotPath);
		db.close();
		const targetDir = tempDir("bc-proj-busy-");
		const targetPath = join(targetDir, "proxy.sqlite");
		const busy = openDb(targetPath);
		try {
			expect(() =>
				restoreProjectSnapshot(
					snapshotPath,
					targetPath,
					join(targetDir, "blobs"),
				),
			).toThrow(/in use|locked/);
		} finally {
			busy.close();
		}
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

describe("project merge (live import)", () => {
	it("merges a snapshot into a live project with fresh ids and linked blobs", () => {
		const srcBlobs = tempDir("bc-merge-src-");
		const outDir = tempDir("bc-merge-out-");
		const snapshotPath = join(outDir, "project.sqlite");

		// the captured project: 2 flows (one with a blob body + a finding)
		const captured = seedProject(srcBlobs);
		/** @type {{ id: number }} */
		const bigRow = /** @type {{ id: number }} */ (
			captured.prepare("SELECT id FROM flow WHERE target = '/big'").get()
		);
		const bigId = bigRow.id;
		captured
			.prepare(
				"INSERT INTO passive_finding (flow_id, ts_ms, check_id, severity, title, detail) VALUES (?, 3, 'cookie-httponly', 'low', 'Cookie without HttpOnly', 'sid')",
			)
			.run(bigId);
		const stats = exportProjectSnapshot(captured, srcBlobs, snapshotPath);
		expect(stats.flows).toBe(2);

		// the live project already has traffic of its own
		const liveBlobs = tempDir("bc-merge-live-");
		const live = seedProject(liveBlobs);
		/** @type {{ n: number }} */
		const beforeRow = /** @type {{ n: number }} */ (
			live.prepare("SELECT COUNT(*) AS n FROM flow").get()
		);
		const before = beforeRow.n;

		const merged = mergeProjectSnapshot(live, liveBlobs, snapshotPath);
		expect(merged.flows).toBe(2);
		expect(merged.findings).toBe(1);
		expect(merged.blobs).toBe(1);

		// nothing was lost: old flows keep their ids, imported ones are new
		const flows = listFlows(live, {});
		expect(flows.length).toBe(before + 2);
		const imported = flows.filter((f) => f.target === "/big");
		expect(imported.length).toBe(2); // one live, one merged

		// the merged blob body resolves through the LIVE blob store
		/** @type {{ id: number } | undefined} */
		const mergedBig = imported.find((f) => f.res_body_ref !== null);
		if (mergedBig === undefined) throw new Error("merged blob flow missing");
		const body = getFlowBody(
			live,
			new BlobStore(liveBlobs),
			mergedBig.id,
			"res",
		);
		expect(body?.length).toBe(300_000);

		// the finding came across, attached to the imported flow
		/** @type {{ n: number }} */
		const findingRow = /** @type {{ n: number }} */ (
			live
				.prepare("SELECT COUNT(*) AS n FROM passive_finding WHERE flow_id = ?")
				.get(mergedBig.id)
		);
		expect(findingRow.n).toBe(1);
		/** @type {{ check_id: string }} */
		const finding = /** @type {{ check_id: string }} */ (
			live
				.prepare("SELECT check_id FROM passive_finding WHERE flow_id = ?")
				.get(mergedBig.id)
		);
		expect(finding.check_id).toBe("cookie-httponly");

		// re-importing the same snapshot adds the flows again (append, not
		// dedupe) — blobs dedupe on disk because refs are content hashes
		mergeProjectSnapshot(live, liveBlobs, snapshotPath);
		const after = listFlows(live, {});
		expect(after.length).toBe(before + 4);
	});

	it("refuses to merge a file that is not a snapshot", () => {
		const outDir = tempDir("bc-merge-out-");
		const junk = join(outDir, "junk.sqlite");
		const db = openDb(junk);
		db.exec("CREATE TABLE t (x)");
		db.close();
		const live = openDb(":memory:");
		expect(() =>
			mergeProjectSnapshot(live, join(outDir, "blobs"), junk),
		).toThrow(/not a burpclone project snapshot/);
	});
});
