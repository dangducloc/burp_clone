import { afterEach, describe, expect, it } from "vitest";
import {
	createFlow,
	finishFlow,
	listFlows,
	listSitemapRows,
	openDb,
} from "../engine/store/repo.js";
import { buildSitemap, splitTarget } from "../engine/tools/sitemap.js";
import { createApiTestApp } from "./helpers/api.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
});

/**
 * Records a finished flow without touching the network.
 * @param {import("better-sqlite3").Database} db
 * @param {{
 *   host?: string, port?: number, method?: string, target?: string,
 *   status?: number, source?: string, scheme?: string,
 * }} flow
 * @returns {number} the flow id
 */
function addFlow(db, flow) {
	const method = flow.method ?? "GET";
	const target = flow.target ?? "/";
	const host = flow.host ?? "lab.local";
	const id = createFlow(db, {
		source: flow.source ?? "proxy",
		scheme: flow.scheme ?? "http",
		host,
		port: flow.port ?? 80,
		method,
		target,
		reqHead: Buffer.from(
			`${method} ${target} HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
			"latin1",
		),
		inScope: true,
	});
	finishFlow(db, id, { state: "complete", status: flow.status ?? 200 });
	return id;
}

describe("sitemap (M10)", () => {
	it("builds the host → directory → file tree from the flows", () => {
		const db = openDb(":memory:");
		addFlow(db, { target: "/" });
		addFlow(db, { target: "/api/users?id=1" });
		addFlow(db, { target: "/api/users?id=1" });
		addFlow(db, { target: "/api/users?id=2", status: 404 });
		addFlow(db, { target: "/api/products", method: "POST", status: 201 });
		addFlow(db, { target: "/other" });

		const { hosts, flows } = buildSitemap(listSitemapRows(db));
		expect(flows).toBe(6);
		expect(hosts).toHaveLength(1);
		const host = hosts[0];
		expect(host?.host).toBe("lab.local");
		expect(host?.count).toBe(6);

		// the root file ("/") hangs on the host itself
		expect(host?.files).toHaveLength(1);
		expect(host?.files[0]?.target).toBe("/");

		const api = host?.nodes.find((n) => n.segment === "api");
		expect(api).toBeDefined();
		const users = api?.children.find((n) => n.segment === "users");
		expect(users).toBeDefined();
		expect(users?.path).toBe("/api/users");
		// two query variants of the same file
		expect(users?.files).toHaveLength(2);
		const first = users?.files.find((f) => f.query === "id=1");
		expect(first?.count).toBe(2);
		expect(first?.params).toEqual(["id"]);
		const second = users?.files.find((f) => f.query === "id=2");
		expect(second?.statuses).toEqual([404]);
		expect(second?.count).toBe(1);
	});

	it("matches History: every distinct flow target appears in the tree", () => {
		const db = openDb(":memory:");
		addFlow(db, { target: "/" });
		addFlow(db, { target: "/api/users?id=1" });
		addFlow(db, { target: "/api/users?id=1", method: "POST" });
		addFlow(db, { target: "/api/products" });
		addFlow(db, { host: "other.local", target: "/x" });

		const rows = listSitemapRows(db);
		const sitemap = buildSitemap(rows);

		/** @type {Set<string>} */
		const fromHistory = new Set();
		for (const flow of listFlows(db, { limit: 1000 })) {
			fromHistory.add(`${flow.method} ${flow.host}:${flow.port}${flow.target}`);
		}
		/** @type {Set<string>} */
		const fromSitemap = new Set();
		for (const host of sitemap.hosts) {
			for (const file of host.files) {
				fromSitemap.add(
					`${file.method} ${host.host}:${host.port}${file.target}`,
				);
			}
			/** @param {import("../engine/tools/sitemap.js").SitemapNode[]} nodes */
			const walk = (nodes) => {
				for (const node of nodes) {
					for (const file of node.files) {
						fromSitemap.add(
							`${file.method} ${host.host}:${host.port}${file.target}`,
						);
					}
					walk(node.children);
				}
			};
			walk(host.nodes);
		}
		expect([...fromSitemap].sort()).toEqual([...fromHistory].sort());
	});

	it("splits a target into path, query and parameters", () => {
		expect(splitTarget("/a/b?x=1&y=2")).toEqual({
			path: "/a/b",
			query: "x=1&y=2",
			params: ["x", "y"],
		});
		expect(splitTarget("/a/b")).toEqual({
			path: "/a/b",
			query: "",
			params: [],
		});
	});
});

describe("sitemap over REST (M10)", () => {
	it("GET /v1/sitemap returns the tree", async () => {
		const db = openDb(":memory:");
		addFlow(db, { target: "/api/users?id=1" });
		addFlow(db, { host: "other.local", target: "/x" });
		const app = createApiTestApp({ db });
		cleanups.push(() => app.close());

		const res = await app.inject({ method: "GET", url: "/v1/sitemap" });
		expect(res.statusCode).toBe(200);
		const body = res.json();
		expect(body.hosts).toHaveLength(2);
		expect(body.flows).toBe(2);

		const filtered = await app.inject({
			method: "GET",
			url: "/v1/sitemap?host=lab.local",
		});
		expect(filtered.statusCode).toBe(200);
		expect(filtered.json().hosts).toHaveLength(1);
		expect(filtered.json().hosts[0].host).toBe("lab.local");
	});
});
