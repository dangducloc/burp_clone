import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CodeView } from "../components/CodeView";
import { HopStrip } from "../components/HopStrip";
import { HtmlFrame } from "../components/HtmlView";
import { RepeaterTabStrip } from "../components/RepeaterTabStrip";
import { RequestEditor } from "../components/RequestEditor";
import { api } from "../lib/api";
import { Icon } from "../lib/icons";
import { useRepeaterPocs } from "../lib/repeaterPocs";
import {
	applyImport,
	firstLine,
	flowResponse,
	loadState,
	looksLikeRequest,
	newTab,
	type RepeaterImport,
	type RTab,
	type SendRecord,
	saveState,
	statusKindOf,
	tabFromImport,
} from "../lib/repeaterTabs";
import { crlfHead, prettyBody, updateContentLength } from "../lib/text";
import { requestLines, responseLines } from "../lib/tokenize";
import type { Macro, RepeaterSendResult } from "../lib/types";
import { useHopViews } from "../lib/useHopViews";

interface Props {
	/** Set by "Send to Repeater" in History; opens a NEW tab per import. */
	importPayload: RepeaterImport | null;
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
	/** The Repeater tab id the URL points at (/repeater/<id>), or null on a
	 * bare /repeater. Deep links and Back arrive through this prop. */
	routeId: number | null;
	/** Publishes the tab being viewed to the URL: a strip switch pushes
	 * /repeater/<id>; `replace` rewrites the current entry instead
	 * (normalizing a bare /repeater or a stale id). */
	onRouteChange: (id: number, replace: boolean) => void;
}

/** Repeater (M6): edit raw request bytes and fire them at the (in-scope)
 * target through the shared sender. Out-of-scope sends are refused by the
 * engine (ADR-9). Each send lands in History as source = repeater. */
