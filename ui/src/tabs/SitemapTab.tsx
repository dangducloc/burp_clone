import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import type {
	FlowSummary,
	Sitemap,
	SitemapFile,
	SitemapNode,
} from "../lib/types";

interface Props {
	/** Surfaces async failures to the app-wide error banner. */
	run: (p: Promise<unknown>) => void;
	/** Opens the flow in a new Repeater tab (wired by App). */
	sendToRepeater: (flowId: number) => void;
	/** Fills the next Comparer slot (wired by App). */
	addToComparer: (flowId: number) => void;
	/** Bumped on every live flow event — refreshes the tree. */
	version: number;
}

/** The HTTP-class color for a status code (same vocabulary as History). */
function statusColor(status: number): string {
	if (status < 300) return "var(--st-ok)";
	if (status < 400) return "var(--st-redir)";
	if (status < 500) return "var(--st-warn)";
	return "var(--st-err)";
}

/** Every file under a node (its own plus all descendants). */
function collectFiles(
	node: SitemapNode,
	out: SitemapFile[] = [],
): SitemapFile[] {
	out.push(...node.files);
	for (const child of node.children) collectFiles(child, out);
	return out;
}

function countRequests(files: SitemapFile[]): number {
	return files.reduce((n, f) => n + f.count, 0);
}

/**
 * Sitemap (M10), Burp-style: a collapsible tree over the captured flows —
 * a view over History, not a second copy of it. Folders carry aggregate
 * request counts, files carry method / params / status chips, the filter
 * box narrows the tree as you type, and a file click lists its flows with
 * Send to Repeater / Add to Comparer handoffs.
 */
