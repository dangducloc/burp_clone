// Message rendering for the Chat tab: tool-call chips and the assistant
// turn (markdown, sitemap cards, usage). Extracted from ChatTab.tsx —
// thread state stays there; this module only renders what a message is.
import {
	parseSitemapFromMarkdown,
	SitemapCard,
} from "../../components/ChatSitemap";
import { Markdown } from "../../components/Markdown";
import { Icon } from "../../lib/icons";
import type { ChatMessage, ChatToolCall } from "../../lib/types";

/** "15701" reads better as "15.7 KB" (decimal, like the status bar). */
function fmtBytes(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1)} KB` : `${n} B`;
}

/**
 * One chip per tool call, above the assistant text that used it. The pill
 * expands to the tool's input JSON — raw tool OUTPUT is not persisted
 * engine-side (only byte counts), so the panel shows what the model asked
 * for; get_sitemap data is visualized by the sitemap card in the answer.
 * `variant="failed"` marks every chip with a red ✕ (the turn died mid-flight).
 */
export function ToolChipList({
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
export function AssistantMessage({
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
