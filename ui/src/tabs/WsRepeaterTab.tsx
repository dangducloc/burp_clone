import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { escapeControl } from "../lib/text";
import type { FlowDetail, WsMessage } from "../lib/types";
import {
	frameToB64,
	sessionFrames,
	type WsSendOpcode,
	type WsSession,
	wsRepeaterApi,
} from "../lib/wsRepeater";

interface Props {
	/** Bumped by the app on every ws_repeater event; refetches the lists. */
	version: number;
	/** Set by "Send to WS Repeater" in History: prefill from this flow. */
	pick: { flowId: number; seq: number } | null;
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
}

const OPCODES: WsSendOpcode[] = ["text", "binary", "ping", "pong", "close"];

/** One live session row (exported so static render tests can exercise it). */
export function WsSessionRow({
	session,
	selected,
	onPick,
}: {
	session: WsSession;
	selected: boolean;
	onPick: (id: number) => void;
}) {
	return (
		<button
			type="button"
			className={`ws-row${selected ? " is-open" : ""}`}
			onClick={() => onPick(session.id)}
		>
			<span className="ws-op">#{session.id}</span>
			<span className="mono-cell">
				{session.scheme}://{session.host}:{session.port}
				{session.path}
			</span>
			<span className={`badge${session.state === "open" ? " in" : ""}`}>
				{session.state}
			</span>
			<span className="ws-size">{session.frames} frames</span>
			<span className="ws-size">flow #{session.flow_id}</span>
		</button>
	);
}

/** One recorded frame row (exported for static render tests). */
export function WsFrameRow({ message }: { message: WsMessage }) {
	const up = message.direction === "client_to_server";
	return (
		<div className="ws-row">
			<span className={`ws-dir ${up ? "up" : "down"}`}>{up ? "↑" : "↓"}</span>
			<span className="ws-op">{message.opcode_name}</span>
			<span className="ws-size">
				{message.size}B{message.note === null ? "" : " ·"}
			</span>
			<span className="ws-preview">
				{message.text === null
					? `[binary ${message.size}B]`
					: escapeControl(message.text)}
			</span>
			{message.note !== null ? (
				<span className="ws-note">{message.note}</span>
			) : null}
		</div>
	);
}

/**
 * The WS Repeater (Stage 5.3): open a socket to an in-scope target, send
 * hand-crafted frames, watch replies land live. The engine strips extension
 * offers, so every session is plain (no permessage-deflate) — noted in the
 * connect card, not approximated here.
 */
