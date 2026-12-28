// The Repeater method chip becomes the method-mutator menu when editable;
// read-only hop view keeps a static badge and never offers the menu.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MethodMenu } from "./MethodMenu";

const noop = () => {};

describe("MethodMenu", () => {
	it("renders the editable method chip as a menu trigger", () => {
		const html = renderToStaticMarkup(
			<MethodMenu
				method="GET"
				editable
				reqText="GET /api/items HTTP/1.1\r\nHost: app.lab.local\r\n\r\n"
				onChange={noop}
			/>,
		);
		expect(html).toContain("rep-method-btn");
		expect(html).toContain('aria-haspopup="menu"');
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain("HTTP method GET");
		expect(html).toContain("move query params into the body");
		expect(html).toContain("adjust body headers");
		expect(html).not.toContain("menuitem"); // closed until clicked
	});

	it("renders a static badge for read-only hop requests", () => {
		const html = renderToStaticMarkup(
			<MethodMenu
				method="POST"
				editable={false}
				reqText="POST /login HTTP/1.1\r\nHost: app.lab.local\r\n\r\n"
				onChange={noop}
			/>,
		);
		expect(html).toBe('<span class="rep-method">POST</span>');
	});
});
