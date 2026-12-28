import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchScope } from "../../../engine/pipeline/scope.js";
import { explain } from "../lib/http";
import { newTab } from "../lib/repeaterTabs";
import { HistoryList } from "./HistoryList";
import { RepeaterTab } from "./RepeaterTab";

function flow(id, target, inScope) {
	return {
		id,
		ts_ms: id,
		duration_ms: 1,
		source: "proxy",
		state: "complete",
		error: null,
		fidelity: "raw",
		in_scope: inScope ? 1 : 0,
		scheme: "http",
		host: "app.lab.local",
		port: 80,
		method: "GET",
		target,
		http_version: "HTTP/1.1",
		status: 200,
		req_content_type: null,
		res_content_type: null,
		req_body_len: 0,
		res_body_len: 0,
		res_body_truncated: 0,
		tls_info: null,
		tags: "[]",
		notes: "",
		parent_flow_id: null,
	};
}

function renderHistory(rules, targets) {
	const flows = targets.map((target, index) =>
		flow(index + 1, target, matchScope(rules, "app.lab.local", target)),
	);
	return renderToStaticMarkup(
		<HistoryList
			flows={flows}
			total={flows.length}
			selectedId={null}
			onSelect={() => {}}
			onClear={() => {}}
		/>,
	);
}

function row(html, id) {
	const part = html
		.split('<button type="button"')
		.find((candidate) =>
			candidate.includes(`<span class="mono-cell">${id}</span>`),
		);
	expect(part).toBeDefined();
	return part;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("UI scope authority", () => {
	it("renders path_regex include verdicts exactly as the engine computed them", () => {
		const rules = [
			{
				kind: "include",
				host_regex: "lab\\.local",
				path_regex: "^/api(?:/|\\?|$)",
				enabled: 1,
			},
		];
		const html = renderHistory(rules, ["/api/users?active=1", "/static/a.js"]);

		expect(row(html, 1)).toContain('class="flow-row"');
		expect(row(html, 1)).toContain('class="scope-dot"');
		expect(row(html, 2)).toContain('class="flow-row is-out"');
		expect(row(html, 2)).toContain('class="scope-dot out"');
	});

	it("renders path_regex exclude verdicts instead of host-only parity", () => {
		const rules = [
			{
				kind: "include",
				host_regex: "lab\\.local",
				path_regex: null,
				enabled: 1,
			},
			{
				kind: "exclude",
				host_regex: "lab\\.local",
				path_regex: "^/api/private(?:/|$)",
				enabled: 1,
			},
		];
		const html = renderHistory(rules, ["/api/public", "/api/private/token"]);

		expect(row(html, 1)).toContain('class="flow-row"');
		expect(row(html, 2)).toContain('class="flow-row is-out"');
	});

	it("keeps unanchored subdomains and invalid patterns safe in History", () => {
		const rules = [
			{
				kind: "include",
				host_regex: "*.invalid",
				path_regex: null,
				enabled: 1,
			},
			{
				kind: "include",
				host_regex: "lab\\.local",
				path_regex: null,
				enabled: 1,
			},
		];
		expect(() => renderHistory(rules, ["/"])).not.toThrow();
		const html = renderHistory(rules, ["/"]);
		expect(row(html, 1)).toContain('class="flow-row"');
	});

	it("leaves Repeater Send available and lets the engine decide scope", () => {
		const tab = {
			...newTab(),
			reqText: "GET /private HTTP/1.1\r\nHost: outside.example\r\n\r\n",
		};
		vi.stubGlobal("localStorage", {
			getItem: () => JSON.stringify({ tabs: [tab], activeId: tab.id }),
			setItem: () => {},
		});
		const html = renderToStaticMarkup(
			<RepeaterTab importPayload={null} run={() => {}} />,
		);
		const send = html.match(/<button[^>]*class="primary rep-send"[^>]*>/)?.[0];

		expect(send).toBeDefined();
		expect(send).not.toContain("disabled");
		expect(html).toContain("rep-method-btn"); // method-mutator menu trigger
		expect(html).not.toContain("Blocked: target is out of scope");
	});

	it("presents the sender's out-of-scope refusal with its exact path", async () => {
		const response = new Response(
			JSON.stringify({
				error: "out-of-scope",
				host: "app.lab.local",
				port: 80,
				path: "/api/private/token",
			}),
			{ status: 403, headers: { "content-type": "application/json" } },
		);

		await expect(explain(response)).resolves.toBe(
			"out-of-scope app.lab.local:80 /api/private/token",
		);
	});
});
