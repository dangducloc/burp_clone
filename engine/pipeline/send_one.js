// One routed send + flow recording — the ADR-9 tier-2 scope gate and the
// byte-exact storage choke point (extracted from sender.js so no file crosses
// the 400-line rule; re-exported from ./sender.js). Do NOT add a second send
// path: this is where scope matching, flow storage, FTS text and the bus meet.
import { randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { findHeader } from "../http/model.js";
import {
	findHeadEnd,
	parseRequest,
	parseResponse,
	resolveTarget,
} from "../http/parser.js";
import { serializeForwardedRequest } from "../http/serializer.js";
import { decodeText, storeBody } from "../store/blobs.js";
import { emitFlowEvent } from "../store/bus.js";
import {
	addAuditEntry,
	createFlow,
	finishFlow,
	listScopeRules,
	recordFlowText,
} from "../store/repo.js";
import {
	auditNetworkRequest,
	consumeNetworkRequest,
	resolveExecutionContext,
} from "./execution.js";
import { classifyFailure } from "./failure_cause.js";
import {
	assertSendAllowed,
	registerInflight,
	sendAbortSignal,
	unregisterInflight,
} from "./kill.js";
import { matchScope } from "./scope.js";
import {
	AbortedError,
	InvalidRequestError,
	OutOfScopeError,
	TargetAmbiguousError,
} from "./send_errors.js";
import {
	explicitPort,
	readResponse,
	remainingTime,
	statusOfBuffer,
} from "./send_io.js";

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Routes + sends one request and records the flow.
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {import("../store/blobs.js").BlobStore | null} [opts.blobStore]
 * @param {Buffer} opts.raw - exact user-supplied request bytes
 * @param {string} opts.source - flow source, e.g. "repeater"
 * @param {number | null} [opts.parentFlowId] - redirect chain linking
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal] - aborts the send; the flow ends `aborted`
 * @param {import("./execution.js").ExecutionContext} [opts.execution]
 * @param {"http" | "https"} [opts.scheme] - caller's scheme hint (e.g. from a
 *   captured flow); the request's own bytes always win when they state one
 * @param {number} [opts.port] - caller's port hint, used only when the
 *   request does not state a port itself
 * @param {import("./hooks.js").HookRegistry} [opts.hooks] - observe-only hooks
 * @returns {Promise<{ flowId: number, status: number | null, resRaw: Buffer,
 *   routed: { scheme: "http" | "https", host: string, port: number, path: string } }>}
 */
