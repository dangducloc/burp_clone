// Chat types (M8 read-only, M11 write-capable).

export interface ChatSession {
	id: number;
	created_ms: number;
	title: string;
	/** M11: "write" unlocks the send_request tool for this session. */
	mode: "readonly" | "write";
	/** Approved sends so far (counts against write_limit). */
	write_used: number;
	/** Max approved sends per session (engine-enforced budget). */
	write_limit: number;
	agent_id: number | null;
}

/** What a confirmation card shows: the exact bytes about to be sent. */
export interface ChatConfirmationPreview {
	requestLine: string;
	host: string;
	scheme: string;
	port: number | undefined;
	head: string;
}

export interface ChatConfirmation {
	id: string;
	hash: string;
	preview: ChatConfirmationPreview;
}

export interface ChatToolCall {
	id: string;
	name: string;
	input: unknown;
	bytes: number;
}

export interface ChatUsage {
	promptTokens: number;
	completionTokens: number;
}

export interface ChatMessage {
	id: number;
	ts_ms: number;
	role: "user" | "assistant";
	content: string;
	tool_calls: ChatToolCall[];
	usage: ChatUsage | null;
	pinned_flow_ids: number[];
}

export interface ChatProviderInfo {
	configured: boolean;
	id?: string;
	model?: string;
}

/** One SSE frame of a chat run (mirrors the engine's ChatEvent). */
export type ChatStreamEvent =
	| { type: "start"; userMessageId: number }
	| { type: "round"; round: number }
	| { type: "delta"; text: string }
	| { type: "tool-call"; id: string; name: string; input: unknown }
	| { type: "tool-result"; id: string; name: string; bytes: number }
	| {
			type: "confirmation-request";
			id: string;
			toolCallId: string;
			hash: string;
			preview: ChatConfirmationPreview;
	  }
	| {
			type: "done";
			messageId: number;
			usage: ChatUsage;
			toolCalls: ChatToolCall[];
			rounds: number;
	  }
	| { type: "error"; code?: string; message: string };
