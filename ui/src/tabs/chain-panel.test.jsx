// Stage 5 — the chain operator view renders the one-screen approval display
// honestly: contract + plan hashes, route lists, budgets, the typed plan-hash
// acknowledgement gate (Approve stays disabled without it), explicit
// write/probe acknowledgement labels, unknown-step resolution without
// auto-retry, and the channel=ui provenance line with the Posture B caveat.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChainPanel } from "./ChainPanel";
import { ChainRunDetail } from "./ChainRunDetail";

const noop = () => {};
const never = () => new Promise(() => {});

const CONTRACT = {
	version: 1,
	target: "http://127.0.0.1:3000",
	scope: null,
	mode: "lab",
	read_allowlist: ["GET ^/api/Products$"],
	write_allowlist: ["POST ^/api/auth/login$"],
	probe_allowlist: [],
	deny_routes: ["GET ^/rest/admin/.+"],
	write_budget: 1,
	probe_budget: 0,
	max_steps: 40,
	max_sends: 60,
	max_wall_ms: 900000,
	expires_ms: 3600000,
	lab_targets: [],
};

const DETAIL = {
	run: {
		id: 7,
		status: "pending-approval",
		contract: CONTRACT,
		contract_hash: "c".repeat(64),
		plan_hash: "p".repeat(64),
		actor: "agent",
		approval_channel: null,
		approval_ref: null,
		approved_ms: null,
		created_ms: 1766300000000,
		expires_at_ms: 1766303600000,
		sends_used: 0,
		write_used: 0,
		probe_used: 0,
	},
	steps: [
		{
			id: 1,
			step_id: "s1",
			kind: "send",
			status: "unknown",
			params: {},
			result: null,
			flow_id: null,
			error: "engine died between intent and terminal commit",
		},
	],
};

describe("ChainPanel", () => {
	it("renders the empty queue state", () => {
		const html = renderToStaticMarkup(<ChainPanel run={never} />);
		expect(html).toContain("no chain runs");
		expect(html).toContain("No chain run open");
	});

	it("renders the one-screen contract display with both hashes", () => {
		const html = renderToStaticMarkup(
			<ChainRunDetail detail={DETAIL} run={noop} refresh={never} />,
		);
		expect(html).toContain("http://127.0.0.1:3000");
		expect(html).toContain("c".repeat(64));
		expect(html).toContain("p".repeat(64));
		expect(html).toContain("GET ^/api/Products$");
		expect(html).toContain("POST ^/api/auth/login$");
		expect(html).toContain("GET ^/rest/admin/.+");
		expect(html).toContain("write 0/1");
	});

	it("keeps Approve disabled until the plan hash is typed back and the write budget is acknowledged", () => {
		const html = renderToStaticMarkup(
			<ChainRunDetail detail={DETAIL} run={noop} refresh={never} />,
		);
		expect(html).toMatch(/<button[^>]*disabled[^>]*>Approve/);
		expect(html).toContain("Type the full plan_hash");
		// nonzero write budget demands its own explicit acknowledgement label
		expect(html).toContain("Allow 1 write request(s)");
		expect(html).toContain("Posture B");
	});

	it("offers unknown-step resolution with a mandatory reason and no auto-retry", () => {
		const html = renderToStaticMarkup(
			<ChainRunDetail detail={DETAIL} run={noop} refresh={never} />,
		);
		expect(html).toContain("Resolve unknown steps");
		expect(html).toContain("engine died between intent and terminal commit");
		expect(html).toContain("No auto-retry");
		// nothing preselected: the operator must pick step, outcome and reason
		expect(html).toMatch(/<button[^>]*disabled[^>]*>Resolve/);
	});

	it("shows approval provenance with the recorded channel", () => {
		const approved = {
			...DETAIL,
			run: {
				...DETAIL.run,
				status: "approved",
				approval_channel: "ui",
				approval_ref: "operator@ui",
				approved_ms: 1766300100000,
			},
		};
		const html = renderToStaticMarkup(
			<ChainRunDetail detail={approved} run={noop} refresh={never} />,
		);
		expect(html).toContain("Approved via ui by operator@ui");
	});
});