export function RepeaterTab({
	importPayload,
	run,
	routeId,
	onRouteChange,
}: Props) {
	const [initial] = useState(loadState);
	const [tabs, setTabs] = useState<RTab[]>(initial.tabs);
	const [activeId, setActiveId] = useState(initial.activeId);
	const [showCrLf, setShowCrLf] = useState(false);
	const [macros, setMacros] = useState<Macro[]>([]);
	const [macroIds, setMacroIds] = useState<number[]>([]);
	const active = tabs.find((t) => t.id === activeId) ?? tabs[0];
	const lastSeq = useRef(0);
	// Redirect-chain view (Burp's numbered Repeater tabs): when the last send
	// followed redirects, the panes show the selected hop's request and
	// response.
	const hopCount = active.hops.length;
	const chainActive = hopCount > 1;
	const hopIdx = chainActive ? Math.min(active.hopSel, hopCount - 1) : 0;
	const hopFlowId = chainActive ? active.hops[hopIdx] : undefined;
	const { cache: hopCache, ensure: ensureHop } = useHopViews(hopFlowId);
	const hopView = hopFlowId !== undefined ? hopCache[hopFlowId] : undefined;
	const shownRes = chainActive
		? (hopView?.res ?? (hopIdx === hopCount - 1 ? active.res : null))
		: active.res;

	// The target is display-only. The shared sender parses the real request and
	// enforces ADR-9; the UI must not approximate scope with host-only RegExp.
	const target = (() => {
		const hostMatch = /^Host:\s*(.+)\s*$/im.exec(active.reqText);
		const authority = (hostMatch?.[1] ?? "").trim();
		const at = authority.lastIndexOf(":");
		const schemeHint =
			active.scheme ?? (active.port === 443 ? "https" : "http");
		if (authority === "") {
			return {
				scheme: schemeHint,
				host: "",
				port: active.port !== undefined ? `:${active.port}` : "",
			};
		}
		const hasPort = at > -1 && /^\d+$/.test(authority.slice(at + 1));
		const host = hasPort ? authority.slice(0, at) : authority;
		const port = hasPort ? `:${authority.slice(at + 1)}` : "";
		return { scheme: schemeHint, host, port };
	})();

	// persist tabs on every change so a reload restores them
	useEffect(() => {
		saveState(tabs, activeId);
	}, [tabs, activeId]);

	/** An internal tab switch: flips the strip and mirrors it to the URL
	 * (/repeater/<id>) so the view stays bookmarkable. Defined early — the
	 * POC hook's callback below closes over it. */
	const publish = useCallback(
		(id: number) => {
			setActiveId(id);
			onRouteChange(id, false);
		},
		[onRouteChange],
	);

	// The URL and the strip converge here: a deep link or Back adopts the
	// id from the URL when that tab exists; a bare /repeater (or the id of
	// a closed tab) rewrites the URL to the tab actually shown.
	useEffect(() => {
		if (routeId === activeId) return;
		if (routeId !== null && tabs.some((t) => t.id === routeId)) {
			setActiveId(routeId);
			return;
		}
		onRouteChange(active.id, true);
	}, [routeId, activeId, tabs, active.id, onRouteChange]);

	const refreshMacros = useCallback(async () => {
		setMacros((await api.listMacros()).macros);
	}, []);

	useEffect(() => {
		run(refreshMacros());
	}, [refreshMacros, run]);

	/** The render view is always offered once a response exists — the engine
	 * decides previewability (html or image), so responses without a stored
	 * content type work exactly like new ones. */
	const [resView, setResView] = useState<"raw" | "render">("raw");
	const [historyOpen, setHistoryOpen] = useState(false);
	const [renderMeta, setRenderMeta] = useState<{
		renderable: boolean;
		kind: "html" | "image" | null;
	} | null>(null);
	const [decodedText, setDecodedText] = useState<string | null>(null);
	// a new response starts in the text view again
	useEffect(() => {
		void active.id;
		void shownRes?.flowId;
		setResView("raw");
		setRenderMeta(null);
		setDecodedText(null);
		setHistoryOpen(false);
	}, [active.id, shownRes?.flowId]);
	// the decoded view: the engine undoes chunked framing + content-encoding
	// on the recorded flow, so gzip/brotli bodies are readable — always
	// fetched, shown when it arrives
	useEffect(() => {
		setDecodedText(null);
		if (shownRes === null) return;
		let stale = false;
		api
			.getBodyDecoded(shownRes.flowId, "res")
			.then((text) => {
				if (!stale) setDecodedText(text);
			})
			.catch(() => {
				if (!stale) setDecodedText(null);
			});
		return () => {
			stale = true;
		};
	}, [shownRes]);
	// what the engine thinks of the response body when the render view opens
	useEffect(() => {
		if (resView !== "render" || shownRes === null) return;
		let stale = false;
		api
			.renderMeta(shownRes.flowId, "res")
			.then((meta) => {
				if (!stale) setRenderMeta(meta);
			})
			.catch(() => {
				if (!stale) setRenderMeta({ renderable: false, kind: "html" });
			});
		return () => {
			stale = true;
		};
	}, [resView, shownRes]);

	/** Apply an incoming "Send to Repeater" once per seq bump: a flow already
	 * on the strip just gets focused (one flow = one tab — its edited request
	 * is never silently replaced); anything else opens a NEW tab for the
	 * flow, named after it. */
	useEffect(() => {
		if (importPayload === null || importPayload.seq === lastSeq.current) return;
		lastSeq.current = importPayload.seq;
		const next = applyImport(tabs, importPayload);
		setTabs(next.tabs);
		publish(next.focusId);
	}, [importPayload, publish, tabs]);

	/** POCs parked by the MCP server (or the REST API) land as new tabs
	 * (ADR-24): the engine holds them until the Repeater takes them. */
	useRepeaterPocs(
		useCallback(
			(poc) => {
				// a POC parked with its flow opens with that flow's response
				// already in the pane — same as a History import (ADR-24). A
				// failed fetch must never lose the request: the tab opens
				// without the response instead.
				run(
					(async () => {
						const res =
							poc.flow_id === null
								? null
								: await flowResponse(
										(await api.getFlow(poc.flow_id)).flow,
									).catch(() => null);
						// a local id: the parked request — not the flow — is the
						// tab's payload, and it may differ from the flow's request
						const created = tabFromImport({
							text: atob(poc.request_b64),
							seq: poc.id,
							name: poc.name,
							scheme: poc.scheme === "https" ? "https" : "http",
							port: poc.port ?? undefined,
							notes: poc.notes,
							...(res === null ? {} : { res }),
						});
						setTabs((prev) => [...prev, created]);
						publish(created.id);
					})(),
				);
			},
			[run, publish],
		),
	);

	const patch = useCallback((id: number, changes: Partial<RTab>) => {
		setTabs((prev) =>
			prev.map((t) => (t.id === id ? { ...t, ...changes } : t)),
		);
	}, []);

	/** Closing the active tab hands the focus to its neighbour; closing the
	 * last one leaves a fresh empty tab behind instead of an empty view. */
	const closeTab = useCallback(
		(id: number) => {
			const idx = tabs.findIndex((t) => t.id === id);
			if (idx === -1) return;
			const rest = tabs.filter((t) => t.id !== id);
			if (rest.length === 0) {
				const fresh = newTab();
				setTabs([fresh]);
				publish(fresh.id);
				return;
			}
			setTabs(rest);
			if (id === activeId) publish(rest[Math.min(idx, rest.length - 1)].id);
		},
		[tabs, activeId, publish],
	);

	/** Replays a recorded send: the stored response head and body are put
	 * back into the pane, exactly like a fresh send would show them. The
	 * replayed flow owns the panes — any chain from the last send steps
	 * aside (hops collapses to the replayed flow). */
	const replay = useCallback(
		(flowId: number) => {
			run(
				(async () => {
					const { flow } = await api.getFlow(flowId);
					const res = await flowResponse(flow);
					if (res === null) return;
					patch(active.id, { res, hops: [flowId], hopSel: 0 });
				})(),
			);
		},
		[active.id, patch, run],
	);

	/** Shows one hop of the last send's redirect chain. */
	const selectHop = useCallback(
		(i: number) => {
			patch(active.id, { hopSel: i });
		},
		[active.id, patch],
	);

	/** Pretty is a toggle: it formats the request body and switching it off
	 * restores the text the editor held before. */
	const togglePretty = useCallback(() => {
		if (
			active.prettyApplied !== undefined &&
			active.reqText === active.prettyApplied
		) {
			patch(active.id, {
				reqText: active.prettyBase ?? active.reqText,
				prettyBase: undefined,
				prettyApplied: undefined,
			});
			return;
		}
		const prettied = prettyBody(active.reqText);
		if (prettied === null) return;
		patch(active.id, {
			reqText: prettied,
			prettyBase: active.reqText,
			prettyApplied: prettied,
		});
	}, [active, patch]);

	const send = useCallback(
		(tab: RTab) => {
			patch(tab.id, { sending: true });
			run(
				(async () => {
					let result: RepeaterSendResult;
					try {
						let rawText = crlfHead(tab.reqText);
						if (tab.updateCL) rawText = updateContentLength(rawText);
						// Macro resolution belongs to the send route. Resolving here as
						// well would execute every macro twice for one operator action.
						result = await api.repeaterSend(
							btoa(rawText),
							tab.follow,
							macroIds,
							tab.scheme,
							tab.port,
							tab.jar,
						);
					} finally {
						patch(tab.id, { sending: false });
					}
					const sentText = crlfHead(atob(result.req_b64));
					const record: SendRecord = {
						flowId: result.flow_id,
						status: result.status,
						target: firstLine(sentText),
						ts: Date.now(),
					};
					patch(tab.id, {
						sending: false,
						reqText: sentText,
						res: {
							status: result.status,
							text: atob(result.res_b64),
							flowId: result.flow_id,
						},
						history: [record, ...tab.history].slice(0, 50),
						// this send's redirect chain — one chip per hop, panes
						// open on the last one (the final response, as before)
						hops: result.hops,
						hopSel: result.hops.length - 1,
					});
					// every hop's view is fetched up front, so each chip can
					// show its status; a failed one just stays without a view
					for (const hopFlowId of result.hops) ensureHop(hopFlowId);
				})(),
			);
		},
		[patch, run, macroIds, ensureHop],
	);

	/** An empty tab waits for a raw request: a paste anywhere in the window
	 * lands here, and History can send one over. */
	const isEmpty = active.reqText.trim() === "";
	// while a hop is on, the pane header describes THAT hop's request
	const shownReqText = hopIdx > 0 ? (hopView?.req ?? "") : active.reqText;
	const reqFirstLine = shownReqText.split(/\r?\n/, 1)[0] ?? "";
	const reqMethod = /^([A-Z]+)\s/.exec(reqFirstLine)?.[1] ?? "";
	const reqPath = /^[A-Z]+\s+(\S+)/.exec(reqFirstLine)?.[1] ?? "";
	const statusKind = shownRes === null ? "none" : statusKindOf(shownRes.status);
	const prettyOn =
		active.prettyApplied !== undefined &&
		active.reqText === active.prettyApplied;
	const contentLength = (() => {
		if (shownRes === null) return null;
		const m = /^content-length:\s*(\d+)/im.exec(shownRes.text);
		return m === null ? null : Number(m[1]);
	})();

	const resLines = useMemo(
		() =>
			shownRes === null
				? []
				: responseLines(shownRes.text, {
						crlf: showCrLf,
						decodedBody: decodedText,
					}),
		[shownRes, showCrLf, decodedText],
	);

	useEffect(() => {
		if (!isEmpty) return;
		const onPaste = (e: ClipboardEvent) => {
			const text = e.clipboardData?.getData("text") ?? "";
			if (!looksLikeRequest(text)) return;
			e.preventDefault();
			patch(active.id, { reqText: text });
		};
		window.addEventListener("paste", onPaste);
		return () => {
			window.removeEventListener("paste", onPaste);
		};
	}, [isEmpty, active.id, patch]);

	/** Case Files: attach the current response flow as proof. Nothing is sent. */
	const attachAsProof = useCallback(async () => {
		if (shownRes === null) return;
		const caseId = window.prompt("Case id to attach proof");
		if (caseId === null) return;
		await api.attachCaseEvidence(Number(caseId), {
			kind: "flow",
			evidence_id: shownRes.flowId,
			role: "proof",
		});
	}, [shownRes]);

	/** Case Files retest: one explicit send through the shared sender, then
	 * the engine links the new flow and records the operator verdict. */
	const retestCase = useCallback(async () => {
		if (shownRes === null) return;
		const caseId = window.prompt("Case id to retest");
		if (caseId === null) return;
		const verdict = window.prompt(
			"Verdict (fixed | vulnerable | inconclusive)",
			"inconclusive",
		);
		if (verdict === null) return;
		await api.recordCaseRetest(Number(caseId), {
			baseline_flow_id: shownRes.flowId,
			raw_b64: btoa(active.reqText),
			scheme: active.scheme === "https" ? "https" : "http",
			port: active.port,
			verdict:
				verdict === "fixed" || verdict === "vulnerable"
					? verdict
					: "inconclusive",
		});
	}, [shownRes, active.reqText, active.scheme, active.port]);

	return (
		<div className="rep-root">
			<RepeaterTabStrip
				tabs={tabs}
				activeId={activeId}
				onSelect={publish}
				onClose={closeTab}
				onNew={() => {
					const t = newTab();
					setTabs((prev) => [...prev, t]);
					publish(t.id);
				}}
			/>

			<div className="rep-targetbar">
				<label className="rep-target-label" htmlFor="rep-target">
					Target
				</label>
				<input
					id="rep-target"
					className="mono rep-target-input"
					readOnly
					value={`${target.scheme}://${target.host}${target.port ?? ""}`}
					title="derived from the request's Host header"
				/>
				<button
					type="button"
					className="primary rep-send"
					disabled={active.sending || isEmpty}
					title="send the request; the engine enforces scope (ADR-9)"
					onClick={() => send(active)}
				>
					<Icon name="play" size={11} />
					{active.sending ? "Sending…" : "Send"}
				</button>
			</div>

			{/* A sender refusal (including out-of-scope) is surfaced by `run` in the
			 * app-wide error banner; there is deliberately no client-side precheck. */}

			{isEmpty ? (
				<div className="rep-empty">
					<Icon name="file" size={30} className="rep-empty-icon" />
					<div className="rep-empty-title">Empty tab</div>
					<div className="rep-empty-hint">
						Paste a raw request or send one from History.
					</div>
				</div>
			) : (
				<>
					{chainActive && (
						<HopStrip
							hops={active.hops}
							hopSel={hopIdx}
							cache={hopCache}
							onSelect={selectHop}
						/>
					)}
					<div className="rep-panes">
						<section className="rep-pane" aria-label="request">
							<header className="rep-pane-head">
								<span className="rep-pane-title">Request</span>
								{reqMethod !== "" && (
									<span className="rep-method">{reqMethod}</span>
								)}
								<span className="rep-path" title={reqPath}>
									{reqPath}
								</span>
								{hopIdx > 0 && <span className="rep-readonly">read-only</span>}
							</header>
							{macros.length > 0 && (
								<div className="rep-macros">
									<span className="muted">macros:</span>
									{macros.map((macro) => (
										<label key={macro.id} className="muted">
											<input
												type="checkbox"
												checked={macroIds.includes(macro.id)}
												onChange={(e) =>
													setMacroIds(
														e.currentTarget.checked
															? [...macroIds, macro.id]
															: macroIds.filter((id) => id !== macro.id),
													)
												}
											/>
											{macro.name}
										</label>
									))}
								</div>
							)}
							<div className="rep-pane-body">
								{hopIdx > 0 ? (
									hopView !== undefined ? (
										<div className="rep-code-scroll">
											<CodeView lines={requestLines(hopView.req)} />
										</div>
									) : (
										<p className="muted rep-placeholder">
											loading hop request…
										</p>
									)
								) : (
									<RequestEditor
										value={active.reqText}
										onChange={(v) => patch(active.id, { reqText: v })}
									/>
								)}
							</div>
							<footer className="rep-pane-foot">
								<label className="rep-check">
									<input
										type="checkbox"
										checked={active.follow}
										onChange={(e) =>
											patch(active.id, { follow: e.target.checked })
										}
									/>
									Follow redirects
								</label>
								<label
									className="rep-check"
									title="per-send cookie jar: cookies from each redirect hop's Set-Cookie are replayed on the next hop (session cookies survive the chain); nothing persists between sends"
								>
									<input
										type="checkbox"
										checked={active.jar}
										onChange={(e) =>
											patch(active.id, { jar: e.target.checked })
										}
									/>
									Cookie jar
								</label>
								<label
									className="rep-check"
									title="recalculate Content-Length from the actual body before each send"
								>
									<input
										type="checkbox"
										checked={active.updateCL}
										onChange={(e) =>
											patch(active.id, { updateCL: e.target.checked })
										}
									/>
									Update Content-Length
								</label>
								<span className="rep-spacer" />
								<button
									type="button"
									className="rep-btn"
									title="attach this response flow as case proof (nothing is sent)"
									onClick={() => run(attachAsProof())}
								>
									+ Proof
								</button>
								<button
									type="button"
									className="rep-btn"
									title="send one explicit retest through the shared sender"
									onClick={() => run(retestCase())}
								>
									Retest
								</button>
								<button
									type="button"
									className="rep-btn"
									aria-pressed={prettyOn}
									title="pretty-print the request body (JSON / XML); Content-Length is re-framed on send"
									onClick={togglePretty}
								>
									Pretty
								</button>
							</footer>
						</section>

						<section className="rep-pane" aria-label="response">
							<header className="rep-pane-head">
								<span className={`rep-status is-${statusKind}`}>
									{shownRes === null
										? chainActive && hopView === undefined
											? "…"
											: "not sent"
										: shownRes.status}
								</span>
								{shownRes !== null && (
									<span className="rep-flow">flow #{shownRes.flowId}</span>
								)}
								<span className="rep-spacer" />
								<fieldset className="rep-seg" aria-label="response view">
									<button
										type="button"
										className="rep-seg-btn"
										aria-pressed={resView === "raw"}
										onClick={() => setResView("raw")}
									>
										Raw
									</button>
									<button
										type="button"
										className="rep-seg-btn"
										aria-pressed={resView === "render"}
										onClick={() => setResView("render")}
										title="render the response in a sandboxed frame (no scripts)"
									>
										Render
									</button>
								</fieldset>
								<button
									type="button"
									className="rep-btn rep-crlf"
									aria-pressed={showCrLf}
									onClick={() => setShowCrLf(!showCrLf)}
									title="show the CRLF framing of the response head"
								>
									\r\n
								</button>
								<span className="rep-history">
									<button
										type="button"
										className="rep-btn"
										aria-haspopup="menu"
										aria-expanded={historyOpen}
										disabled={active.history.length === 0}
										onClick={() => setHistoryOpen(!historyOpen)}
										onKeyDown={(e) => {
											if (e.key === "Escape") setHistoryOpen(false);
										}}
										title="replay a previous send"
									>
										<span className="rep-history-label">History</span>
										<span className="rep-history-count">
											· {active.history.length}
										</span>
										<Icon name="chevronsUpDown" size={10} />
									</button>
									{historyOpen && (
										<div className="menu rep-menu" role="menu">
											{active.history.map((h) => (
												<button
													key={h.flowId}
													type="button"
													role="menuitem"
													className="rep-menu-item"
													onClick={() => {
														setHistoryOpen(false);
														replay(h.flowId);
													}}
												>
													<span className="rep-menu-flow">#{h.flowId}</span>
													<span
														className={`rep-menu-status is-${statusKindOf(h.status)}`}
													>
														{h.status}
													</span>
													<span className="rep-menu-target">{h.target}</span>
												</button>
											))}
										</div>
									)}
								</span>
							</header>
							<div className="rep-pane-body">
								{resView === "render" ? (
									shownRes === null ? (
										<p className="muted rep-placeholder">
											no response to render yet
										</p>
									) : renderMeta === null ? (
										<p className="muted rep-placeholder">loading preview…</p>
									) : renderMeta.renderable ? (
										<HtmlFrame src={api.renderUrl(shownRes.flowId, "res")} />
									) : (
										<p className="muted rep-placeholder">
											response is not renderable (html and images only)
										</p>
									)
								) : shownRes === null ? (
									<p className="muted rep-placeholder">
										{chainActive && hopView === undefined
											? "loading hop…"
											: "send a request to see the response here"}
									</p>
								) : (
									<div className="rep-code-scroll">
										<CodeView lines={resLines} />
									</div>
								)}
							</div>
							<footer className="rep-pane-foot">
								<span className="rep-foot-text">
									{contentLength === null
										? "Content-Length —"
										: `Content-Length ${contentLength} B`}
								</span>
							</footer>
						</section>
					</div>
				</>
			)}
		</div>
	);
}
