import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../agent/prompts/index.js";
import { runGetEndpointContext } from "../engine/chat/context.js";
import { BlobStore } from "../engine/store/blobs.js";
import {
	createFlow,
	finishFlow,
	openDb,
	recordFlowText,
} from "../engine/store/repo.js";

/**
 * Seeds one complete flow and returns its id.
 * @param {import("better-sqlite3").Database} db
 * @param {{
 *   method?: string,
 *   target?: string,
 *   reqHead?: Buffer,
 *   reqBody?: Buffer,
 *   resHead?: Buffer,
 *   resBody?: Buffer,
 *   resContentType?: string,
 * }} [opts]
 * @returns {number}
 */
function seedFlow(db, opts = {}) {
	const method = opts.method ?? "GET";
	const target = opts.target ?? "/login.jsp";
	const reqHead =
		opts.reqHead ??
		Buffer.from(
			`GET ${target} HTTP/1.1\r\nHost: localhost:3000\r\n\r\n`,
			"latin1",
		);
	const reqBody = opts.reqBody ?? Buffer.alloc(0);
	const resBody = opts.resBody ?? Buffer.from("<html>ok</html>", "latin1");
	const resHead =
		opts.resHead ??
		Buffer.from("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n", "latin1");
	const id = createFlow(db, {
		source: "proxy",
		scheme: "http",
		host: "localhost",
		port: 3000,
		method,
		target,
		reqHead,
		reqBody: {
			inline: reqBody.length === 0 ? null : reqBody,
			ref: null,
			len: reqBody.length,
			seen: null,
			truncated: 0,
		},
		inScope: true,
	});
	finishFlow(db, id, {
		status: 200,
		resHead,
		resBody: {
			inline: resBody,
			ref: null,
			len: resBody.length,
			seen: null,
			truncated: 0,
		},
		resContentType: opts.resContentType ?? "text/html",
	});
	recordFlowText(db, id, {
		host: "localhost",
		target,
		reqHeaders: "Host: localhost:3000",
		resHeaders: "Content-Type: text/html",
		reqBody: reqBody.length === 0 ? null : reqBody.toString("latin1"),
		resBody: resBody.toString("latin1"),
	});
	return id;
}

/** @returns {{ ctx: any, db: import("better-sqlite3").Database }} */
function makeCtx() {
	const dir = mkdtempSync(join(tmpdir(), "chat-context-"));
	const db = openDb(join(dir, "test.sqlite"));
	return { ctx: { db, blobStore: new BlobStore(join(dir, "blobs")) }, db };
}

describe("get_endpoint_context executor", () => {
	it("extracts the form method, action and submitted field names", () => {
		const { ctx } = makeCtx();
		const id = seedFlow(ctx.db, {
			target: "/login.jsp",
			resBody: Buffer.from(
				`<html><body>
					<form action="doLogin" method="post">
						<input name="uid" value="">
						<input type="password" name="passw">
						<input type="submit" name="btnSubmit" value="Login">
					</form>
				</body></html>`,
				"latin1",
			),
		});
		const out = JSON.parse(runGetEndpointContext(ctx, { flow_id: id }));
		expect(out.forms).toHaveLength(1);
		expect(out.forms[0]).toMatchObject({
			index: 0,
			method: "POST",
			action: "doLogin",
			resolved_action: "http://localhost:3000/doLogin",
			enctype: "application/x-www-form-urlencoded",
		});
		expect(out.forms[0].fields.map((/** @type {any} */ f) => f.name)).toEqual([
			"uid",
			"passw",
			"btnSubmit",
		]);
		// Captured/default values stay out of model context; the engine reads
		// them from the flow when it materializes the probe.
		expect(JSON.stringify(out)).not.toContain("default_value");
	});

	it("summarizes request insertion points without leaking their values", () => {
		const { ctx } = makeCtx();
		const body = Buffer.from("uid=admin-secret&passw=wrong", "latin1");
		const id = seedFlow(ctx.db, {
			method: "POST",
			target: "/doLogin",
			reqHead: Buffer.from(
				"POST /doLogin HTTP/1.1\r\nHost: localhost:3000\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\n",
				"latin1",
			),
			reqBody: body,
			resBody: Buffer.from("redirect", "latin1"),
			resContentType: "text/plain",
		});
		const out = JSON.parse(runGetEndpointContext(ctx, { flow_id: id }));
		expect(out.request.points.map((/** @type {any} */ p) => p.id)).toEqual([
			"body.uid",
			"body.passw",
		]);
		expect(JSON.stringify(out)).not.toContain("admin-secret");
		expect(out.probe.point_hint).toContain("set_point");
	});

	it("answers with a JSON error for unknown flow ids", () => {
		const { ctx } = makeCtx();
		const out = JSON.parse(runGetEndpointContext(ctx, { flow_id: 999 }));
		expect(out.error).toContain("no flow with id 999");
	});
});

describe("active write prompt", () => {
	it("keeps the read-only prompt unchanged but guides write-mode probing", () => {
		const readonly = buildSystemPrompt({ tools: [] });
		const write = buildSystemPrompt({ tools: [], writeMode: true });
		expect(readonly).not.toContain("active probes");
		expect(write).toContain("active probes");
		expect(write).toContain("get_endpoint_context");
		expect(write).toContain("mode='flow_baseline'");
		expect(write).toContain("never a synthetic GET flow");
	});
});