export async function sendOne(opts) {
	const { db, raw, source } = opts;
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const deadline = Date.now() + timeoutMs;
	const execution = resolveExecutionContext(opts.execution, source);
	// Stage 1.4: the send's abort signal is the caller's (cancel/timeout) OR
	// the kill switch's — either ends the flow `aborted`
	const {
		signal,
		abort: freezeAbort,
		unhook: unhookCaller,
	} = sendAbortSignal(opts.signal ?? execution.signal);

	if (findHeadEnd(raw) === -1) {
		throw new InvalidRequestError(
			"request head is not terminated (missing blank line after headers)",
		);
	}
	const req = parseRequest(raw);
	const target = resolveTarget(req);
	if (target === null) {
		throw new InvalidRequestError(
			"cannot route request: no absolute-form target or Host header",
		);
	}
	// scheme: an absolute-form target states its own; otherwise the caller's
	// hint (a captured flow's scheme) beats the http default
	const absoluteForm =
		req.target !== undefined && /^https?:\/\//i.test(req.target);
	if (!absoluteForm && opts.scheme === undefined) {
		// Stage 0.2: an origin-form request without a scheme hint is ambiguous
		// — silently defaulting to http would downgrade https targets. Refused
		// pre-socket, before any flow or budget is spent.
		addAuditEntry(db, {
			actor: "system",
			action: "send-blocked-target-ambiguous",
			params: JSON.stringify({ source }),
			resultSummary: "refused send with ambiguous target (no scheme hint)",
		});
		throw new TargetAmbiguousError();
	}
	const scheme =
		!absoluteForm && opts.scheme !== undefined
			? opts.scheme
			: req.target?.startsWith("https://")
				? "https"
				: "http";
	// port: an explicit port in the request always wins, then the caller's
	// hint; with neither, the scheme decides (the resolver's http-default 80
	// would turn a scheme-https raw send into a plaintext connection)
	const requestPort = explicitPort(req);
	const port =
		requestPort ??
		(opts.port !== undefined
			? opts.port
			: scheme === "https"
				? 443
				: target.port);
	const routedTarget = { ...target, port };

	// ADR-9 tier 2: tool-initiated traffic only ever touches in-scope targets
	const inScope = matchScope(
		listScopeRules(db),
		routedTarget.host,
		routedTarget.path,
	);
	if (!inScope) {
		addAuditEntry(db, {
			actor: "system",
			action: "send-blocked-out-of-scope",
			params: JSON.stringify({
				source,
				host: routedTarget.host,
				port: routedTarget.port,
				path: routedTarget.path,
			}),
			resultSummary: `blocked ${source} send to ${routedTarget.host}:${routedTarget.port}`,
		});
		throw new OutOfScopeError(routedTarget);
	}

	// Stage 1.4: the operator kill switch — refused pre-socket, before any
	// flow or budget is spent; the refusal is audited like every other block
	assertSendAllowed(db, source);

	// already aborted before anything was opened — no flow, no budget spent
	if (signal.aborted) {
		throw new AbortedError();
	}

	// Budget is charged only after scope succeeds and before a socket exists.
	// Every redirect hop comes through this same gate.
	consumeNetworkRequest(db, execution, routedTarget);

	const startedAt = Date.now();
	const wire = serializeForwardedRequest(req);
	const reqHead = raw.subarray(0, req.headEnd);
	const exchangeId = randomUUID();
	const storedReq = storeBody(
		opts.blobStore ?? null,
		raw.subarray(req.headEnd),
	);
	const flowId = createFlow(db, {
		source,
		scheme,
		host: routedTarget.host,
		port: routedTarget.port,
		method: req.method ?? "GET",
		target: routedTarget.path,
		httpVersion: req.version ?? null,
		reqHead,
		reqBody: storedReq,
		inScope: true,
		parentFlowId: opts.parentFlowId ?? null,
		exchangeId,
	});
	// M12 hooks: observe-only, dispatched before the request goes out — the
	// tool path is the same traffic the proxy sees, so hooks apply here too
	opts.hooks?.dispatch(
		"on_request",
		{
			flowId,
			exchangeId,
			scheme,
			host: routedTarget.host,
			port: routedTarget.port,
			method: req.method ?? "GET",
			target: routedTarget.path,
			reqHead,
			reqBody: raw.subarray(req.headEnd),
		},
		undefined,
	);
	emitFlowEvent({
		kind: "new",
		id: flowId,
		scheme,
		host: routedTarget.host,
		port: routedTarget.port,
		method: req.method ?? "GET",
		target: routedTarget.path,
	});

	// Stage 1.4: in-flight registry — a freeze aborts this send (the flow ends
	// `aborted` with the honest reason `frozen`) and the cut list reports it.
	const inflightEntry = registerInflight({
		label: () =>
			`${req.method ?? "?"} ${routedTarget.host}:${routedTarget.port}${routedTarget.path}`,
		flowId: () => flowId,
		abort: freezeAbort,
		done: () => false,
	});
	/** @type {net.Socket | null} */
	let sock = null;
	try {
		sock =
			scheme === "https"
				? tls.connect({
						host: routedTarget.host,
						port: routedTarget.port,
						servername: net.isIP(routedTarget.host)
							? undefined
							: routedTarget.host,
						ALPNProtocols: ["http/1.1"],
						rejectUnauthorized: false,
					})
				: net.connect(routedTarget.port, routedTarget.host);
		sock.setNoDelay(true);
		await new Promise((resolve, reject) => {
			/** @param {Error} err */
			const onError = (err) => {
				cleanup();
				reject(err);
			};
			const onConnect = () => {
				cleanup();
				resolve(undefined);
			};
			const onAbort = () => {
				cleanup();
				sock?.destroy();
				reject(new AbortedError());
			};
			const onTimeout = () => {
				cleanup();
				sock?.destroy();
				reject(new Error("upstream-timeout"));
			};
			const timer = setTimeout(onTimeout, remainingTime(deadline));
			const cleanup = () => {
				clearTimeout(timer);
				sock?.off("connect", onConnect);
				sock?.off("error", onError);
				signal?.removeEventListener("abort", onAbort);
			};
			sock?.once("connect", onConnect);
			sock?.once("error", onError);
			if (signal !== undefined) {
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}
		});
		if (signal?.aborted) {
			throw new AbortedError();
		}
		sock.write(wire);
		const resRaw = await readResponse(sock, deadline, signal, {
			requestMethod: req.method,
		});
		sock.destroy();
		const headEnd = findHeadEnd(resRaw);
		const status = statusOfBuffer(resRaw);
		const storedRes = storeBody(
			opts.blobStore ?? null,
			headEnd === -1 ? Buffer.alloc(0) : resRaw.subarray(headEnd),
		);
		const resHeadParsed =
			headEnd === -1 ? null : parseResponse(resRaw.subarray(0, headEnd));
		finishFlow(db, flowId, {
			state: "complete",
			status,
			durationMs: Date.now() - startedAt,
			resHead: headEnd === -1 ? resRaw : resRaw.subarray(0, headEnd),
			resBody: storedRes,
			resContentType:
				resHeadParsed === null
					? null
					: findHeader(resHeadParsed.headers, "content-type"),
		});
		auditNetworkRequest(db, execution, flowId, { status });
		recordFlowText(db, flowId, {
			host: routedTarget.host,
			target: routedTarget.path,
			reqHeaders: decodeText(reqHead),
			resHeaders: decodeText(
				headEnd === -1 ? resRaw : resRaw.subarray(0, headEnd),
			),
			reqBody: decodeText(
				raw.subarray(req.headEnd, req.headEnd + storedReq.len),
			),
			resBody: decodeText(
				headEnd === -1
					? Buffer.alloc(0)
					: resRaw.subarray(headEnd, headEnd + storedRes.len),
			),
		});
		emitFlowEvent({
			kind: "done",
			id: flowId,
			host: routedTarget.host,
			status,
		});
		// M12 hooks: observe-only, after the response arrived
		opts.hooks?.dispatch(
			"on_response",
			{
				flowId,
				exchangeId,
				scheme,
				host: routedTarget.host,
				port: routedTarget.port,
				method: req.method ?? "GET",
				target: routedTarget.path,
				status,
				reqHead,
				resHead: headEnd === -1 ? resRaw : resRaw.subarray(0, headEnd),
				resBody: headEnd === -1 ? Buffer.alloc(0) : resRaw.subarray(headEnd),
			},
			undefined,
		);
		// `routed` is where the request actually went — redirect hops resolve
		// their Location against this (origin-form bytes carry no scheme)
		return {
			flowId,
			status,
			resRaw,
			routed: {
				scheme,
				host: routedTarget.host,
				port: routedTarget.port,
				path: routedTarget.path,
			},
		};
	} catch (err) {
		sock?.destroy();
		const reason = err instanceof Error ? err.message : String(err);
		const aborted = err instanceof AbortedError;
		finishFlow(db, flowId, {
			state: aborted ? "aborted" : "error",
			error: reason,
			// I-16: a typed cause next to the lifecycle state; aborts keep a
			// null cause (cancel is not a transport failure)
			cause: aborted
				? null
				: classifyFailure(err instanceof Error ? err : String(err)),
			durationMs: Date.now() - startedAt,
		});
		auditNetworkRequest(db, execution, flowId, {
			status: null,
			error: reason,
		});
		emitFlowEvent({
			kind: "done",
			id: flowId,
			host: routedTarget.host,
			status: null,
		});
		throw err;
	} finally {
		// Stage 1.4: the send left the registry either way — the cut list
		// only ever shows work that is still running
		unregisterInflight(inflightEntry);
		unhookCaller?.();
	}
}
