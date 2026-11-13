// Chat SSE streaming (extracted from api.ts so it stays under the 400-line
// rule): post one message and consume the Server-Sent Events stream, calling
// `onEvent` per frame. Resolves when the stream ends (done / error / close).
import { explain } from "./http";
import type { ChatStreamEvent } from "./types";

export async function streamChatMessage(
	sessionId: number,
	content: string,
	pinnedFlowIds: number[],
	onEvent: (event: ChatStreamEvent) => void,
	signal?: AbortSignal,
): Promise<void> {
	const res = await fetch(`/v1/chat/sessions/${sessionId}/messages`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			content,
			...(pinnedFlowIds.length > 0 ? { pinned_flow_ids: pinnedFlowIds } : {}),
		}),
		signal,
	});
	if (!res.ok) {
		const reason = await explain(res);
		throw new Error(
			`chat -> ${res.status}${reason === "" ? "" : ` ${reason}`}`,
		);
	}
	const reader = res.body?.getReader();
	if (reader === undefined) throw new Error("chat: empty stream body");
	const decoder = new TextDecoder();
	let buffer = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let sep = buffer.indexOf("\n\n");
		while (sep !== -1) {
			const block = buffer.slice(0, sep);
			buffer = buffer.slice(sep + 2);
			const event = parseSseBlock(block);
			if (event !== null) onEvent(event);
			sep = buffer.indexOf("\n\n");
		}
	}
}

/** Parses one `event: <name>\ndata: <json>` block into a ChatStreamEvent. */
function parseSseBlock(block: string): ChatStreamEvent | null {
	const lines = block.split("\n");
	const event = lines.find((l) => l.startsWith("event: "))?.slice(7) ?? "";
	const data = lines.find((l) => l.startsWith("data: "))?.slice(6) ?? "";
	if (event === "" || data === "") return null;
	try {
		const parsed = JSON.parse(data) as { type?: string };
		return { ...parsed, type: event } as unknown as ChatStreamEvent;
	} catch {
		return null;
	}
}