export function WsRepeaterTab({ version, pick, run }: Props) {
	const [sessions, setSessions] = useState<WsSession[]>([]);
	const [selectedId, setSelectedId] = useState<number | null>(null);
	const [frames, setFrames] = useState<WsMessage[]>([]);
	// connect form — prefilled from a picked flow, editable afterwards
	const [scheme, setScheme] = useState<"ws" | "wss">("ws");
	const [host, setHost] = useState("");
	const [port, setPort] = useState("");
	const [path, setPath] = useState("/");
	const [origin, setOrigin] = useState<string | null>(null);
	const [opcode, setOpcode] = useState<WsSendOpcode>("text");
	const [payload, setPayload] = useState("");

	const refreshSessions = useCallback(() => {
		run(
			wsRepeaterApi
				.listSessions()
				.then((data) => setSessions(data.sessions))
				.catch(() => setSessions([])),
		);
	}, [run]);

	useEffect(() => {
		// `version` is a re-fetch trigger, not data: events carry no payload
		void version;
		refreshSessions();
	}, [version, refreshSessions]);

	// frames of the selected session's flow, refetched on live events
	useEffect(() => {
		void version;
		const session = sessions.find((s) => s.id === selectedId);
		if (session === undefined) {
			setFrames([]);
			return;
		}
		run(
			sessionFrames(session.flow_id)
				.then((data) => setFrames(data.messages))
				.catch(() => setFrames([])),
		);
	}, [version, selectedId, sessions, run]);

	// a flow picked in History prefills the connect form
	useEffect(() => {
		if (pick === null) return;
		void pick.seq;
		run(
			api
				.getFlow(pick.flowId)
				.then(({ flow }: { flow: FlowDetail }) => {
					setScheme(flow.scheme === "https" ? "wss" : "ws");
					setHost(flow.host);
					setPort(String(flow.port === 0 ? "" : flow.port));
					setPath(flow.target);
					setOrigin(`flow #${flow.id} · ${flow.method} ${flow.target}`);
				})
				.catch(() => setOrigin(null)),
		);
	}, [pick, run]);

	const connect = useCallback(() => {
		if (host.trim() === "") return;
		const portNumber = Number(port);
		const fallback = scheme === "wss" ? 443 : 80;
		run(
			(async () => {
				const { session } = await wsRepeaterApi.openExplicit({
					scheme,
					host: host.trim(),
					port:
						Number.isInteger(portNumber) && portNumber > 0
							? portNumber
							: fallback,
					path: path === "" ? "/" : path,
				});
				setSelectedId(session.id);
				refreshSessions();
			})(),
		);
	}, [scheme, host, port, path, run, refreshSessions]);

	const send = useCallback(() => {
		if (selectedId === null) return;
		run(
			wsRepeaterApi.sendFrame(selectedId, opcode, frameToB64(opcode, payload)),
		);
	}, [selectedId, opcode, payload, run]);

	const closeSession = useCallback(() => {
		if (selectedId === null) return;
		run(wsRepeaterApi.closeSession(selectedId).then(() => refreshSessions()));
	}, [selectedId, run, refreshSessions]);

	const selected = sessions.find((s) => s.id === selectedId) ?? null;

	return (
		<div className="history-split">
			<div className="detail-pane" style={{ overflowY: "auto" }}>
				<div className="pane-head">Connect</div>
				<div className="pane-body" style={{ padding: 10 }}>
					{origin !== null ? <div className="muted">{origin}</div> : null}
					<div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
						<select
							aria-label="scheme"
							value={scheme}
							onChange={(e) =>
								setScheme(e.currentTarget.value === "wss" ? "wss" : "ws")
							}
						>
							<option value="ws">ws</option>
							<option value="wss">wss</option>
						</select>
						<input
							aria-label="host"
							placeholder="host"
							value={host}
							onChange={(e) => setHost(e.currentTarget.value)}
							style={{ flex: 2 }}
						/>
						<input
							aria-label="port"
							placeholder="port"
							value={port}
							onChange={(e) => setPort(e.currentTarget.value)}
							style={{ width: 70 }}
						/>
						<input
							aria-label="path"
							placeholder="/path"
							value={path}
							onChange={(e) => setPath(e.currentTarget.value)}
							style={{ flex: 1 }}
						/>
					</div>
					<button type="button" onClick={connect} disabled={host.trim() === ""}>
						Connect
					</button>
					<p className="muted" style={{ marginTop: 8 }}>
						Sessions are plain: extension offers are stripped, so frames stay
						mutable. Scope and freeze guards apply before any socket opens.
					</p>
					<div className="pane-head" style={{ marginTop: 8 }}>
						Sessions
					</div>
					<div className="ws-list">
						{sessions.length === 0 ? (
							<div className="muted" style={{ padding: 8 }}>
								no live sessions
							</div>
						) : (
							sessions.map((session) => (
								<WsSessionRow
									key={session.id}
									session={session}
									selected={session.id === selectedId}
									onPick={setSelectedId}
								/>
							))
						)}
					</div>
				</div>
			</div>

			<div className="detail-pane">
				<div className="pane-head">
					{selected === null
						? "Frames"
						: `Frames · #${selected.id} ${selected.scheme}://${selected.host}:${selected.port}${selected.path}`}
					{selected !== null && (
						<span className="detail-actions">
							<button type="button" onClick={closeSession}>
								Close
							</button>
						</span>
					)}
				</div>
				{selected === null ? (
					<div className="pane-body muted">
						open a session, or pick one from the list
					</div>
				) : (
					<>
						<div className="pane-body" style={{ padding: 8 }}>
							<div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
								<select
									aria-label="opcode"
									value={opcode}
									onChange={(e) =>
										setOpcode(e.currentTarget.value as WsSendOpcode)
									}
								>
									{OPCODES.map((op) => (
										<option key={op} value={op}>
											{op}
										</option>
									))}
								</select>
								<input
									aria-label="payload"
									placeholder={
										opcode === "text" || opcode === "binary"
											? "payload"
											: "control frames carry no payload"
									}
									value={payload}
									disabled={
										opcode === "ping" || opcode === "pong" || opcode === "close"
									}
									onChange={(e) => setPayload(e.currentTarget.value)}
									style={{ flex: 1 }}
								/>
								<button type="button" onClick={send}>
									Send
								</button>
							</div>
						</div>
						<div className="ws-panel">
							<div className="ws-list">
								{frames.length === 0 ? (
									<div className="muted" style={{ padding: 8 }}>
										no frames yet
									</div>
								) : (
									frames.map((message) => (
										<WsFrameRow key={message.id} message={message} />
									))
								)}
							</div>
						</div>
					</>
				)}
			</div>
		</div>
	);
}
