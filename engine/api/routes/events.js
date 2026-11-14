// Engine API routes: events. Split out of rest.js so no file crosses the
// 400-line rule. Registered by createApiApp with the shared deps object.
import { bus } from "../../store/bus.js";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerEventRoutes(app, deps) {
	const { oast, scanner, intruder } = deps;

	app.get("/v1/events", { websocket: true }, (socket) => {
		/** @param {unknown} payload */
		const forward = (payload) => {
			if (socket.readyState === 1) socket.send(JSON.stringify(payload));
		};
		socket.send(JSON.stringify({ type: "hello" }));
		/** @param {Record<string, unknown>} payload */
		const onFlow = (payload) => forward({ type: "flow", ...payload });
		/** @param {Record<string, unknown>} payload */
		const onConn = (payload) => forward({ type: "conn_event", ...payload });
		/** @param {Record<string, unknown>} payload */
		const onIntercept = (payload) => forward({ type: "intercept", ...payload });
		/** @param {Record<string, unknown>} payload */
		const onIntruder = (payload) => forward({ type: "intruder", ...payload });
		/** @param {Record<string, unknown>} payload */
		const onHook = (payload) => forward({ type: "hook", ...payload });
		/** @param {Record<string, unknown>} payload */
		const onWsMessage = (payload) =>
			forward({ type: "ws_message", ...payload });
		/** @param {Record<string, unknown>} payload */
		const onScanner = (payload) => forward({ type: "scanner", ...payload });
		/** @param {Record<string, unknown>} payload */
		const onOast = (payload) => forward({ type: "oast", ...payload });
		/** @param {Record<string, unknown>} payload */
		const onBrowser = (payload) => forward({ type: "browser", ...payload });
		/** @param {Record<string, unknown>} payload */
		const onAgent = (payload) => forward({ type: "agent", ...payload });
		bus.on("flow", onFlow);
		bus.on("conn_event", onConn);
		bus.on("intercept", onIntercept);
		bus.on("intruder", onIntruder);
		bus.on("hook", onHook);
		bus.on("ws_message", onWsMessage);
		bus.on("scanner", onScanner);
		bus.on("oast", onOast);
		bus.on("browser", onBrowser);
		bus.on("agent", onAgent);
		// detach when the socket goes away — otherwise dead sockets pile up
		socket.on("close", () => {
			bus.off("flow", onFlow);
			bus.off("conn_event", onConn);
			bus.off("intercept", onIntercept);
			bus.off("intruder", onIntruder);
			bus.off("hook", onHook);
			bus.off("ws_message", onWsMessage);
			bus.off("scanner", onScanner);
			bus.off("oast", onOast);
			bus.off("browser", onBrowser);
			bus.off("agent", onAgent);
		});
	});
}
