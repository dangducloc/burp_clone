// The Repeater tab id rules: a flow-seeded tab IS its flow (one flow = one
// tab, /repeater/<flowId> names it), and flow-less tabs count through the
// negatives so the two id spaces never collide.
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyImport, loadState, newTab, tabFromImport } from "./repeaterTabs";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("repeater tab ids", () => {
	it("hands flow-less tabs unique negative local ids", () => {
		const a = newTab();
		const b = newTab();
		expect(a.id).toBeLessThan(0);
		expect(b.id).toBeLessThan(a.id); // counts down — never meets a flow id
		expect(b.name).not.toBe(a.name);
	});

	it("makes a flow-seeded tab's id the flow id", () => {
		const tab = tabFromImport({
			text: "GET /a HTTP/1.1\r\nHost: app.lab.local\r\n\r\n",
			seq: 1,
			flowId: 42,
		});
		expect(tab.id).toBe(42);
	});

	it("falls back to a local id when the flow id is taken", () => {
		const open = newTab();
		const tab = tabFromImport(
			{
				text: "GET /a HTTP/1.1\r\nHost: app.lab.local\r\n\r\n",
				seq: 1,
				flowId: open.id,
			},
			[open.id],
		);
		expect(tab.id).not.toBe(open.id);
		expect(tab.id).toBeLessThan(0);
	});

	it("focuses the existing tab when a flow is re-imported", () => {
		const first = applyImport([newTab()], {
			text: "GET /a HTTP/1.1\r\nHost: app.lab.local\r\n\r\n",
			seq: 1,
			flowId: 7,
		});
		const again = applyImport(first.tabs, {
			text: "GET /a HTTP/1.1\r\nHost: app.lab.local\r\n\r\n",
			seq: 2,
			flowId: 7,
		});
		expect(again.focusId).toBe(first.focusId);
		expect(again.tabs).toHaveLength(first.tabs.length); // no duplicate tab
	});

	it("opens a new tab for a flow-less import", () => {
		const result = applyImport([], {
			text: "GET /a HTTP/1.1\r\nHost: app.lab.local\r\n\r\n",
			seq: 1,
		});
		expect(result.tabs).toHaveLength(1);
		expect(result.focusId).toBe(result.tabs[0].id);
		expect(result.tabs[0].id).toBeLessThan(0);
	});

	it("keeps restored counters unique after a reload", () => {
		vi.stubGlobal("localStorage", {
			getItem: () =>
				JSON.stringify({
					tabs: [
						{ id: 42, name: "#42 GET /a" },
						{ id: -5, name: "Tab 9" },
					],
					activeId: 42,
				}),
			setItem: () => {},
		});
		const state = loadState();
		const fresh = newTab();
		expect(fresh.id).toBeLessThan(-5); // below every restored local id
		expect(Number(/^Tab (\d+)$/.exec(fresh.name)?.[1])).toBeGreaterThan(9);
		expect(state.tabs.map((t) => t.id)).toEqual([42, -5]); // ids survive
	});
});
