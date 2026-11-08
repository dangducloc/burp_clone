import { useCallback, useEffect, useRef, useState } from "react";
import { HtmlFrame } from "../components/HtmlView";
import { HttpView, splitMessage } from "../components/HttpView";
import { api } from "../lib/api";
import { hostInScope, useScopeRules } from "../lib/hooks";
import { Icon } from "../lib/icons";
import {
	crlfHead,
	escapeControl,
	prettyBody,
	updateContentLength,
} from "../lib/text";
import type { Macro, RepeaterSendResult } from "../lib/types";

interface Props {
	/** Set by "Send to Repeater" in History; opens a NEW tab per import. */
	importPayload: {
		text: string;
		seq: number;
		name?: string;
		scheme?: "http" | "https";
		port?: number;
	} | null;
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
}

interface SendRecord {
	flowId: number;
	status: number | null;
	target: string;
	ts: number;
}

interface RTab {
	id: number;
	name: string;
	reqText: string;
	follow: boolean;
	/** The captured flow's scheme — sent as a hint so an https flow does not
	 * leave as plaintext http. */
	scheme?: "http" | "https";
	/** The captured flow's port — used only when the request states none. */
	port?: number;
	/** Repeater "Update Content-Length": recalculates the header from the
	 * actual body before every send (like Burp's option). */
	updateCL: boolean;
	res: { status: number | null; text: string; flowId: number } | null;
	history: SendRecord[];
	sending: boolean;
}

const STORAGE_KEY = "repeater-tabs-v1";

/** Editable request pane with live syntax highlighting: a transparent-text
 * textarea stacked over an HttpView render of the same string. Both layers
 * share font, padding and wrapping so the glyphs stay aligned; scrolling is
 * mirrored from the textarea (the only layer with real scrollbars). */
function HighlightEditor({
	value,
	onChange,
	showEsc,
}: {
	value: string;
	onChange: (v: string) => void;
	showEsc: boolean;
}) {
	const preRef = useRef<HTMLPreElement | null>(null);
	const taRef = useRef<HTMLTextAreaElement | null>(null);
	const sync = () => {
		if (preRef.current !== null && taRef.current !== null) {
			preRef.current.scrollTop = taRef.current.scrollTop;
			preRef.current.scrollLeft = taRef.current.scrollLeft;
		}
	};
	const { head, body } = splitMessage(value);
	return (
		<div style={{ position: "relative", flex: 1, minHeight: 0 }}>
			<pre
				ref={preRef}
				aria-hidden="true"
				style={{
					position: "absolute",
					inset: 0,
					margin: 0,
					padding: 8,
					fontFamily: "monospace",
					fontSize: 12,
					lineHeight: "normal",
					whiteSpace: "pre-wrap",
					wordBreak: "break-word",
					overflow: "hidden",
					pointerEvents: "none",
				}}
			>
				<HttpView head={head} body={body} showEsc={showEsc} />
			</pre>
			<textarea
				ref={taRef}
				value={value}
				spellCheck={false}
				onChange={(e) => onChange(e.target.value)}
				onScroll={sync}
				style={{
					position: "absolute",
					inset: 0,
					padding: 8,
					fontFamily: "monospace",
					fontSize: 12,
					lineHeight: "normal",
					whiteSpace: "pre-wrap",
					wordBreak: "break-word",
					background: "transparent",
					color: "transparent",
					caretColor: "var(--fg)",
					resize: "none",
					border: "none",
					outline: "none",
					overflow: "auto",
				}}
			/>
		</div>
	);
}

let nextTabId = 1;

function newTab(): RTab {
	return {
		id: nextTabId,
		name: `Tab ${nextTabId++}`,
		reqText: "",
		follow: false,
		updateCL: true,
		res: null,
		history: [],
		sending: false,
	};
}

/** Tabs survive a page reload via localStorage (best-effort; quota errors
 * silently fall back to in-memory state). */
function loadState(): { tabs: RTab[]; activeId: number } {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (raw === null) throw new Error("empty");
		const parsed = JSON.parse(raw) as {
			tabs: RTab[];
			activeId: number;
		};
		if (!Array.isArray(parsed.tabs) || parsed.tabs.length === 0)
			throw new Error("bad shape");
		const tabs = parsed.tabs.map((t) => ({
			...newTab(),
			...t,
			sending: false, // a reload always kills in-flight sends
		}));
		nextTabId = Math.max(...tabs.map((t) => t.id)) + 1;
		const activeId = tabs.some((t) => t.id === parsed.activeId)
			? parsed.activeId
			: tabs[0].id;
		return { tabs, activeId };
	} catch {
		const tabs = [newTab()];
		return { tabs, activeId: tabs[0].id };
	}
}

