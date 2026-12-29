import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BrowserTab } from "./BrowserTab";

// The CA cert export ships with the Browser tab (docs/ca.md). The click
// path is engine-tested (GET /v1/ca/cert in tests/ca-export.test.js); the
// download itself is a plain blob anchor, so a static render of the button
// is the UI contract here.
describe("BrowserTab", () => {
	it("offers the CA cert export", () => {
		const html = renderToStaticMarkup(
			<BrowserTab run={() => {}} version={0} />,
		);
		expect(html).toContain("Export CA cert");
	});
});
