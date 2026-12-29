import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { crlfHead } from "../lib/text";
import type { InterceptItem, InterceptItemDetail } from "../lib/types";

interface Props {
	/** Bumped by the app on every intercept WS event; refetches the queue. */
	version: number;
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
}

interface Editor {
	id: number;
	kind: InterceptItemDetail["kind"];
	/** latin1/binary string — each charCode is one byte, so edits round-trip. */
	text: string;
	dirty: boolean;
}

/** Held item row: meta fields are strings from the engine (host/method/…). */
function metaStr(item: InterceptItem, key: string): string {
	const v = item.meta[key];
	return v === undefined || v === null ? "" : String(v);
}

/** One held queue row (exported so static render tests can exercise WS items). */
export function InterceptRow({
	item,
	selected,
	onOpen,
}: {
	item: InterceptItem;
	selected: boolean;
	onOpen: (id: number) => void;
}) {
	return (
		<button
			type="button"
			onClick={() => onOpen(item.id)}
			style={{
				display: "flex",
				gap: 8,
				width: "100%",
				padding: "4px 8px",
				cursor: "pointer",
				textAlign: "left",
				background: selected ? "var(--sel-bg)" : undefined,
				border: "none",
				borderBottom: "1px solid var(--bg-input)",
				alignItems: "center",
			}}
		>
			<span className="muted" style={{ width: 44 }}>
				#{item.id}
			</span>
			<span className={`badge ${item.kind === "response" ? "out" : "in"}`}>
				{item.kind === "request"
					? "req"
					: item.kind === "ws_message"
						? metaStr(item, "direction") === "client_to_server"
							? "ws>"
							: "ws<"
						: "res"}
			</span>
			<span style={{ flex: 1, overflow: "hidden" }}>
				{item.kind === "ws_message" ? (
					<>
						{metaStr(item, "host")}
						{metaStr(item, "target")} {metaStr(item, "opcode_name")}{" "}
						{metaStr(item, "flow_id")
							? `flow #${metaStr(item, "flow_id")}`
							: ""}
					</>
				) : (
					<>
						{metaStr(item, "method")}{" "}
						{metaStr(item, "scheme") === "https" ? "https://" : ""}
						{metaStr(item, "host")}
						{metaStr(item, "target")}
						{item.kind === "response" && item.meta.status !== undefined
							? ` (${String(item.meta.status)})`
							: ""}
					</>
				)}
			</span>
			<span className="muted">{item.length}B</span>
		</button>
	);
}

/** Intercept queue (M5): each held request/response waits here until the
 * user forwards it (optionally edited), drops it, or the 30s timeout
 * auto-forwards the original bytes. Bytes are edited as latin1 - invalid
 * UTF-8 shows as mojibake. The browser editor cannot hold a CR, so an edited
 * head is sent with CRLF line endings again (see {@link crlfHead}). */
