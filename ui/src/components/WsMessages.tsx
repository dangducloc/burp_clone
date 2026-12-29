import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { b64ToText } from "../lib/text";
import type { WsMessage } from "../lib/types";

/**
 * The WebSocket messages of an upgraded flow (backlog: WS history).
 *
 * The engine reads frames inside the passthrough tunnel and stores one row per
 * message; this panel lists them in wire order. `liveSeq` bumps when the
 * engine reports a new message on this flow, which re-fetches the list — the
 * bus event carries no payload on purpose, so a chatty socket cannot stream
 * megabytes through the event connection.
 */
export function WsMessages({
	flowId,
	count,
	liveSeq,
}: {
	flowId: number;
	count: number;
	liveSeq: number;
}) {
	const [messages, setMessages] = useState<WsMessage[]>([]);
	const [openId, setOpenId] = useState<number | null>(null);
	const [showOriginal, setShowOriginal] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		// liveSeq is a re-fetch trigger, not data: the engine reports that a
		// frame landed and the list is read again (the event has no payload)
		void liveSeq;
		let alive = true;
		api
			.flowWs(flowId)
			.then((data) => {
				if (alive) {
					setMessages(data.messages);
					setError(null);
				}
			})
			.catch((err) => {
				if (alive) setError(String(err));
			});
		return () => {
			alive = false;
		};
	}, [flowId, liveSeq]);

	if (error !== null) {
		return (
			<div className="ws-panel">
				<div className="ws-head">WebSocket</div>
				<div className="muted">could not load messages: {error}</div>
			</div>
		);
	}
	if (messages.length === 0 && count === 0) return null;

	const selected = messages.find((m) => m.id === openId) ?? null;
	return (
		<div className="ws-panel">
			<div className="ws-head">
				WebSocket messages
				<span className="muted">
					{count > messages.length
						? `showing ${messages.length} of ${count}`
						: messages.length}
				</span>
			</div>
			<div className="ws-list">
				{messages.map((message) => (
					<button
						key={message.id}
						type="button"
						className={`ws-row${message.id === openId ? " is-open" : ""}`}
						onClick={() => {
							setOpenId(message.id === openId ? null : message.id);
							setShowOriginal(false);
						}}
						title={message.direction.replaceAll("_", " ")}
					>
						<span
							className={
								message.direction === "client_to_server"
									? "ws-dir up"
									: "ws-dir down"
							}
						>
							{message.direction === "client_to_server" ? "\u2191" : "\u2193"}
						</span>
						<span className="ws-op">{message.opcode_name}</span>
						<span className="ws-size">{message.size}B</span>
						<span className="ws-preview">
							{message.text ?? `${message.payload_b64.length} b64 chars`}
							{message.disposition !== undefined && (
								<span
									className={`badge ${message.disposition === "forwarded" ? "out" : "err"}`}
									title={
										message.via === null || message.via === undefined
											? message.disposition
											: `${message.disposition} via ${message.via}`
									}
								>
									{message.disposition}
								</span>
							)}
							{message.via !== null && message.via !== undefined && (
								<span className="badge out">via {message.via}</span>
							)}
						</span>
						{message.note !== null && (
							<span className="ws-note" title={message.note}>
								{message.note}
							</span>
						)}
					</button>
				))}
			</div>
			{selected !== null && (
				<div>
					{selected.original_payload_b64 !== null &&
						selected.original_payload_b64 !== undefined && (
							<button
								type="button"
								onClick={() => setShowOriginal(!showOriginal)}
							>
								{showOriginal
									? "show forwarded payload"
									: "show original payload"}
							</button>
						)}
					<pre className="ws-payload">
						{showOriginal &&
						selected.original_payload_b64 !== null &&
						selected.original_payload_b64 !== undefined
							? (selected.original_text ??
								b64ToText(selected.original_payload_b64))
							: (selected.text ?? b64ToText(selected.payload_b64))}
					</pre>
				</div>
			)}
		</div>
	);
}
