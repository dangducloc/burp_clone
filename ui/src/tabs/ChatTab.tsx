import { useCallback, useEffect, useRef, useState } from "react";
import {
	parseSitemapFromMarkdown,
	SitemapCard,
} from "../components/ChatSitemap";
import { Markdown } from "../components/Markdown";
import { api } from "../lib/api";
import { Icon } from "../lib/icons";
import type {
	ChatConfirmation,
	ChatMessage,
	ChatProviderInfo,
	ChatSession,
	ChatToolCall,
} from "../lib/types";

interface Props {
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
	/** Bumped whenever the user pins a flow from History ("+ Chat"). */
	pinFlow: { flowId: number; seq: number } | null;
}

/** "15701" reads better as "15.7 KB" (decimal, like the status bar). */
function fmtBytes(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1)} KB` : `${n} B`;
}

/**
 * One chip per tool call, above the assistant text that used it. The pill
 * expands to the tool's input JSON — raw tool OUTPUT is not persisted
 * engine-side (only byte counts), so the panel shows what the model asked
 * for; get_sitemap data is visualized by the sitemap card in the answer.
 */
/**
 * One chip per tool call, above the assistant text that used it. The pill
 * expands to the tool's input JSON — raw tool OUTPUT is not persisted
 * engine-side (only byte counts), so the panel shows what the model asked
 * for; get_sitemap data is visualized by the sitemap card in the answer.
 * `variant="failed"` marks every chip with a red ✕ (the turn died mid-flight).
 */
function ToolChipList({
	tools,
	variant = "live",
}: {
	tools: ChatToolCall[];
	variant?: "live" | "failed";
}) {
	if (tools.length === 0) return null;
	return (
		<div className="chat-tools">
			{tools.map((t) => {
				const state =
					variant === "failed" ? "error" : t.bytes > 0 ? "done" : "run";
				return (
					<details key={t.id} className="chat-tool">
						<summary className="chat-tool-chip">
							<span className={`chat-tool-state ${state}`} aria-hidden="true">
								{state === "done" ? (
									"✓"
								) : state === "error" ? (
									"✕"
								) : (
									<span className="chat-spin" />
								)}
							</span>
							<span className="chat-tool-name">{t.name}</span>
							<span className="chat-tool-size">
								{t.bytes > 0 ? fmtBytes(t.bytes) : "…"}
							</span>
						</summary>
						<pre className="chat-tool-out">
							{JSON.stringify(t.input, null, 2)}
						</pre>
						<div className="chat-tool-note muted">
							tool output is not persisted — the engine re-fetches it on demand
						</div>
					</details>
				);
			})}
		</div>
	);
}

/** Assistant turn: chips, markdown (or sitemap cards), quiet actions row. */
function AssistantMessage({
	m,
	showUsage,
}: {
	m: ChatMessage;
	showUsage: boolean;
}) {
	const parsed = parseSitemapFromMarkdown(m.content);
	const usageVisible =
		showUsage ||
		(m.usage !== null &&
			(m.usage.promptTokens > 0 || m.usage.completionTokens > 0));
	const copy = () => {
		void navigator.clipboard.writeText(m.content).catch(() => {});
	};
	return (
		<div className="chat-msg-assistant">
			<ToolChipList tools={m.tool_calls} />
			{parsed === null ? (
				<Markdown text={m.content} />
			) : (
				<>
					{parsed.rest !== "" && <Markdown text={parsed.rest} />}
					<SitemapCard hosts={parsed.hosts} />
				</>
			)}
			<div className="chat-msg-actions">
				<button
					type="button"
					className="icon-btn"
					aria-label="Copy message"
					title="Copy message"
					onClick={copy}
				>
					<Icon name="copy" size={12} />
				</button>
				{usageVisible && m.usage !== null && (
					<span className="chat-usage">
						{m.usage.promptTokens} + {m.usage.completionTokens} tok
					</span>
				)}
			</div>
		</div>
	);
}

/** "Today · 11/10/2026" / "Yesterday · …" / plain date for older days. */
function dayLabel(ms: number): string {
	const d = new Date(ms);
	const now = new Date();
	const sameDay = (a: Date, b: Date) =>
		a.getFullYear() === b.getFullYear() &&
		a.getMonth() === b.getMonth() &&
		a.getDate() === b.getDate();
	const stamp = `${String(d.getMonth() + 1).padStart(2, "0")}/${String(
		d.getDate(),
	).padStart(2, "0")}/${d.getFullYear()}`;
	if (sameDay(d, now)) return `Today · ${stamp}`;
	if (sameDay(d, new Date(now.getTime() - 86_400_000))) {
		return `Yesterday · ${stamp}`;
	}
	return stamp;
}

/** Row line 2: "05:25 AM". */
function timeLabel(ms: number): string {
	return new Date(ms).toLocaleTimeString([], {
		hour: "2-digit",
		minute: "2-digit",
	});
}

/** Groups sessions (newest first) into consecutive same-day runs. */
function groupSessionsByDay(
	sessions: ChatSession[],
): { label: string; items: ChatSession[] }[] {
	const groups: { label: string; items: ChatSession[] }[] = [];
	for (const s of sessions) {
		const label = dayLabel(s.created_ms);
		const last = groups[groups.length - 1];
		if (last !== undefined && last.label === label) last.items.push(s);
		else groups.push({ label, items: [s] });
	}
	return groups;
}

/**
 * Chat (M8): read-only assistant over the proxy history. Talks to the
 * engine's SSE endpoint; every tool call shows as a chip with its output
 * size (per-tool-call display), pinned flows ride along as context.
 */
export function ChatTab({ run, pinFlow }: Props) {
	const [provider, setProvider] = useState<ChatProviderInfo | null>(null);
	const [models, setModels] = useState<string[]>([]);
	// provider kind shown in the picker; committed together with the model
	const [modelKind, setModelKind] = useState<string>("nim");
	const [availability, setAvailability] = useState<Record<string, boolean>>({});
	const [sessions, setSessions] = useState<ChatSession[]>([]);
	const [sessionId, setSessionId] = useState<number | null>(null);
	const [messages, setMessages] = useState<ChatMessage[]>([]);
	const [pins, setPins] = useState<number[]>([]);
	const [input, setInput] = useState("");
	const [streaming, setStreaming] = useState(false);
	const [pendingUser, setPendingUser] = useState<string | null>(null);
	const [liveText, setLiveText] = useState("");
	const [liveTools, setLiveTools] = useState<ChatToolCall[]>([]);
	const [streamError, setStreamError] = useState<string | null>(null);
	// a turn that died mid-flight keeps its tool chips visible, marked failed
	const [failedTurn, setFailedTurn] = useState<ChatToolCall[] | null>(null);
	// usage counters are noise by default — opt in via the header toggle
	const [showUsage, setShowUsage] = useState(
		() => localStorage.getItem("bc.chat.showUsage") === "1",
	);
	const [atBottom, setAtBottom] = useState(true);
	// M11 write mode: a send_request parked on the user's decision
	const [pendingConfirm, setPendingConfirm] = useState<ChatConfirmation | null>(
		null,
	);
	// the decision lands locally at once; the card stays visible (settled)
	// until the turn ends so the user sees what happened
	const [confirmOutcome, setConfirmOutcome] = useState<
		"approved" | "denied" | null
	>(null);
	const abortRef = useRef<AbortController | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const taRef = useRef<HTMLTextAreaElement>(null);

	// initial load: provider descriptor + session list + per-provider catalogs
	// (catalog is best-effort — 503 when the provider is unreachable)
	useEffect(() => {
		run(
			(async () => {
				setProvider(await api.chatProvider());
				setSessions((await api.listChatSessions()).sessions);
				try {
					const prov = await api.chatProviders();
					setAvailability(prov.available);
					const kind = prov.current.id ?? "nim";
					setModelKind(kind);
					setModels((await api.listChatModels(kind)).models);
				} catch {
					setModels([]);
				}
			})(),
		);
	}, [run]);

	// provider pick only switches which catalog is shown; the switch commits
	// together with a model choice (PUT carries both). Clear the stale list
	// first — showing another provider's models while the fetch runs (or
	// fails, e.g. quota/404) invites sending to a mismatched model.
	const pickProvider = (kind: string) => {
		setModelKind(kind);
		setModels([]);
		run((async () => setModels((await api.listChatModels(kind)).models))());
	};

	// commit: engine rebuilds the provider for (modelKind, model). The PUT
	// replies { provider: ChatProviderInfo } — unwrap it, or the pickers'
	// `configured === true` check reads undefined and hides them (found by
	// the 2026-11-21 Playwright pass: pickers vanished on every model switch).
	const changeModel = (model: string) => {
		run(
			(async () =>
				setProvider((await api.setChatModel(model, modelKind)).provider))(),
		);
	};

	// Re-fetch the provider descriptor — the engine may have restarted (or
	// been configured) since mount; without this the "no provider" notice
	// never clears and the pickers stay hidden.
	const recheckProvider = useCallback(() => {
		run(
			(async () => {
				const p = await api.chatProvider();
				setProvider(p);
				if (p.configured && p.id) {
					try {
						setModels((await api.listChatModels(p.id)).models);
					} catch {
						// catalog is best-effort — pickers still work env-configured
					}
				}
			})(),
		);
	}, [run]);

	// engine restarts happen while this tab sits in the background —
	// re-check whenever the tab becomes visible again
	useEffect(() => {
		const onVisible = () => {
			if (document.visibilityState === "visible") recheckProvider();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => document.removeEventListener("visibilitychange", onVisible);
	}, [recheckProvider]);

	// "+ Chat" from History pins the flow id for the next question
	const lastPinSeq = useRef(0);
	useEffect(() => {
		if (pinFlow !== null && pinFlow.seq !== lastPinSeq.current) {
			lastPinSeq.current = pinFlow.seq;
			setPins((prev) =>
				prev.includes(pinFlow.flowId) ? prev : [...prev, pinFlow.flowId],
			);
		}
	}, [pinFlow]);

	// Follow new content only when the user was already near the bottom;
	// otherwise they keep their reading position and a "Jump to latest"
	// button appears. The listed states are the scroll triggers, biome sees
	// them unused in the body.
	// biome-ignore lint/correctness/useExhaustiveDependencies: transcript changes are the scroll signal
	useEffect(() => {
		if (!atBottom) return;
		scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
	}, [messages, liveText, liveTools, streaming, atBottom, pendingConfirm]);

	/** True when the scroll area sits within ~80px of the newest content. */
	const onBodyScroll = () => {
		const el = scrollRef.current;
		if (el === null) return;
		setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight <= 80);
	};

	const jumpToLatest = () => {
		const el = scrollRef.current;
		if (el === null) return;
		el.scrollTo({ top: el.scrollHeight });
		setAtBottom(true);
	};

	const toggleUsage = () => {
		setShowUsage((v) => {
			localStorage.setItem("bc.chat.showUsage", v ? "0" : "1");
			return !v;
		});
	};

	/** Downloads the current conversation as a markdown file. */
	const exportChat = () => {
		if (sessionId === null) return;
		const session = sessions.find((s) => s.id === sessionId);
		const name =
			session !== undefined && session.title.trim() !== ""
				? session.title
				: `Chat #${sessionId}`;
		const parts = [`# ${name}`, ""];
		for (const m of messages) {
			parts.push(
				m.role === "user" ? "## You" : "## Assistant",
				"",
				m.content,
				"",
			);
		}
		const blob = new Blob([`${parts.join("\n")}\n`], {
			type: "text/markdown",
		});
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `burpclone-chat-${sessionId}.md`;
		a.click();
		URL.revokeObjectURL(url);
	};

	const loadSession = (id: number) => {
		run(
			(async () => {
				const s = await api.getChatSession(id);
				setSessionId(id);
				setMessages(s.messages);
				setStreamError(null);
				setFailedTurn(null);
				setPendingConfirm(null);
				setConfirmOutcome(null);
				// reconnect path: a confirmation parked while the UI was away is
				// still live engine-side — re-show it (best-effort)
				try {
					const conf = await api.listChatConfirmations(id);
					if (conf.confirmations.length > 0) {
						setPendingConfirm(conf.confirmations[0]);
					}
				} catch {
					// the pending set is in-memory; a miss is fine
				}
			})(),
		);
	};

	const newSession = () => {
		setSessionId(null);
		setMessages([]);
		setPins([]);
		setStreamError(null);
		setFailedTurn(null);
		setPendingConfirm(null);
		setConfirmOutcome(null);
	};

	const removeSession = (id: number) => {
		run(
			(async () => {
				await api.deleteChatSession(id);
				setSessions((prev) => prev.filter((s) => s.id !== id));
				if (sessionId === id) newSession();
			})(),
		);
	};

	const stop = () => abortRef.current?.abort();

	// M11: flip write mode. With no session yet one is created eagerly — the
	// mode is a persisted engine property, not a local intention.
	const toggleWriteMode = () => {
		if (streaming) return;
		run(
			(async () => {
				let sid = sessionId;
				if (sid === null) {
					const created = await api.createChatSession();
					sid = created.session.id;
					setSessionId(sid);
				}
				const next =
					sessions.find((s) => s.id === sid)?.mode === "write"
						? "readonly"
						: "write";
				await api.setChatSessionMode(sid, next);
				setSessions((await api.listChatSessions()).sessions);
			})(),
		);
	};

	// M11: resolve the parked confirmation — the engine unblocks the turn.
	const decideConfirmation = (approved: boolean) => {
		const conf = pendingConfirm;
		if (conf === null) return;
		setConfirmOutcome(approved ? "approved" : "denied");
		run(
			(async () => {
				try {
					await api.decideChatConfirmation(conf.id, approved);
				} catch {
					// unknown/expired id — the turn's timeout already settled it
				}
			})(),
		);
	};

	const send = () => {
		const content = input.trim();
		if (content === "" || streaming) return;
		const controller = new AbortController();
		abortRef.current = controller;
		setStreaming(true);
		setPendingUser(content);
		setLiveText("");
		setLiveTools([]);
		setFailedTurn(null);
		setStreamError(null);
		setPendingConfirm(null);
		setConfirmOutcome(null);
		setInput("");
		// mirror of liveTools inside this closure — read when the turn dies
		// so the failed turn's chips survive the cleanup below
		const toolLog: ChatToolCall[] = [];
		run(
			(async () => {
				try {
					let sid = sessionId;
					if (sid === null) {
						const created = await api.createChatSession();
						sid = created.session.id;
						setSessionId(sid);
					}
					const target = sid;
					await api.sendChatMessage(
						target,
						content,
						pins,
						(event) => {
							if (event.type === "delta") {
								setLiveText((t) => t + event.text);
							} else if (event.type === "tool-call") {
								toolLog.push({
									id: event.id,
									name: event.name,
									input: event.input,
									bytes: 0,
								});
								setLiveTools([...toolLog]);
							} else if (event.type === "tool-result") {
								const done = toolLog.find((t) => t.id === event.id);
								if (done !== undefined) done.bytes = event.bytes;
								setLiveTools([...toolLog]);
							} else if (event.type === "confirmation-request") {
								// a send_request parked — surface the decision card
								setPendingConfirm({
									id: event.id,
									hash: event.hash,
									preview: event.preview,
								});
								setConfirmOutcome(null);
							} else if (event.type === "error") {
								// the engine emits the error frame and ends the stream
								// normally — keep the turn's chips visible, marked failed
								setStreamError(event.message);
								setFailedTurn([...toolLog]);
							}
						},
						controller.signal,
					);
					// the server persisted the turn — fetch the authoritative copy
					const s = await api.getChatSession(target);
					setMessages(s.messages);
					setSessions((await api.listChatSessions()).sessions);
				} catch (e: unknown) {
					if (!controller.signal.aborted) {
						setStreamError(e instanceof Error ? e.message : String(e));
						// keep the turn's tool calls visible, marked as failed —
						// the live copy is wiped by the cleanup below
						setFailedTurn([...toolLog]);
					}
				} finally {
					setStreaming(false);
					setPendingUser(null);
					setLiveText("");
					setLiveTools([]);
					abortRef.current = null;
					// a card still up when the turn ends settled: it was either
					// decided (stays as-is) or the turn died mid-card — the engine
					// auto-denied that (timeout / Stop / dropped SSE), so the card
					// records "denied" until the next turn clears it
					setConfirmOutcome((o) => o ?? "denied");
				}
			})(),
		);
	};

	const selectedSession = sessions.find((s) => s.id === sessionId) ?? null;
	const threadName =
		selectedSession === null
			? "New chat"
			: selectedSession.title.trim() !== ""
				? selectedSession.title
				: `Chat #${selectedSession.id}`;
	const threadDate =
		selectedSession === null
			? ""
			: `${new Date(selectedSession.created_ms).toLocaleDateString()} · ${timeLabel(selectedSession.created_ms)}`;

	/** Auto-grow the composer: 2 rows rest height, grows with content up to
	 * ~8 lines, then the box scrolls instead of the page. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: the input dep IS the grow trigger
	useEffect(() => {
		const el = taRef.current;
		if (el === null) return;
		el.style.height = "auto";
		const max = 150; // ~8 lines at 13px/1.45
		el.style.height = `${Math.min(el.scrollHeight, max)}px`;
		el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
	}, [input]);

	/** Enter sends — unless Shift is held (newline) or an IME composition
	 * is in flight (isComposing covers both in-flight and confirmed text). */
	const onComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key !== "Enter" || e.shiftKey) return;
		if (e.nativeEvent.isComposing) return;
		e.preventDefault();
		send();
	};

	const sendDisabled =
		input.trim() === "" || (provider !== null && !provider.configured);

	const writeMode = selectedSession?.mode === "write";
	const confirmTarget = pendingConfirm?.preview
		? `${pendingConfirm.preview.scheme}://${
				pendingConfirm.preview.port !== undefined &&
				!pendingConfirm.preview.host.endsWith(`:${pendingConfirm.preview.port}`)
					? `${pendingConfirm.preview.host}:${pendingConfirm.preview.port}`
					: pendingConfirm.preview.host
			}`
		: "";

	const composer = (
		<div className="chat-composer-wrap">
			<div className="chat-composer">
				{pins.length > 0 && (
					<div className="chat-pins">
						{pins.map((id) => (
							<span key={id} className="chat-pin">
								flow {id}
								<button
									type="button"
									className="icon-btn"
									aria-label={`Unpin flow ${id}`}
									title={`Unpin flow ${id}`}
									onClick={() =>
										setPins((prev) => prev.filter((p) => p !== id))
									}
								>
									<Icon name="x" size={9} />
								</button>
							</span>
						))}
					</div>
				)}
				<label className="sr-only" htmlFor="chat-input">
					Ask about the recorded traffic
				</label>
				<textarea
					id="chat-input"
					ref={taRef}
					rows={2}
					value={input}
					placeholder={
						provider !== null && !provider.configured
							? "no LLM provider configured (set .env)"
							: "Ask about the recorded traffic…"
					}
					disabled={streaming}
					onChange={(e) => setInput(e.target.value)}
					onKeyDown={onComposerKeyDown}
				/>
				<div className="chat-composer-foot">
					<span className="chat-composer-hint">
						Enter sends · Shift+Enter newline
					</span>
					{streaming ? (
						<button
							type="button"
							className="chat-send is-stop"
							aria-label="Stop"
							title="Stop"
							onClick={stop}
						>
							<Icon name="stop" size={11} />
						</button>
					) : (
						<button
							type="button"
							className="chat-send"
							aria-label="Send"
							title="Send"
							disabled={sendDisabled}
							onClick={send}
						>
							<Icon name="arrowUp" size={14} />
						</button>
					)}
				</div>
			</div>
		</div>
	);

	return (
		<div className="chat-root">
			{/* sessions column */}
			<div className="chat-sessions">
				<div className="chat-sessions-head">
					<button type="button" className="chat-new" onClick={newSession}>
						<Icon name="plus" size={13} />
						New chat
					</button>
				</div>
				<div className="chat-session-list">
					{groupSessionsByDay(sessions).map((group) => (
						<div key={group.label}>
							<div className="chat-day-head">{group.label}</div>
							{group.items.map((s) => {
								const selected = sessionId === s.id;
								const name = s.title.trim() !== "" ? s.title : `Chat #${s.id}`;
								return (
									<div
										key={s.id}
										className={
											selected
												? "chat-session-row is-selected"
												: "chat-session-row"
										}
									>
										<button
											type="button"
											className="chat-session-main"
											aria-current={selected ? "true" : undefined}
											onClick={() => loadSession(s.id)}
										>
											<span className="chat-session-title">{name}</span>
											<span className="chat-session-time">
												{timeLabel(s.created_ms)}
											</span>
										</button>
										<button
											type="button"
											className="icon-btn chat-session-del"
											aria-label={`Delete ${name}`}
											title={`Delete ${name}`}
											onClick={() => removeSession(s.id)}
										>
											<Icon name="x" size={10} />
										</button>
									</div>
								);
							})}
						</div>
					))}
					{sessions.length === 0 && (
						<div className="chat-sessions-empty muted">No chats yet</div>
					)}
				</div>
			</div>

			{/* thread column */}
			<div className="chat-thread">
				<div className="chat-thread-head">
					<div className="chat-thread-meta">
						<span className="chat-thread-title">{threadName}</span>
						{threadDate !== "" && (
							<span className="chat-thread-date">{threadDate}</span>
						)}
					</div>
					<span className="rep-spacer" />
					{provider?.configured === true && (
						<>
							<select
								className="chat-model-select"
								aria-label="Chat provider"
								title="Chat provider"
								value={modelKind}
								disabled={streaming}
								onChange={(e) => pickProvider(e.target.value)}
							>
								{(["nim", "local", "cloudflare"] as const).map((k) => (
									<option
										key={k}
										value={k}
										disabled={k !== modelKind && availability[k] !== true}
									>
										{k}
									</option>
								))}
							</select>
							<select
								className="chat-model-select"
								aria-label="Chat model"
								title={`Active model on ${modelKind}`}
								value={
									modelKind === provider.id
										? (provider.model ?? "")
										: (models[0] ?? "")
								}
								disabled={models.length === 0 || streaming}
								onChange={(e) => changeModel(e.target.value)}
							>
								{models.length === 0 && <option value="">(no models)</option>}
								{models.map((m) => (
									<option key={m} value={m}>
										{m}
									</option>
								))}
							</select>
						</>
					)}
					{/* M11: write mode — the lock that turns the assistant from
					    reader into sender; every send still needs approval */}
					<span className="chat-mode">
						<button
							type="button"
							className={`icon-btn chat-mode-btn${writeMode ? " is-write" : ""}`}
							aria-pressed={writeMode}
							aria-label={writeMode ? "Write mode on" : "Read-only mode"}
							title={
								writeMode
									? "Write mode — send_request available; every send needs your approval"
									: "Read-only — enable write mode to let the assistant send requests"
							}
							disabled={streaming}
							onClick={toggleWriteMode}
						>
							<Icon name={writeMode ? "unlock" : "lock"} size={14} />
						</button>
						{writeMode && selectedSession !== null && (
							<span
								className="chat-write-budget"
								title="Approved sends / engine-enforced write budget"
							>
								{selectedSession.write_used}/{selectedSession.write_limit}
							</span>
						)}
					</span>
					<button
						type="button"
						className="icon-btn"
						aria-pressed={showUsage}
						aria-label="Show token usage"
						title="Show token usage"
						onClick={toggleUsage}
					>
						<Icon name="gauge" size={14} />
					</button>
					<button
						type="button"
						className="icon-btn"
						aria-label="Export chat"
						title="Export chat as markdown"
						disabled={sessionId === null}
						onClick={exportChat}
					>
						<Icon name="save" size={14} />
					</button>
				</div>
				{provider !== null && !provider.configured && (
					<div className="noticebar">
						<span style={{ flex: 1 }}>
							No LLM provider configured — set BC_LLM_PROVIDER + NVIDIA_API_KEY
							(cloud) or BC_LLM_PROVIDER=local + BC_LOCAL_MODEL (.env), then
							restart the engine.
						</span>
						<button
							type="button"
							className="icon-btn"
							aria-label="Re-check provider"
							title="Re-check provider"
							onClick={recheckProvider}
						>
							↻
						</button>
					</div>
				)}

				<div className="chat-body-wrap">
					<div
						className="chat-thread-body"
						ref={scrollRef}
						role="log"
						aria-live="polite"
						aria-busy={streaming}
						onScroll={onBodyScroll}
					>
						<div className="chat-thread-col">
							{messages.length === 0 && !streaming && (
								<div className="chat-empty">
									<Icon name="chat" size={22} className="chat-empty-icon" />
									<div className="chat-empty-title">
										Ask about the recorded traffic
									</div>
									<div className="chat-empty-hint">
										The assistant reads the proxy history through read-only
										tools. Write mode (the lock, above) lets it send one request
										at a time — each behind an explicit approval of the exact
										bytes.
									</div>
								</div>
							)}
							{messages.map((m) => (
								<div key={m.id} className="chat-msg">
									{m.pinned_flow_ids.length > 0 && (
										<div className="chat-pins-note">
											pinned flows: {m.pinned_flow_ids.join(", ")}
										</div>
									)}
									{m.role === "user" ? (
										<div className="chat-msg-user">{m.content}</div>
									) : (
										<AssistantMessage m={m} showUsage={showUsage} />
									)}
								</div>
							))}

							{/* live turn while streaming */}
							{streaming && (
								<div className="chat-msg">
									{pendingUser !== null && (
										<div className="chat-msg-user">{pendingUser}</div>
									)}
									<ToolChipList tools={liveTools} />
									{liveText !== "" ? (
										<div className="chat-msg-assistant">
											<Markdown text={liveText} />
										</div>
									) : (
										<div className="chat-thinking">
											<span className="chat-dots" aria-hidden="true">
												<i />
												<i />
												<i />
											</span>
											Thinking
										</div>
									)}
								</div>
							)}

							{/* M11: a send_request parked on the user's decision. The
							    card shows the exact bytes about to fly; the engine
							    sends nothing until Approve, and re-checks scope even
							    after an approval. */}
							{pendingConfirm !== null && (
								<div
									className={`chat-confirm${
										confirmOutcome !== null ? " is-settled" : ""
									}`}
									role="alertdialog"
									aria-label="Write request awaiting approval"
								>
									<div className="chat-confirm-head">
										<Icon
											name="alert"
											size={13}
											className="chat-confirm-icon"
										/>
										<span className="chat-confirm-title">
											{confirmOutcome === null
												? "Write request — approve before it is sent"
												: confirmOutcome === "approved"
													? "Approved — sending"
													: "Denied — nothing was sent"}
										</span>
										<span className="chat-confirm-target">{confirmTarget}</span>
									</div>
									<pre className="chat-confirm-bytes">
										{pendingConfirm.preview.head || "(empty head)"}
									</pre>
									{confirmOutcome === null && (
										<div className="chat-confirm-actions">
											<button
												type="button"
												className="chat-confirm-deny"
												onClick={() => decideConfirmation(false)}
											>
												Deny
											</button>
											<button
												type="button"
												className="chat-confirm-approve"
												onClick={() => decideConfirmation(true)}
											>
												Approve & send
											</button>
										</div>
									)}
									<div className="chat-confirm-note">
										The engine sends exactly these bytes — sha256{" "}
										{pendingConfirm.hash.slice(0, 12)}… lands in the audit log.
										Out-of-scope targets are refused even when approved.
									</div>
								</div>
							)}

							{/* a turn that died mid-flight keeps its tool chips, marked ✕ */}
							{failedTurn !== null && failedTurn.length > 0 && (
								<div className="chat-msg">
									<div className="chat-msg-assistant">
										<ToolChipList tools={failedTurn} variant="failed" />
									</div>
								</div>
							)}

							{streamError !== null && (
								<div className="chat-error">
									<Icon name="alert" size={13} />
									<span style={{ flex: 1 }}>{streamError}</span>
									<button
										type="button"
										className="icon-btn"
										aria-label="Dismiss error"
										onClick={() => setStreamError(null)}
									>
										<Icon name="x" size={10} />
									</button>
								</div>
							)}
						</div>
					</div>
					{!atBottom && (
						<button type="button" className="chat-jump" onClick={jumpToLatest}>
							Jump to latest
						</button>
					)}
				</div>

				{/* composer (pinned flows ride inside the card) */}
				{composer}
			</div>
		</div>
	);
}
