// Operator kill switch routes (Phase 3 Stage 1.4).
//
// These endpoints ARE the operator surface: they sit behind the ADR-27 auth
// hook (per-run bearer/host-only cookie, loopback Host + matching Origin), so
// only the UI/CLI holding the run credential can freeze or lift. There is no
// MCP tool for any of it — structurally, an agent cannot lift a freeze (the
// all-tools guard fails if a control tool ever lands without a test).
//
// Freezing aborts in-flight work (bounded wait, then force close) and answers
// with the exact cut list; thawing is the only way out, and every transition
// is audited.
import { z } from "zod";
import {
	auditControl,
	cutInflight,
	freezeEngine,
	getFreeze,
	listInflight,
	thawEngine,
} from "../../pipeline/kill.js";

const FREEZE_INPUT = z.object({
	level: z.enum(["network", "global"]),
});

/** Bounded wait for in-flight terminal cleanup before force-close (ms). */
const CUT_WAIT_MS = 2000;

/** @param {import("fastify").FastifyInstance} app @param {import("./index.js").RouteDeps} deps */
export function registerControlRoutes(app, deps) {
	const { opts } = deps;

	app.get("/v1/control/freeze", async () => ({
		freeze: getFreeze(opts.db),
		inflight: listInflight(),
	}));

	app.post("/v1/control/freeze", async (request, reply) => {
		const parsed = FREEZE_INPUT.safeParse(request.body);
		if (!parsed.success) {
			return reply.code(400).send({
				error: "invalid-request",
				message: parsed.error.message,
			});
		}
		const state = freezeEngine(opts.db, { level: parsed.data.level });
		auditControl(
			opts.db,
			"control-freeze",
			`engine frozen (${state.level}) by ${state.frozenBy}`,
		);
		const cut = await cutInflight({ waitMs: CUT_WAIT_MS });
		return { freeze: state, cut };
	});

	app.delete("/v1/control/freeze", async () => {
		const lifted = thawEngine(opts.db);
		auditControl(
			opts.db,
			"control-thaw",
			lifted ? "freeze lifted by operator" : "thaw requested, no freeze active",
		);
		return { freeze: null };
	});
}
