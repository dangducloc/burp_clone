import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import type { FlowRow, Sitemap, SitemapFile, SitemapNode } from "../lib/types";

interface Props {
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
	/** Opens the flow in a new Repeater tab (wired by App). */
	sendToRepeater: (flowId: number) => void;
}

/**
 * Sitemap (M10): a tree over the captured flows — a view over History, not a
 * second copy of it. Clicking a file lists the flows that hit it.
 */
export function SitemapTab({ run, sendToRepeater }: Props) {
	const [sitemap, setSitemap] = useState<Sitemap | null>(null);
	const [flows, setFlows] = useState<FlowRow[] | null>(null);
	const [selected, setSelected] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		setSitemap(await api.sitemap());
	}, []);

	useEffect(() => {
		run(refresh());
	}, [refresh, run]);

	/** Lists the flows behind one sitemap file. */
	const showFlows = useCallback(
		(host: string, file: SitemapFile) => {
			setSelected(`${host}${file.target}`);
			run(
				(async () => {
					const data = await api.listFlows({
						limit: "500",
						host,
						target: file.target,
					});
					setFlows(data.flows);
				})(),
			);
		},
		[run],
	);

	const renderFiles = (
		host: string,
		files: SitemapFile[],
		depth: number,
	): React.ReactNode =>
		files.map((file) => (
			<button
				type="button"
				key={`${file.method} ${file.target}`}
				onClick={() => showFlows(host, file)}
				style={{
					display: "block",
					width: "100%",
					textAlign: "left",
					paddingLeft: 12 + depth * 14,
					background:
						selected === `${host}${file.target}` ? "var(--sel-bg)" : undefined,
					border: "none",
					cursor: "pointer",
				}}
			>
				<span style={{ color: "var(--method)" }}>{file.method}</span>{" "}
				<span>{file.path}</span>
				{file.query !== "" && <span className="muted">?{file.query}</span>}
				<span className="muted">
					{" "}
					×{file.count}
					{file.statuses.length > 0 && ` · ${file.statuses.join(",")}`}
					{file.params.length > 0 && ` · ${file.params.join(",")}`}
				</span>
			</button>
		));

	const renderNodes = (
		host: string,
		nodes: SitemapNode[],
		depth: number,
	): React.ReactNode =>
		nodes.map((node) => (
			<div key={node.path}>
				<div style={{ paddingLeft: 12 + depth * 14, color: "var(--accent)" }}>
					▾ {node.segment}
				</div>
				{renderFiles(host, node.files, depth + 1)}
				{renderNodes(host, node.children, depth + 1)}
			</div>
		));

	return (
		<div style={{ display: "flex", flex: 1, minHeight: 0 }}>
			<div
				style={{
					width: "55%",
					overflowY: "auto",
					borderRight: "1px solid var(--line)",
					padding: 8,
				}}
			>
				<button type="button" onClick={() => run(refresh())}>
					refresh
				</button>
				{sitemap === null ? (
					<p className="muted">loading…</p>
				) : sitemap.hosts.length === 0 ? (
					<p className="muted">no traffic captured yet</p>
				) : (
					sitemap.hosts.map((host) => (
						<div key={`${host.scheme}://${host.host}:${host.port}`}>
							<div style={{ color: "var(--accent)", marginTop: 8 }}>
								{host.scheme}://{host.host}
								{host.port === 80 || host.port === 443 ? "" : `:${host.port}`}
								<span className="muted"> ×{host.count}</span>
							</div>
							{renderFiles(host.host, host.files, 1)}
							{renderNodes(host.host, host.nodes, 1)}
						</div>
					))
				)}
			</div>

			<div style={{ flex: 1, overflowY: "auto", padding: 8 }}>
				{flows === null ? (
					<p className="muted">click a file to see its requests</p>
				) : flows.length === 0 ? (
					<p className="muted">no flows for this file</p>
				) : (
					<table style={{ width: "100%", borderCollapse: "collapse" }}>
						<thead>
							<tr className="muted">
								<th style={{ textAlign: "left" }}>id</th>
								<th style={{ textAlign: "left" }}>method</th>
								<th style={{ textAlign: "left" }}>status</th>
								<th style={{ textAlign: "left" }}>source</th>
								<th style={{ textAlign: "left" }}>when</th>
								<th style={{ textAlign: "left" }} />
							</tr>
						</thead>
						<tbody>
							{flows.map((flow) => (
								<tr key={flow.id}>
									<td>{flow.id}</td>
									<td style={{ color: "var(--method)" }}>{flow.method}</td>
									<td>{flow.status ?? flow.state}</td>
									<td className="muted">{flow.source}</td>
									<td className="muted">
										{new Date(flow.ts_ms).toLocaleTimeString()}
									</td>
									<td>
										<button
											type="button"
											onClick={() => sendToRepeater(flow.id)}
										>
											→ Repeater
										</button>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</div>
		</div>
	);
}
