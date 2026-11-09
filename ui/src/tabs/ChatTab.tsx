import { Fragment, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { Icon } from "../lib/icons";
import type {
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

/**
 * Flattens model markdown to safe text: link/image syntax becomes plain
 * text. The chat renders NO anchors and NO images — the M8 rule that the
 * chat UI never renders remote images or links is enforced by construction
 * (there is no HTML renderer, no dangerouslySetInnerHTML, anywhere).
 */
function flattenMarkdown(text: string): string {
	return text
		.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, "[image not rendered: $2]")
		.replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, "$1 ($2)");
}

/** Assistant text: fenced blocks become <code>, the rest pre-wrapped text. */
function AssistantText({ text }: { text: string }) {
	const parts = flattenMarkdown(text).split("```");
	return (
		<>
			{parts.map((part, i) => {
				const fenced = i % 2 === 1;
				// biome-ignore lint/suspicious/noArrayIndexKey: static markdown
				// split — the parts never reorder and hold no state
				return (
					<Fragment key={i}>
						{fenced ? (
							<pre
								style={{
									margin: "4px 0",
									padding: 8,
									overflowX: "auto",
									fontSize: 12,
									border: "1px solid var(--border, #ccc)",
									borderRadius: 6,
									whiteSpace: "pre",
								}}
							>
								<code>{part.replace(/^\w*\n/, "")}</code>
							</pre>
						) : (
							<span style={{ whiteSpace: "pre-wrap" }}>{part}</span>
						)}
					</Fragment>
				);
			})}
		</>
	);
}

