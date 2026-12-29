import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InterceptRow, InterceptTab } from "./InterceptTab";
import { RulesTab } from "./RulesTab";

describe("WS intercept UI", () => {
	it("renders a held WS message row with direction, opcode, flow and size", () => {
		const html = renderToStaticMarkup(
			<InterceptRow
				item={{
					id: 7,
					kind: "ws_message",
					meta: {
						host: "ws.lab.local",
						target: "/chat",
						direction: "server_to_client",
						opcode_name: "text",
						flow_id: 42,
					},
					length: 12,
					ts: 1,
				}}
				selected={true}
				onOpen={() => {}}
			/>,
		);
		expect(html).toContain("ws&lt;");
		expect(html).toContain("ws.lab.local/chat text");
		expect(html).toContain("flow #42");
		expect(html).toContain("12B");
		expect(html).toContain("var(--sel-bg)");
	});

	it("shows a separate WS intercept toggle and honest note", () => {
		const html = renderToStaticMarkup(
			<InterceptTab version={0} run={() => {}} />,
		);
		expect(html).toContain("WS intercept off");
		expect(html).toContain("Enable WS");
		expect(html).toContain("auto-forward after 30s");
		expect(html).toContain("control frames");
	});

	it("offers both WS targets in the Match & Replace editor", () => {
		const html = renderToStaticMarkup(<RulesTab run={() => {}} />);
		expect(html).toContain('value="ws_client_to_server"');
		expect(html).toContain('value="ws_server_to_client"');
	});
});