export function InterceptTab({ version, run }: Props) {
	const [enabled, setEnabled] = useState(false);
	const [wsEnabled, setWsEnabled] = useState(false);
	const [items, setItems] = useState<InterceptItem[]>([]);
	const [sel, setSel] = useState<Editor | null>(null);

	const refresh = useCallback(async () => {
		const data = await api.getIntercept();
		setEnabled(data.enabled);
		setWsEnabled(data.ws_enabled ?? false);
		setItems(data.items);
	}, []);

	// `version` bumps on every intercept WS event — that's the refetch trigger
	// biome-ignore lint/correctness/useExhaustiveDependencies: version intentionally refetches the queue
	useEffect(() => {
		run(refresh());
	}, [refresh, run, version]);

	// release the editor when the item leaves the queue (forwarded/dropped)
	useEffect(() => {
		if (sel !== null && !items.some((i) => i.id === sel.id)) {
			setSel(null);
		}
	}, [items, sel]);

	const openItem = useCallback(
		(id: number) => {
			run(
				(async () => {
					const { item } = await api.getInterceptItem(id);
					setSel({
						id: item.id,
						kind: item.kind,
						text: atob(item.raw_b64),
						dirty: false,
					});
				})(),
			);
		},
		[run],
	);

	const act = useCallback(
		(p: Promise<unknown>) =>
			run(
				(async () => {
					await p;
					await refresh();
				})(),
			),
		[run, refresh],
	);

	return (
		<div
			style={{
				display: "flex",
				flex: 1,
				minHeight: 0,
			}}
		>
			<div
				style={{
					width: "46%",
					borderRight: "1px solid var(--line)",
					display: "flex",
					flexDirection: "column",
				}}
			>
				<div
					style={{
						display: "flex",
						gap: 8,
						padding: 8,
						alignItems: "center",
						borderBottom: "1px solid var(--line)",
					}}
				>
					<span className={`badge ${enabled ? "in" : "out"}`}>
						{enabled ? "intercept on" : "intercept off"}
					</span>
					<button
						type="button"
						onClick={() =>
							run(
								(async () => {
									const r = await api.setInterceptEnabled(!enabled);
									setEnabled(r.enabled);
									await refresh();
								})(),
							)
						}
					>
						{enabled ? "Disable" : "Enable"}
					</button>
					<span className={`badge ${wsEnabled ? "in" : "out"}`}>
						{wsEnabled ? "WS intercept on" : "WS intercept off"}
					</span>
					<button
						type="button"
						onClick={() =>
							run(
								(async () => {
									const r = await api.setInterceptWsEnabled(!wsEnabled);
									setWsEnabled(r.ws_enabled);
									await refresh();
								})(),
							)
						}
					>
						{wsEnabled ? "Disable WS" : "Enable WS"}
					</button>
					<span className="muted">
						{items.length} held · auto-forward after 30s; WS control frames
						(ping/pong/close) are never held
					</span>
				</div>
				<div style={{ flex: 1, overflowY: "auto" }}>
					{items.length === 0 && (
						<p className="muted" style={{ padding: 12 }}>
							{enabled
								? "waiting for traffic… every request and response will be held here"
								: "enable intercept to hold requests and responses for review"}
						</p>
					)}
					{items.map((item) => (
						<InterceptRow
							key={item.id}
							item={item}
							selected={sel?.id === item.id}
							onOpen={openItem}
						/>
					))}
				</div>
			</div>
			<div
				style={{
					flex: 1,
					display: "flex",
					flexDirection: "column",
					minHeight: 0,
				}}
			>
				{sel === null ? (
					<p className="muted" style={{ padding: 12 }}>
						select a held item to inspect, edit, forward or drop
					</p>
				) : (
					<>
						<div
							style={{
								display: "flex",
								gap: 6,
								padding: 8,
								alignItems: "center",
								borderBottom: "1px solid var(--line)",
							}}
						>
							<strong>
								#{sel.id} {sel.kind} ·{" "}
								{items.find((i) => i.id === sel.id)?.length ?? "?"}B
							</strong>
							<button
								type="button"
								onClick={() => act(api.forwardIntercept(sel.id))}
							>
								Forward
							</button>
							<button
								type="button"
								disabled={!sel.dirty}
								onClick={() =>
									act(
										sel.kind === "ws_message"
											? api.forwardIntercept(sel.id, btoa(sel.text), true)
											: api.forwardIntercept(sel.id, btoa(crlfHead(sel.text))),
									)
								}
							>
								Forward edited
							</button>
							<button
								type="button"
								onClick={() => act(api.dropIntercept(sel.id))}
							>
								Drop
							</button>
							{sel.dirty && (
								<span className="muted">edited - not forwarded yet</span>
							)}
						</div>
						<textarea
							value={sel.text}
							spellCheck={false}
							onChange={(e) =>
								setSel({ ...sel, text: e.target.value, dirty: true })
							}
							style={{
								flex: 1,
								minHeight: 0,
								resize: "none",
								padding: 8,
								fontFamily: "var(--mono)",
								fontSize: 12,
								whiteSpace: "pre",
								overflow: "auto",
							}}
						/>
						<p className="muted" style={{ padding: "0 8px 8px" }}>
							{sel.kind === "ws_message"
								? "edited as raw message payload (latin1) - re-framed as one RFC 6455 frame with a fresh client mask; compressed messages are never mutated"
								: "edited as raw bytes (latin1) - non-UTF-8 shows mojibake; the head is sent with CRLF line endings again, because the browser editor cannot hold a CR"}
						</p>
					</>
				)}
			</div>
		</div>
	);
}