function ToolChips({ tools }: { tools: ChatToolCall[] }) {
	if (tools.length === 0) return null;
	return (
		<div style={{ display: "flex", flexWrap: "wrap", gap: 4, margin: "4px 0" }}>
			{tools.map((t) => (
				<span
					key={t.id}
					className="mono-cell muted"
					title={JSON.stringify(t.input)}
					style={{
						fontSize: 11,
						padding: "1px 6px",
						border: "1px solid var(--border, #ccc)",
						borderRadius: 10,
					}}
				>
					{t.name}
					{t.bytes > 0 ? ` · ${t.bytes}B` : " …"}
				</span>
			))}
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
	// usage counters are noise by default — opt in via the header toggle
	const [showUsage, setShowUsage] = useState(
		() => localStorage.getItem("bc.chat.showUsage") === "1",
	);
	const [atBottom, setAtBottom] = useState(true);
	const abortRef = useRef<AbortController | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);

	// initial load: provider descriptor + session list
	useEffect(() => {
		run(
			(async () => {
				setProvider(await api.chatProvider());
				setSessions((await api.listChatSessions()).sessions);
			})(),
		);
	}, [run]);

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
	}, [messages, liveText, liveTools, streaming, atBottom]);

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
			})(),
		);
	};

	const newSession = () => {
		setSessionId(null);
		setMessages([]);
		setPins([]);
		setStreamError(null);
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

	const send = () => {
		const content = input.trim();
		if (content === "" || streaming) return;
		const controller = new AbortController();
		abortRef.current = controller;
		setStreaming(true);
		setPendingUser(content);
		setLiveText("");
		setLiveTools([]);
		setStreamError(null);
		setInput("");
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
								setLiveTools((ts) => [
									...ts,
									{
										id: event.id,
										name: event.name,
										input: event.input,
										bytes: 0,
									},
								]);
							} else if (event.type === "tool-result") {
								setLiveTools((ts) =>
									ts.map((t) =>
										t.id === event.id ? { ...t, bytes: event.bytes } : t,
									),
								);
							} else if (event.type === "error") {
								setStreamError(event.message);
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
					}
				} finally {
					setStreaming(false);
					setPendingUser(null);
					setLiveText("");
					setLiveTools([]);
					abortRef.current = null;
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

	const composer = (
		<div style={{ display: "flex", gap: 6, alignItems: "flex-end" }}>
			<textarea
				value={input}
				onChange={(e) => setInput(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.shiftKey) {
						e.preventDefault();
						send();
					}
				}}
				placeholder={
					provider !== null && !provider.configured
						? "no LLM provider configured (set .env)"
						: "ask about the recorded traffic… (Enter sends, Shift+Enter = newline)"
				}
				disabled={streaming}
				rows={2}
				style={{ flex: 1, resize: "vertical", fontFamily: "inherit" }}
			/>
			{streaming ? (
				<button type="button" onClick={stop}>
					Stop
				</button>
			) : (
				<button
					type="button"
					onClick={send}
					disabled={
						input.trim() === "" || (provider !== null && !provider.configured)
					}
				>
					Send
				</button>
			)}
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
								<div className="pane-body muted">
									Ask questions about the recorded traffic. The assistant sees
									tool outputs only — wrapped as untrusted data, size-capped.
								</div>
							)}
							{messages.map((m) => (
								<div key={m.id}>
									{m.pinned_flow_ids.length > 0 && (
										<div className="mono-cell muted" style={{ fontSize: 11 }}>
											pinned flows: {m.pinned_flow_ids.join(", ")}
										</div>
									)}
									<div
										style={{
											alignSelf: m.role === "user" ? "flex-end" : "flex-start",
											maxWidth: "90%",
											padding: "6px 10px",
											borderRadius: 8,
											border: "1px solid var(--border, #ccc)",
											background:
												m.role === "user"
													? "var(--hover, rgba(128,128,128,0.12))"
													: undefined,
										}}
									>
										{m.role === "assistant" ? (
											<AssistantText text={m.content} />
										) : (
											<span style={{ whiteSpace: "pre-wrap" }}>
												{m.content}
											</span>
										)}
									</div>
									{m.role === "assistant" && (
										<>
											<ToolChips tools={m.tool_calls} />
											{m.usage !== null && (
												<div
													className="mono-cell muted"
													style={{ fontSize: 11 }}
												>
													{m.usage.promptTokens}+{m.usage.completionTokens} tok
												</div>
											)}
										</>
									)}
								</div>
							))}

							{/* live turn while streaming */}
							{streaming && (
								<div>
									{pendingUser !== null && (
										<div
											style={{
												alignSelf: "flex-end",
												maxWidth: "90%",
												padding: "6px 10px",
												borderRadius: 8,
												border: "1px solid var(--border, #ccc)",
												background: "var(--hover, rgba(128,128,128,0.12))",
											}}
										>
											<span style={{ whiteSpace: "pre-wrap" }}>
												{pendingUser}
											</span>
										</div>
									)}
									<ToolChips tools={liveTools} />
									{liveText !== "" && (
										<div
											style={{
												maxWidth: "90%",
												padding: "6px 10px",
												borderRadius: 8,
												border: "1px solid var(--border, #ccc)",
											}}
										>
											<AssistantText text={liveText} />
										</div>
									)}
								</div>
							)}

							{streamError !== null && (
								<div className="errorbar">
									<span style={{ flex: 1 }}>{streamError}</span>
									<button type="button" onClick={() => setStreamError(null)}>
										dismiss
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

				{/* pinned flows + composer */}
				{pins.length > 0 && (
					<div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
						<span className="mono-cell muted" style={{ fontSize: 11 }}>
							pinned:
						</span>
						{pins.map((id) => (
							<span
								key={id}
								className="mono-cell"
								style={{
									fontSize: 11,
									padding: "1px 6px",
									border: "1px solid var(--border, #ccc)",
									borderRadius: 10,
								}}
							>
								flow {id}
								<button
									type="button"
									onClick={() =>
										setPins((prev) => prev.filter((p) => p !== id))
									}
									title="unpin"
									style={{
										padding: "0 2px",
										border: "none",
										background: "none",
										color: "inherit",
										cursor: "pointer",
									}}
								>
									×
								</button>
							</span>
						))}
					</div>
				)}
				{composer}
			</div>
		</div>
	);
}