export function SitemapTab({
	run,
	sendToRepeater,
	addToComparer,
	version,
}: Props) {
	const [sitemap, setSitemap] = useState<Sitemap | null>(null);
	const [flows, setFlows] = useState<FlowSummary[] | null>(null);
	const [selected, setSelected] = useState<string | null>(null);
	// collapsed folder ids; everything starts expanded like Burp
	const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
	const [filter, setFilter] = useState("");
	const [inScopeOnly, setInScopeOnly] = useState(false);

	const refresh = useCallback(async () => {
		setSitemap(await api.sitemap(inScopeOnly ? { in_scope: true } : undefined));
	}, [inScopeOnly]);

	// version bumps on live flow events — biome sees it unused here, but it
	// is the refresh trigger
	// biome-ignore lint/correctness/useExhaustiveDependencies: version is the refresh signal
	useEffect(() => {
		run(refresh());
	}, [refresh, run, version]);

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

	const toggle = useCallback((id: string) => {
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}, []);

	/** The filter narrows the tree: a file survives if its target contains
	 * the text; folders survive when they still hold a surviving file. */
	const matches = useCallback(
		(file: SitemapFile) =>
			filter === "" ||
			`${file.path}?${file.query}`.toLowerCase().includes(filter),
		[filter],
	);
	const nodeVisible = useCallback(
		(node: SitemapNode): boolean =>
			collectFiles(node).some(matches) || node.children.some(nodeVisible),
		[matches],
	);

	const fileCount = useMemo(
		() => sitemap?.hosts.reduce((n, h) => n + h.files.length, 0) ?? 0,
		[sitemap],
	);

	const renderFile = (
		host: string,
		file: SitemapFile,
		depth: number,
	): React.ReactNode => {
		if (!matches(file)) return null;
		const id = `${host}${file.target} ${file.method}`;
		return (
			<button
				type="button"
				key={id}
				className={
					selected === `${host}${file.target}`
						? "tree-row is-selected"
						: "tree-row"
				}
				style={{ paddingLeft: 8 + depth * 16 }}
				onClick={() => showFlows(host, file)}
				title={`${file.method} ${file.target} — ${file.count} request(s), ${file.statuses.join(", ")}`}
			>
				<span className="tree-method">{file.method}</span>
				<span className="tree-name">{file.path.split("/").pop() || "/"}</span>
				{file.query !== "" && <span className="tree-meta">?{file.query}</span>}
				{file.params.length > 0 && (
					<span className="badge in" title={file.params.join(", ")}>
						{file.params.length}p
					</span>
				)}
				<span className="tree-meta">×{file.count}</span>
				<span className="tree-statuses">
					{file.statuses.map((s) => (
						<span
							key={s}
							className="tree-status"
							style={{ color: statusColor(s) }}
						>
							{s}
						</span>
					))}
				</span>
			</button>
		);
	};

	const renderNode = (
		host: string,
		node: SitemapNode,
		depth: number,
	): React.ReactNode => {
		if (filter !== "" && !nodeVisible(node)) return null;
		const id = `${host}:${node.path}`;
		const isCollapsed = collapsed.has(id);
		const files = node.files.filter(matches);
		const childCount = countRequests(collectFiles(node));
		return (
			<div key={id}>
				<button
					type="button"
					className="tree-row tree-folder"
					style={{ paddingLeft: 8 + depth * 16 }}
					onClick={() => toggle(id)}
					aria-expanded={!isCollapsed}
				>
					<span className="tree-chev" aria-hidden="true">
						{isCollapsed ? "▸" : "▾"}
					</span>
					<span className="tree-name">{node.segment}/</span>
					<span className="tree-meta">×{childCount}</span>
				</button>
				{!isCollapsed && (
					<>
						{files.map((file) => renderFile(host, file, depth + 1))}
						{node.children.map((child) => renderNode(host, child, depth + 1))}
					</>
				)}
			</div>
		);
	};

	return (
		<div className="sitemap">
			<div className="sitemap-tree">
				<div className="sitemap-controls">
					<input
						className="search"
						placeholder="filter path…"
						value={filter}
						onChange={(e) => setFilter(e.target.value.toLowerCase())}
					/>
					<label className="muted sitemap-check">
						<input
							type="checkbox"
							checked={inScopeOnly}
							onChange={(e) => setInScopeOnly(e.target.checked)}
						/>
						in scope only
					</label>
					<span className="tree-meta" style={{ marginLeft: "auto" }}>
						{fileCount} files · {sitemap?.flows ?? 0} flows
					</span>
				</div>
				<div className="sitemap-scroll">
					{sitemap === null ? (
						<p className="muted" style={{ padding: 8 }}>
							loading…
						</p>
					) : sitemap.hosts.length === 0 ? (
						<p className="muted" style={{ padding: 8 }}>
							no traffic captured yet
						</p>
					) : (
						sitemap.hosts.map((host) => {
							const id = `${host.host}:${host.port}`;
							const isCollapsed = collapsed.has(id);
							const visibleFiles = host.files.filter(matches);
							const visibleChildren =
								filter === "" ? host.nodes : host.nodes.filter(nodeVisible);
							if (
								filter !== "" &&
								visibleFiles.length === 0 &&
								visibleChildren.length === 0
							)
								return null;
							return (
								<div key={id}>
									<button
										type="button"
										className="tree-row tree-host"
										onClick={() => toggle(id)}
										aria-expanded={!isCollapsed}
									>
										<span className="tree-chev" aria-hidden="true">
											{isCollapsed ? "▸" : "▾"}
										</span>
										<span
											className="tree-scheme"
											style={{
												color:
													host.scheme === "https"
														? "var(--scheme-https)"
														: "var(--scheme-http)",
											}}
										>
											{host.scheme}://
										</span>
										<span className="tree-name">
											{host.host}
											{host.port === 80 || host.port === 443
												? ""
												: `:${host.port}`}
										</span>
										<span className="tree-meta">×{host.count}</span>
									</button>
									{!isCollapsed && (
										<>
											{visibleFiles.map((file) =>
												renderFile(host.host, file, 1),
											)}
											{visibleChildren.map((node) =>
												renderNode(host.host, node, 1),
											)}
										</>
									)}
								</div>
							);
						})
					)}
				</div>
			</div>

			<div className="sitemap-detail">
				{flows === null ? (
					<p className="muted" style={{ padding: 8 }}>
						click a file to see its requests
					</p>
				) : flows.length === 0 ? (
					<p className="muted" style={{ padding: 8 }}>
						no flows for this file
					</p>
				) : (
					<table className="sitemap-table">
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
									<td
										style={
											flow.status === null
												? undefined
												: { color: statusColor(flow.status) }
										}
									>
										{flow.status ?? flow.state}
									</td>
									<td className="muted">{flow.source}</td>
									<td className="muted">
										{new Date(flow.ts_ms).toLocaleTimeString()}
									</td>
									<td>
										<span className="detail-actions">
											<button
												type="button"
												onClick={() => sendToRepeater(flow.id)}
												title="send this request to Repeater"
											>
												→ Repeater
											</button>
											<button
												type="button"
												onClick={() => addToComparer(flow.id)}
												title="add this request to Comparer"
											>
												+ Comparer
											</button>
										</span>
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
