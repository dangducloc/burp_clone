// Phase 4.1 Stage 4.1.5 — extension run evidence: the invoke path stores a
// redacted run record, attaches it to a case when asked, and the snapshot
// merge carries it with new ids while the registry stays machine-local.
// Extensions never write verdicts — asserted end to end.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import {
	EVIDENCE_KINDS,
	listEvidenceLinks,
	loadEvidenceMetadata,
} from "../engine/cases/repo.js";
import { createCase, getCase } from "../engine/cases/service.js";
import {
	enableExtension,
	installExtensionFromBundle,
	writeExtensionBundle,
} from "../engine/extension/index.js";
import { extensionRunMetadata } from "../engine/extension/runs.js";
import {
	exportProjectSnapshot,
	mergeProjectSnapshot,
} from "../engine/project/snapshot.js";
import { openDb } from "../engine/store/repo.js";

/** @type {string[]} */
const tempDirs = [];
/** @type {Array<import("better-sqlite3").Database>} */
const dbs = [];
afterEach(() => {
	for (const db of dbs) db.close();
	dbs.length = 0;
	for (const dir of tempDirs) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// a snapshot file may still be held briefly on Windows — the OS
			// temp dir cleans it up
		}
	}
	tempDirs.length = 0;
});

/** @returns {string} */
function newTmp() {
	const dir = mkdtempSync(join(tmpdir(), "bc-ext-ev-"));
	tempDirs.push(dir);
	return dir;
}

/**
 * @param {import("better-sqlite3").Database} db
 */
async function makeClient(db) {
	const server = createMcpServer({ db, blobStore: null });
	const client = new Client({ name: "test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await client.connect(clientT);
	return { client };
}

/**
 * Installs + enables one signed extension whose entry returns a fixed value.
 * @param {import("better-sqlite3").Database} db
 * @param {string} [code]
 */
function installEnabled(db, code) {
	const { privateKey } = generateKeyPairSync("ed25519");
	const dir = newTmp();
	const bundle = join(dir, "bundle");
	writeExtensionBundle(bundle, {
		manifest: {
			schema: "extension-manifest@1",
			id: "evidence-ext",
			name: "Evidence extension",
			version: "2.0.0",
			entry: "main.js",
			capabilities: { tools: ["list_flows"], network_class: "read" },
			budgets: {
				wall_clock_ms: 10000,
				max_tool_calls: 10,
				max_sends: 0,
				max_output_bytes: 65536,
			},
		},
		files: {
			"main.js": code ?? "return await bc.list_flows({ limit: 10 });\n",
		},
		signingKeyPem: privateKey
			.export({ format: "pem", type: "pkcs8" })
			.toString(),
	});
	const row = installExtensionFromBundle(db, {
		bundleDir: bundle,
		extensionsDir: join(dir, "managed"),
		installedBy: "test",
	});
	enableExtension(db, row.id);
	return row;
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
	const text = first?.text ?? "";
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	return { text, json, isError: res.isError === true };
}

describe("extension run evidence", () => {
	it("records the run and attaches it to the case", async () => {
		const db = openDb(":memory:");
		dbs.push(db);
		installEnabled(db);
		const kase = createCase(db, { title: "JWT replay case" });

		const { client } = await makeClient(db);
		const out = await call(client, "invoke_extension", {
			extension_id: "evidence-ext",
			case_id: kase.investigation.id,
		});
		expect(out.isError).toBe(false);
		const parsed = /** @type {Record<string, any>} */ (out.json);
		expect(parsed.ok).toBe(true);
		expect(parsed.run_id).toBeGreaterThan(0);

		// the run record: identity + redacted result + stats
		const run = extensionRunMetadata(db, parsed.run_id);
		expect(run).toMatchObject({
			extension_id: "evidence-ext",
			version: "2.0.0",
			ok: true,
		});
		expect(run?.result_keys).toContain("ok");

		// the case timeline carries it as proof
		const links = listEvidenceLinks(db, kase.investigation.id);
		expect(links).toHaveLength(1);
		expect(links[0]).toMatchObject({
			kind: "extension_run",
			role: "proof",
			evidence_id: parsed.run_id,
		});
		const metadata = loadEvidenceMetadata(db, "extension_run", parsed.run_id);
		expect(metadata).toMatchObject({ extension_id: "evidence-ext" });

		// verdict isolation: invoking an extension never touches conclusions
		const after = getCase(db, kase.investigation.id);
		expect(after?.verdict).toBeNull();
		expect(after?.investigation.verdict).toBe("");
		await client.close();
	});

	it("attach_evidence accepts the extension_run kind", async () => {
		const db = openDb(":memory:");
		dbs.push(db);
		installEnabled(db);
		const kase = createCase(db, { title: "second case" });
		const { client } = await makeClient(db);
		const out = await call(client, "attach_evidence", {
			case_id: kase.investigation.id,
			// nothing to attach yet — an unknown id must fail cleanly, which
			// proves the kind passed schema validation and reached the lookup
			kind: "extension_run",
			evidence_id: 9999,
			role: "proof",
		});
		expect(out.isError).toBe(true);
		expect(EVIDENCE_KINDS).toContain("extension_run");
		await client.close();
	});

	it("the snapshot merge carries run evidence with new ids, never the registry", async () => {
		const blobDir = join(newTmp(), "blobs");
		const db = openDb(join(newTmp(), "source.sqlite"));
		dbs.push(db);
		installEnabled(db);
		const kase = createCase(db, { title: "travelling case" });
		const { client } = await makeClient(db);
		const out = await call(client, "invoke_extension", {
			extension_id: "evidence-ext",
			case_id: kase.investigation.id,
		});
		expect(out.isError, out.text).toBe(false);
		const runId = /** @type {{ run_id: number }} */ (out.json).run_id;
		await client.close();

		const snapshotPath = join(newTmp(), "project.sqlite");
		exportProjectSnapshot(db, blobDir, snapshotPath);

		const target = openDb(join(newTmp(), "target.sqlite"));
		dbs.push(target);
		// a pre-existing run row forces the merged ids to shift — the link
		// must follow the remap, not the raw number
		target
			.prepare(
				"INSERT INTO extension_run (ts_ms, extension_id, version, bundle_hash, actor, ok, error, result_json, duration_ms, tool_calls, send_calls) VALUES (0, 'other', '1.0.0', 'h', 'agent', 1, NULL, NULL, 1, 0, 0)",
			)
			.run();
		const targetBlobDir = join(newTmp(), "target-blobs");
		const stats = mergeProjectSnapshot(target, targetBlobDir, snapshotPath);
		expect(stats.extension_runs).toBe(1);
		expect(stats.investigations).toBe(1);

		// the registry itself did not travel
		expect(target.prepare("SELECT COUNT(*) AS n FROM extension").get()).toEqual(
			{ n: 0 },
		);

		// the evidence link survived with a remapped id and the redacted result
		const mergedCase = /** @type {{ id: number }} */ (
			target.prepare("SELECT id FROM investigation ORDER BY id").get()
		);
		const links = listEvidenceLinks(target, mergedCase.id);
		expect(links).toHaveLength(1);
		expect(links[0].kind).toBe("extension_run");
		expect(links[0].evidence_id).not.toBe(runId);
		const mergedRun = extensionRunMetadata(
			target,
			/** @type {number} */ (links[0].evidence_id),
		);
		expect(mergedRun).toMatchObject({ extension_id: "evidence-ext", ok: true });
	});
});
