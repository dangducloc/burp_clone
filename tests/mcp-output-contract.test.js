import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import {
	createFlow,
	finishFlow,
	openDb,
	recordFlowText,
} from "../engine/store/repo.js";

async function makeClient() {
	const db = openDb(":memory:");
	const server = createMcpServer({ db, blobStore: null });
	const client = new Client({ name: "output-contract-test", version: "0.0.0" });
	const [clientT, serverT] = InMemoryTransport.createLinkedPair();
	await server.connect(serverT);
	await client.connect(clientT);
	return { db, client };
}

/**
 * @param {import("@modelcontextprotocol/sdk/client/index.js").Client} client
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
async function call(client, name, args) {
	const result = await client.callTool({ name, arguments: args });
	const text =
		/** @type {{ content: Array<{ text?: string }> }} */ (result).content[0]
			.text ?? "";
	return {
		text,
		json: result.isError === true ? null : JSON.parse(text),
		isError: result.isError === true,
	};
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {{ body?: Buffer, text?: string, notes?: string }} input
 */
function addFlow(db, input = {}) {
	const body = input.body ?? Buffer.from("ok");
	const id = createFlow(db, {
		source: "proxy",
		scheme: "http",
		host: "output.local",
		port: 80,
		method: "GET",
		target: "/",
		reqHead: Buffer.from("GET / HTTP/1.1\r\nHost: output.local\r\n\r\n"),
	});
	finishFlow(db, id, {
		resHead: Buffer.from(
			`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n`,
		),
		resBody: {
			inline: body,
			ref: null,
			len: body.length,
			seen: null,
			truncated: 0,
		},
	});
	recordFlowText(db, id, {
		host: "output.local",
		target: "/",
		resBody: input.text ?? "shared-search-marker",
	});
	if (input.notes !== undefined) {
		db.prepare("UPDATE flow SET notes = ? WHERE id = ?").run(input.notes, id);
	}
	return id;
}

describe("MCP output contracts", () => {
	it("list and search share bounded metadata-only summaries", async () => {
		const { db, client } = await makeClient();
		try {
			for (let i = 0; i < 20; i++) {
				addFlow(db, {
					...(i === 0 ? { body: Buffer.alloc(256 * 1024, 0x61) } : {}),
					notes: `${i}-${"n".repeat(8 * 1024)}`,
				});
			}
			/** @type {Array<[string, Record<string, unknown>]>} */
			const calls = [
				["list_flows", { limit: 100 }],
				["search_flows", { q: "shared-search-marker", limit: 50 }],
			];
			for (const [name, args] of calls) {
				const out = await call(client, name, args);
				expect(out.isError).toBe(false);
				expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(64 * 1024);
				expect(out.json.truncated).toBe(true);
				expect(out.json.total_items).toBe(20);
				expect(out.json.returned_items).toBeLessThan(20);
				expect(out.json.items.length).toBe(out.json.returned_items);
				for (const field of [
					"req_head",
					"req_body",
					"req_body_ref",
					"res_head",
					"res_body",
					"res_body_ref",
				]) {
					expect(out.json.items[0][field]).toBeUndefined();
				}
				expect(out.json.items[0]).toHaveProperty("req_body_len");
			}
		} finally {
			await client.close();
			db.close();
		}
	});

	it("queries a value beyond the old 64 KiB preview with JSON Pointer", async () => {
		const { db, client } = await makeClient();
		try {
			const document = {
				padding: "x".repeat(200_000),
				target: { credentials: [{ secret: "deep-marker" }] },
			};
			const id = addFlow(db, { body: Buffer.from(JSON.stringify(document)) });
			const out = await call(client, "get_flow_body", {
				id,
				side: "res",
				json_pointer: "/target/credentials/0/secret",
			});
			expect(out.isError).toBe(false);
			expect(out.json).toMatchObject({
				view: "json",
				total_bytes: 13,
				returned_bytes: 13,
				truncated: false,
				data: '"deep-marker"',
			});
		} finally {
			await client.close();
			db.close();
		}
	});

	it("round-trips exact binary body slices through base64 ranges", async () => {
		const { db, client } = await makeClient();
		try {
			const body = Buffer.alloc(100_000);
			for (let i = 0; i < body.length; i++) body[i] = i % 256;
			const id = addFlow(db, { body });
			const first = await call(client, "get_flow_body", {
				id,
				side: "res",
				offset: 0,
				length: 60_000,
				encoding: "base64",
			});
			const second = await call(client, "get_flow_body", {
				id,
				side: "res",
				offset: 60_000,
				length: 40_000,
				encoding: "base64",
			});
			expect(first.json).toMatchObject({
				total_bytes: 100_000,
				returned_bytes: 60_000,
				truncated: true,
			});
			expect(second.json).toMatchObject({
				total_bytes: 100_000,
				returned_bytes: 40_000,
				truncated: true,
			});
			const joined = Buffer.concat([
				Buffer.from(first.json.data, "base64"),
				Buffer.from(second.json.data, "base64"),
			]);
			expect(joined.equals(body)).toBe(true);
			expect(Buffer.byteLength(first.text)).toBeLessThan(100 * 1024);
		} finally {
			await client.close();
			db.close();
		}
	});

	it("refuses excessive structured results and inherited-property pointers", async () => {
		const { db, client } = await makeClient();
		try {
			const id = addFlow(db, {
				body: Buffer.from(JSON.stringify({ values: Array(1001).fill(1) })),
			});
			const excessive = await call(client, "get_flow_body", {
				id,
				side: "res",
				json_pointer: "/values",
			});
			expect(excessive.isError).toBe(true);
			expect(excessive.text).toContain("json-item-limit");
			const inherited = await call(client, "get_flow_body", {
				id,
				side: "res",
				json_pointer: "/__proto__/polluted",
			});
			expect(inherited.isError).toBe(true);
			expect(inherited.text).toContain("json-pointer-not-found");
		} finally {
			await client.close();
			db.close();
		}
	});
});