function saveState(tabs: RTab[], activeId: number): void {
	try {
		localStorage.setItem(
			STORAGE_KEY,
			JSON.stringify({
				activeId,
				tabs: tabs.map((t) => ({ ...t, sending: false })),
			}),
		);
	} catch {
		// quota exceeded (huge responses) — keep working in memory
	}
}

/** Repeater (M6): edit raw request bytes and fire them at the (in-scope)
 * target through the shared sender. Out-of-scope sends are refused by the
 * engine (ADR-9). Each send lands in History as source = repeater. */
export function RepeaterTab({ importPayload, run }: Props) {
	const [initial] = useState(loadState);
	const [tabs, setTabs] = useState<RTab[]>(initial.tabs);
	const [activeId, setActiveId] = useState(initial.activeId);
	const [showEsc, setShowEsc] = useState(false);
	const [macros, setMacros] = useState<Macro[]>([]);
	const [macroIds, setMacroIds] = useState<number[]>([]);
	const active = tabs.find((t) => t.id === activeId) ?? tabs[0];
	const lastSeq = useRef(0);

	// ADR-9 mirrored in the UI: the target host comes from the request's
	// Host header (the engine hard-blocks out-of-scope sends regardless)
	const scopeRules = useScopeRules();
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
				inScope: false,
			};
		}
		const hasPort = at > -1 && /^\d+$/.test(authority.slice(at + 1));
		const host = hasPort ? authority.slice(0, at) : authority;
		const port = hasPort ? `:${authority.slice(at + 1)}` : "";
		return {
			scheme: schemeHint,
			host,
			port,
			inScope: hostInScope(scopeRules, host),
		};
	})();

	// persist tabs on every change so a reload restores them
	useEffect(() => {
		saveState(tabs, activeId);
	}, [tabs, activeId]);

	const refreshMacros = useCallback(async () => {
		setMacros((await api.listMacros()).macros);
	}, []);

	useEffect(() => {
		run(refreshMacros());
	}, [refreshMacros, run]);

	/** The render view is always offered once a response exists — the engine
	 * decides previewability (html or image), so responses without a stored
	 * content type work exactly like new ones. */
	const [resView, setResView] = useState<"text" | "render">("text");
	const [renderMeta, setRenderMeta] = useState<{
		renderable: boolean;
		kind: "html" | "image" | null;
	} | null>(null);
	const [decodedText, setDecodedText] = useState<string | null>(null);
	// a new response starts in the text view again
	useEffect(() => {
		void active.id;
		void active.res?.flowId;
		setResView("text");
		setRenderMeta(null);
		setDecodedText(null);
	}, [active.id, active.res?.flowId]);
	// the decoded view: the engine undoes chunked framing + content-encoding
	// on the recorded flow, so gzip/brotli bodies are readable — always
	// fetched, shown when it arrives
	useEffect(() => {
		setDecodedText(null);
		if (active.res === null) return;
		let stale = false;
		api
			.getBodyDecoded(active.res.flowId, "res")
			.then((text) => {
				if (!stale) setDecodedText(text);
			})
			.catch(() => {
				if (!stale) setDecodedText(null);
			});
		return () => {
			stale = true;
		};
	}, [active.res]);
	// what the engine thinks of the response body when the render view opens
	useEffect(() => {
		if (resView !== "render" || active.res === null) return;
		let stale = false;
		api
			.renderMeta(active.res.flowId, "res")
			.then((meta) => {
				if (!stale) setRenderMeta(meta);
			})
			.catch(() => {
				if (!stale) setRenderMeta({ renderable: false, kind: "html" });
			});
		return () => {
			stale = true;
		};
	}, [resView, active.res]);

	/** Apply an incoming "Send to Repeater" once per seq bump: it opens a NEW
	 * tab for the flow (named after it) instead of overwriting whatever the
	 * active tab holds — two flows of the same host must not clobber each
	 * other, and an edited request must never be silently replaced. */
	useEffect(() => {
		if (importPayload === null || importPayload.seq === lastSeq.current) return;
		lastSeq.current = importPayload.seq;
		const created = {
			...newTab(),
			...(importPayload.name !== undefined && importPayload.name !== ""
				? { name: importPayload.name }
				: {}),
			reqText: importPayload.text,
			scheme: importPayload.scheme,
			port: importPayload.port,
		};
		setTabs((prev) => [...prev, created]);
		setActiveId(created.id);
	}, [importPayload]);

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
				setActiveId(fresh.id);
				return;
			}
			setTabs(rest);
			if (id === activeId) setActiveId(rest[Math.min(idx, rest.length - 1)].id);
		},
		[tabs, activeId],
	);

	const send = useCallback(
		(tab: RTab) => {
			patch(tab.id, { sending: true });
			run(
				(async () => {
					let result: RepeaterSendResult;
					try {
						let rawText = crlfHead(tab.reqText);
						if (tab.updateCL) rawText = updateContentLength(rawText);
						let rawB64 = btoa(rawText);
						if (macroIds.length > 0) {
							// the macros run in the engine and their tokens are
							// substituted before the request is sent — the editor
							// shows the bytes that actually went out
							const resolved = await api.resolveMacros(rawB64, macroIds);
							if (resolved.missing.length > 0) {
								throw new Error(
									`unresolved macro tokens: ${resolved.missing.join(", ")}`,
								);
							}
							let resolvedText = atob(resolved.raw_b64);
							// tokens in the body can change its length — re-frame
							if (tab.updateCL)
								resolvedText = updateContentLength(resolvedText);
							rawB64 = btoa(resolvedText);
							patch(tab.id, {
								reqText: crlfHead(resolvedText),
							});
						}
						result = await api.repeaterSend(
							rawB64,
							tab.follow,
							macroIds,
							tab.scheme,
							tab.port,
						);
					} finally {
						patch(tab.id, { sending: false });
					}
					const record: SendRecord = {
						flowId: result.flow_id,
						status: result.status,
						target: firstLine(tab.reqText),
						ts: Date.now(),
					};
					patch(tab.id, {
						sending: false,
						res: {
							status: result.status,
							text: atob(result.res_b64),
							flowId: result.flow_id,
						},
						history: [record, ...tab.history].slice(0, 50),
					});
				})(),
			);
		},
		[patch, run, macroIds],
	);

	/** An empty tab waits for a raw request: a paste anywhere in the window
	 * lands here, and History can send one over. */
	const isEmpty = active.reqText.trim() === "";
	const reqFirstLine = active.reqText.split(/\r?\n/, 1)[0] ?? "";
	const reqMethod = /^([A-Z]+)\s/.exec(reqFirstLine)?.[1] ?? "";
	const reqPath = /^[A-Z]+\s+(\S+)/.exec(reqFirstLine)?.[1] ?? "";
	const statusKind =
		active.res === null
			? "none"
			: active.res.status === null
				? "none"
				: active.res.status >= 500
					? "err"
					: active.res.status >= 400
						? "warn"
						: active.res.status >= 300
							? "info"
							: "ok";
	const contentLength = (() => {
		if (active.res === null) return null;
		const m = /^content-length:\s*(\d+)/im.exec(active.res.text);
		return m === null ? null : Number(m[1]);
	})();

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

	return (
		<div className="rep-root">
			<div className="rep-tabstrip" role="tablist" aria-label="repeater tabs">
				{tabs.map((t) => (
					<div
						key={t.id}
						className={t.id === activeId ? "rep-tab is-active" : "rep-tab"}
					>
						<button
							type="button"
							role="tab"
							aria-selected={t.id === activeId}
							className="rep-tab-title"
							title={t.name}
							onClick={() => setActiveId(t.id)}
						>
							{t.name}
						</button>
						{t.scheme !== undefined && (
							<span className={`rep-tab-scheme is-${t.scheme}`}>
								{t.scheme}
							</span>
						)}
						<button
							type="button"
							className="rep-tab-close"
							aria-label={`Close tab ${t.name}`}
							title="close tab"
							onClick={() => closeTab(t.id)}
						>
							<Icon name="x" size={10} />
						</button>
					</div>
				))}
				<button
					type="button"
					className="rep-tab-new"
					aria-label="New tab"
					title="new tab"
					onClick={() => {
						const t = newTab();
						setTabs((prev) => [...prev, t]);
						setActiveId(t.id);
					}}
				>
					<Icon name="plus" size={12} />
				</button>
			</div>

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
				{target.inScope && (
					<span className="rep-scope">
						<span className="rep-scope-dot" aria-hidden="true" />
						In scope
					</span>
				)}
				<button
					type="button"
					className="primary rep-send"
					disabled={active.sending || !target.inScope}
					title={
						target.inScope
							? "send the request"
							: "blocked: target is out of scope (ADR-9)"
					}
					onClick={() => send(active)}
				>
					<Icon name="play" size={11} />
					{active.sending ? "Sending…" : "Send"}
				</button>
			</div>

			{!target.inScope && !isEmpty && (
				<div className="rep-guard" role="alert">
					<Icon name="alert" size={13} />
					Blocked: target is out of scope (ADR-9). Add an include rule in Scope
					to send.
				</div>
			)}

			{isEmpty ? (
				<div className="rep-empty">
					<Icon name="file" size={30} className="rep-empty-icon" />
					<div className="rep-empty-title">Empty tab</div>
					<div className="rep-empty-hint">
						Paste a raw request or send one from History.
					</div>
				</div>
			) : (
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
							<HighlightEditor
								value={active.reqText}
								onChange={(v) => patch(active.id, { reqText: v })}
								showEsc={showEsc}
							/>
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
								title="pretty-print the request body (JSON / XML); Content-Length is re-framed on send"
								onClick={() => {
									const prettied = prettyBody(active.reqText);
									if (prettied !== null)
										patch(active.id, { reqText: prettied });
								}}
							>
								Pretty
							</button>
						</footer>
					</section>

					<section className="rep-pane" aria-label="response">
						<header className="rep-pane-head">
							<span className={`rep-status is-${statusKind}`}>
								{active.res === null ? "not sent" : active.res.status}
							</span>
							{active.res !== null && (
								<span className="rep-flow">flow #{active.res.flowId}</span>
							)}
							<span className="rep-spacer" />
							{active.res !== null && (
								<button
									type="button"
									className="rep-btn"
									onClick={() =>
										setResView(resView === "render" ? "text" : "render")
									}
									title="render the response in a sandboxed frame (no scripts)"
								>
									Render
								</button>
							)}
							<button
								type="button"
								className="rep-btn rep-crlf"
								onClick={() => setShowEsc(!showEsc)}
								title="show \\r, \\n and other control characters"
							>
								\r\n
							</button>
							{active.history.length > 0 && (
								<select
									className="rep-history-select"
									onChange={(e) => {
										const flowId = Number(e.target.value);
										const rec = active.history.find(
											(h) => h.flowId === flowId,
										);
										if (rec === undefined) return;
										run(
											(async () => {
												const { flow } = await api.getFlow(flowId);
												const resHead =
													flow.res_head_b64 === null
														? ""
														: atob(flow.res_head_b64);
												const bodyText =
													flow.res_body_len === 0
														? null
														: await api.getBody(flowId, "res");
												patch(active.id, {
													res: {
														status: flow.status,
														text: `${resHead}${bodyText === null ? "" : `\n\n${bodyText}`}`,
														flowId,
													},
												});
											})(),
										);
									}}
									value=""
								>
									<option value="">history ({active.history.length})</option>
									{active.history.map((h) => (
										<option key={h.flowId} value={h.flowId}>
											#{h.flowId} {h.status} {h.target}
										</option>
									))}
								</select>
							)}
						</header>
						<div className="rep-pane-body">
							{active.res !== null && resView === "render" ? (
								renderMeta === null ? (
									<p className="muted rep-placeholder">loading preview…</p>
								) : renderMeta.renderable ? (
									<HtmlFrame src={api.renderUrl(active.res.flowId, "res")} />
								) : (
									<p className="muted rep-placeholder">
										response is not renderable (html and images only)
									</p>
								)
							) : active.res === null ? (
								<p className="muted rep-placeholder">
									send a request to see the response here
								</p>
							) : (
								<pre
									style={{
										margin: 0,
										padding: 8,
										overflow: "auto",
										flex: 1,
										whiteSpace: "pre-wrap",
										wordBreak: "break-all",
									}}
								>
									{showEsc && decodedText === null
										? escapeControl(active.res.text)
										: (() => {
												const { head, body } = splitMessage(active.res.text);
												const shown = decodedText ?? body;
												return (
													<HttpView
														head={head}
														body={shown}
														showEsc={showEsc && decodedText === null}
													/>
												);
											})()}
								</pre>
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
			)}
		</div>
	);
}

/** @param {string} text */
function firstLine(text: string): string {
	return text.split(/\r?\n/, 1)[0] ?? text;
}

/** Whether a pasted blob looks like a raw HTTP request (so the paste goes
 * into the empty tab instead of somewhere else). */
function looksLikeRequest(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed === "") return false;
	return (
		/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)\s/i.test(trimmed) ||
		/^HTTP\/[\d.]+\s/i.test(trimmed) ||
		/^Host:/im.test(trimmed)
	);
}
