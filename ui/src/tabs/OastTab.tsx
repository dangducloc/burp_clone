import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { b64ToText } from "../lib/text";
import type { OastInteraction, OastPayload } from "../lib/types";

/**
 * Out-of-band interactions (post-MVP backlog).
 *
 * The listener is a *listener*: it never sends anything at a target. This tab
 * hands out a unique payload URL, and the list below it fills up when
 * something on the far side fetches that URL — which is the one signal an
 * in-band response cannot give you, because that response can be cached,
 * rewritten, or never sent at all.
 *
 * If the target cannot reach the engine's own host (a docker lab reaching the
 * host, a remote box), the base URL shown here is what to change:
 * `BC_OAST_BASE_URL` on the engine, then generate a new payload.
 */
export function OastTab({
	run,
	version,
}: {
	run: (p: Promise<unknown>) => void;
	/** Bumped when the engine reports a callback. */
	version: number;
}) {
	const [payloads, setPayloads] = useState<OastPayload[]>([]);
	const [interactions, setInteractions] = useState<OastInteraction[]>([]);
	const [baseUrl, setBaseUrl] = useState("");
	const [note, setNote] = useState("");
	const [onlyToken, setOnlyToken] = useState<string | null>(null);
	const [openId, setOpenId] = useState<number | null>(null);
	const [copied, setCopied] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		const [listed, callbacks] = await Promise.all([
			api.oastPayloads(),
			api.oastInteractions(onlyToken ?? undefined),
		]);
		setPayloads(listed.payloads);
		setBaseUrl(listed.base_url);
		setInteractions(callbacks.interactions);
	}, [onlyToken]);

	useEffect(() => {
		void version; // a callback landed: re-read the lists
		run(refresh());
	}, [refresh, run, version]);

	const hitsByToken = useMemo(() => {
		const counts = new Map<string, number>();
		for (const interaction of interactions) {
			counts.set(interaction.token, (counts.get(interaction.token) ?? 0) + 1);
		}
		return counts;
	}, [interactions]);

	const create = useCallback(() => {
		run(
			api
				.createOastPayload({ note })
				.then(() => {
					setNote("");
					return refresh();
				})
				.catch(() => undefined),
		);
	}, [note, refresh, run]);

	const copy = useCallback((url: string) => {
		void navigator.clipboard
			.writeText(url)
			.then(() => setCopied(url))
			.catch(() => setCopied(null));
	}, []);

	return (
		<div className="oast-root">
			<div className="oast-col">
				<div className="oast-head">
					Payloads
					<span
						className="muted oast-head-url"
						title="what a payload URL starts with"
					>
						{baseUrl}
					</span>
				</div>
				<div className="oast-new">
					<input
						type="text"
						placeholder="note (what this payload tests)"
						value={note}
						onChange={(e) => setNote(e.target.value)}
					/>
					<button type="button" onClick={create}>
						New payload
					</button>
				</div>
				<div className="oast-list">
					{payloads.length === 0 && (
						<div className="muted">no payloads yet</div>
					)}
					{payloads.map((payload) => (
						<div
							key={payload.id}
							className={`oast-item${onlyToken === payload.token ? " is-active" : ""}`}
						>
							<button
								type="button"
								className="oast-token"
								onClick={() =>
									setOnlyToken(
										onlyToken === payload.token ? null : payload.token,
									)
								}
								title="filter the callback list by this token"
							>
								{payload.token}
							</button>
							<input
								className="oast-url mono-cell"
								readOnly
								value={payload.url}
								onFocus={(e) => e.target.select()}
							/>
							<button
								type="button"
								onClick={() => copy(payload.url)}
								title="copy the payload URL"
							>
								{copied === payload.url ? "copied" : "copy"}
							</button>
							<span className="muted oast-note">{payload.note}</span>
							{hitsByToken.has(payload.token) && (
								<span className="badge in" title="callbacks received">
									{hitsByToken.get(payload.token)}
								</span>
							)}
						</div>
					))}
				</div>
			</div>

			<div className="oast-col">
				<div className="oast-head">
					Callbacks
					<span className="detail-actions">
						{onlyToken !== null && (
							<button type="button" onClick={() => setOnlyToken(null)}>
								all tokens
							</button>
						)}
						<button
							type="button"
							onClick={() =>
								run(api.clearOastInteractions().then(() => refresh()))
							}
						>
							clear
						</button>
						<span className="muted">{interactions.length}</span>
					</span>
				</div>
				{interactions.length === 0 ? (
					<div className="muted">
						no callbacks yet — plant a payload URL and wait
					</div>
				) : (
					<div className="oast-list">
						{interactions.map((interaction) => (
							<div key={interaction.id} className="oast-callback">
								<button
									type="button"
									className="oast-cb-head"
									onClick={() =>
										setOpenId(openId === interaction.id ? null : interaction.id)
									}
								>
									<span className="mono-cell">
										{new Date(interaction.ts_ms).toLocaleTimeString()}
									</span>
									<span className="mono-cell">{interaction.method}</span>
									<span className="oast-path mono-cell">
										{interaction.path}
									</span>
									<span className="muted mono-cell">
										{interaction.remote_addr}
									</span>
									{!interaction.known && (
										<span
											className="badge"
											title="token does not match a payload"
										>
											unknown token
										</span>
									)}
								</button>
								{openId === interaction.id && (
									<div className="oast-detail">
										<div className="muted">
											host: {interaction.host_header || "-"} · body{" "}
											{interaction.body_len}B
											{interaction.truncated ? " (truncated)" : ""}
										</div>
										<pre className="mono-cell">
											{interaction.headers
												.map((h) => `${h.name}: ${h.value}`)
												.join("\n")}
										</pre>
										{interaction.body_len > 0 && (
											<pre className="mono-cell">
												{interaction.body_text ??
													b64ToText(interaction.body_b64)}
											</pre>
										)}
									</div>
								)}
							</div>
						))}
					</div>
				)}
			</div>
		</div>
	);
}
