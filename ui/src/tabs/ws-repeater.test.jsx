import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WsFrameRow, WsRepeaterTab, WsSessionRow } from "./WsRepeaterTab";

const session = {
	id: 3,
	flow_id: 42,
	scheme: "ws",
	host: "ws.lab.local",
	port: 8080,
	path: "/chat",
	state: "open",
	frames: 7,
	opened_at_ms: 1,
};

describe("WS Repeater UI", () => {
	it("renders a live session row with target, state and flow link", () => {
		const html = renderToStaticMarkup(
			<WsSessionRow session={session} selected={true} onPick={() => {}} />,
		);
		expect(html).toContain("#3");
		expect(html).toContain("ws://ws.lab.local:8080/chat");
		expect(html).toContain("open");
		expect(html).toContain("flow #42");
		expect(html).toContain("7 frames");
		expect(html).toContain("is-open");
	});

	it("renders frame rows with direction, opcode, size and text preview", () => {
		const html = renderToStaticMarkup(
			<WsFrameRow
				message={{
					id: 9,
					direction: "client_to_server",
					opcode: 1,
					opcode_name: "text",
					size: 5,
					note: null,
					disposition: "forwarded",
					via: null,
					ts_ms: 1,
					payload_b64: "aGVsbG8=",
					text: "hello",
				}}
			/>,
		);
		expect(html).toContain("ws-dir up");
		expect(html).toContain("text");
		expect(html).toContain("5B");
		expect(html).toContain("hello");
		const binary = renderToStaticMarkup(
			<WsFrameRow
				message={{
					id: 10,
					direction: "server_to_client",
					opcode: 2,
					opcode_name: "binary",
					size: 128,
					note: null,
					disposition: "forwarded",
					via: null,
					ts_ms: 1,
					payload_b64: "",
					text: null,
				}}
			/>,
		);
		expect(binary).toContain("ws-dir down");
		expect(binary).toContain("[binary 128B]");
	});

	it("renders the connect form, composer and the plain-session note", () => {
		const html = renderToStaticMarkup(
			<WsRepeaterTab version={0} pick={null} run={() => {}} />,
		);
		expect(html).toContain("Connect");
		expect(html).toContain("Sessions");
		expect(html).toContain("no live sessions");
		expect(html).toContain("plain"); // extension offers are stripped
		expect(html).toContain("Frames");
	});
});
