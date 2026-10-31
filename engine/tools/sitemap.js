/**
 * The sitemap (M10): a tree over the captured flows.
 *
 * The sitemap is a *view* over History, never a second copy of it
 * (principle 4): the SQL groups the flows by
 * (scheme, host, port, method, target), and this module turns those rows
 * into the host → directory → file tree Burp shows.
 *
 * A file node carries the query parameters it was seen with, the methods
 * that hit it, the statuses that came back and how often it was seen —
 * everything a tester needs to pick the next request.
 */

/**
 * @typedef {Object} SitemapFile
 * @property {string} method
 * @property {string} target - the full target as sent (path + query)
 * @property {string} path - the path without the query
 * @property {string} query - the query string without the "?"
 * @property {string[]} params - the query parameter names
 * @property {number} count
 * @property {number} last_ts
 * @property {number[]} statuses - the distinct status codes seen
 */

/**
 * @typedef {Object} SitemapNode
 * @property {string} segment - the path segment of this node
 * @property {string} path - the full path of this node
 * @property {SitemapNode[]} children
 * @property {SitemapFile[]} files
 */

/**
 * @typedef {Object} SitemapHost
 * @property {string} scheme
 * @property {string} host
 * @property {number} port
 * @property {number} count
 * @property {number} last_ts
 * @property {SitemapFile[]} files - requests to the host root ("/")
 * @property {SitemapNode[]} nodes
 */

/**
 * @typedef {Object} Sitemap
 * @property {SitemapHost[]} hosts
 * @property {number} flows - the number of flows the tree is built from
 */

/**
 * Splits a target into path, query and parameter names.
 * @param {string} target
 * @returns {{ path: string, query: string, params: string[] }}
 */
export function splitTarget(target) {
	const q = target.indexOf("?");
	if (q === -1) return { path: target, query: "", params: [] };
	const path = target.slice(0, q);
	const query = target.slice(q + 1);
	/** @type {string[]} */
	const params = [];
	for (const pair of query.split("&")) {
		if (pair === "") continue;
		const name = pair.split("=", 1)[0] ?? "";
		if (name !== "" && !params.includes(name)) params.push(name);
	}
	return { path, query, params };
}

/**
 * Turns the grouped flow rows into the sitemap tree.
 * @param {import("../store/repo.js").SitemapRow[]} rows
 * @returns {Sitemap}
 */
export function buildSitemap(rows) {
	/** @type {Map<string, SitemapHost>} */
	const hosts = new Map();
	let flows = 0;
	for (const row of rows) {
		flows += row.count;
		const key = `${row.scheme}://${row.host}:${row.port}`;
		let host = hosts.get(key);
		if (host === undefined) {
			host = {
				scheme: row.scheme,
				host: row.host,
				port: row.port,
				count: 0,
				last_ts: 0,
				files: [],
				nodes: [],
			};
			hosts.set(key, host);
		}
		host.count += row.count;
		if (row.last_ts > host.last_ts) host.last_ts = row.last_ts;

		const { path, query, params } = splitTarget(row.target);
		const segments = path.split("/").filter((s) => s !== "");
		/** @type {SitemapNode[]} */
		let level = host.nodes;
		let prefix = "";
		/** @type {SitemapNode | undefined} */
		let node;
		for (const segment of segments) {
			prefix += `/${segment}`;
			node = level.find((n) => n.segment === segment);
			if (node === undefined) {
				node = { segment, path: prefix, children: [], files: [] };
				level.push(node);
			}
			level = node.children;
		}
		/** @type {SitemapFile[]} */
		const files = node === undefined ? host.files : node.files;
		const statuses =
			row.statuses === null
				? []
				: row.statuses
						.split(",")
						.map((s) => Number(s))
						.filter((s) => Number.isFinite(s));
		files.push({
			method: row.method,
			target: row.target,
			path,
			query,
			params,
			count: row.count,
			last_ts: row.last_ts,
			statuses,
		});
	}
	for (const host of hosts.values()) sortNodes(host.nodes);
	const list = [...hosts.values()].sort((a, b) =>
		a.host === b.host ? a.port - b.port : a.host.localeCompare(b.host),
	);
	return { hosts: list, flows };
}

/**
 * Sorts the tree by path.
 * @param {SitemapNode[]} nodes
 */
function sortNodes(nodes) {
	for (const node of nodes) {
		node.files.sort((a, b) => a.path.localeCompare(b.path));
		sortNodes(node.children);
	}
	nodes.sort((a, b) => a.path.localeCompare(b.path));
}
