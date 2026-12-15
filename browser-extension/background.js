// The service worker: batches sink reports to the engine and offers
// "send this page to Repeater".
//
// The engine URL is configurable (options page) because the API port is:
// `bc serve --api-port`. Everything is best-effort — a page must work exactly
// the same when the engine is not running.

const DEFAULT_ENGINE = "http://127.0.0.1:8081";
const FLUSH_MS = 2000;
const MAX_BATCH = 25;
const MAX_QUEUE = 500;

/** @type {Array<Record<string, unknown>>} */
let queue = [];
let flushTimer = null;

/**
 * `config.json` is written by the launcher into its own copy of this
 * extension, so the bridge talks to the engine it was launched for without
 * anyone having to set a port by hand. Precedence: an explicit choice in the
 * options page (chrome.storage) wins, then the launcher's config, then the
 * default.
 *
 * It is read with `fetch` rather than `import()`: a service worker may not use
 * dynamic import at all ("import() is disallowed on ServiceWorkerGlobalScope
 * by the HTML specification") — learned the hard way, from the worker's own
 * error.
 * @returns {Promise<{ engineUrl: string, credential: string }>}
 */
async function engineConfig() {
	try {
		const stored = await chrome.storage.local.get({
			engineUrl: null,
			credential: "",
		});
		if (stored.engineUrl !== null && String(stored.engineUrl).trim() !== "") {
			// URL and credential are one setting: never combine a custom URL with
			// the launcher's credential for a different engine.
			return {
				engineUrl: String(stored.engineUrl).replace(/\/+$/, ""),
				credential: String(stored.credential ?? ""),
			};
		}
	} catch {
		// storage unavailable (should not happen): fall through to the config
	}
	try {
		const res = await fetch(chrome.runtime.getURL("config.json"));
		if (res.ok) {
			const injected = await res.json();
			if (
				typeof injected.engineUrl === "string" &&
				injected.engineUrl.trim() !== ""
			) {
				return {
					engineUrl: injected.engineUrl.replace(/\/+$/, ""),
					credential: String(injected.credential ?? ""),
				};
			}
		}
	} catch {
		// the source directory has no config.json: launched by hand
	}
	return { engineUrl: DEFAULT_ENGINE, credential: "" };
}

/** Authenticated, cookie-free engine request. Extension pages never use the UI cookie. */
async function engineFetch(path, init = {}) {
	const config = await engineConfig();
	const headers = {
		...(init.headers ?? {}),
		...(config.credential === ""
			? {}
			: { authorization: `Bearer ${config.credential}` }),
	};
	return fetch(`${config.engineUrl}${path}`, {
		...init,
		headers,
		credentials: "omit",
	});
}

/** @param {string} text */
async function badge(text) {
	try {
		await chrome.action.setBadgeText({ text });
		await chrome.action.setBadgeBackgroundColor({ color: "#c0392b" });
	} catch {
		// no action API (rare); the popup still shows the state
	}
}

async function flush() {
	flushTimer = null;
	if (queue.length === 0) return;
	const batch = queue.slice(0, MAX_BATCH);
	const rest = queue.slice(MAX_BATCH);
	try {
		const res = await engineFetch("/v1/browser/dom-sinks", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ events: batch }),
		});
		if (!res.ok) throw new Error(`engine said ${res.status}`);
		queue = rest;
		await chrome.storage.local.set({
			lastSinkAt: batch.at(-1)?.ts ?? Date.now(),
			sinkCount: (await sinkCount()) + batch.length,
		});
		await badge(queue.length === 0 ? "" : String(queue.length));
	} catch {
		// engine down: keep the batch queued (up to a cap) and try again later
		queue = queue.slice(-MAX_QUEUE);
		await badge(String(queue.length));
		await chrome.storage.local.set({ lastError: "engine unreachable" });
	}
}

// Startup probe: proves the worker can reach the engine (it shows up as a
// harmless GET through the proxy) and warms the connection for the first
// batch. Failures are expected when no engine is running.
void (async () => {
	try {
		await engineFetch("/v1/browser/dom-sinks?limit=1");
	} catch {
		// no engine yet; the batch queue will retry
	}
})();

/** @returns {Promise<number>} */
async function sinkCount() {
	const stored = await chrome.storage.local.get({ sinkCount: 0 });
	return Number(stored.sinkCount ?? 0);
}

function schedule() {
	if (flushTimer !== null) return;
	flushTimer = setTimeout(flush, FLUSH_MS);
}

/** One listener for all three message kinds — see the note at the bottom. */
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
	if (message?.type === "sink" && typeof message.event === "object") {
		queue.push(message.event);
		if (queue.length >= MAX_BATCH) {
			void flush();
		} else {
			schedule();
		}
		return false;
	}
	if (message?.type === "send-to-repeater") {
		void sendToRepeater(String(message.url ?? "")).then(
			(text) => respond({ ok: true, text }),
			(err) => respond({ ok: false, text: String(err.message ?? err) }),
		);
		return true; // keep the channel open for the async answer
	}
	if (message?.type === "status") {
		void (async () => {
			let reachable = false;
			try {
				const res = await engineFetch("/v1/flows?limit=1");
				reachable = res.ok;
			} catch {
				reachable = false;
			}
			respond({
				engineUrl: (await engineConfig()).engineUrl,
				queued: queue.length,
				sinks: await sinkCount(),
				reachable,
			});
		})();
		return true;
	}
	return false;
});

/** @param {string} url @returns {Promise<string>} */
async function sendToRepeater(url) {
	const res = await engineFetch("/v1/browser/send-to-repeater", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ url }),
	});
	const body = await res.json().catch(() => ({}));
	if (!res.ok) {
		throw new Error(body.message ?? body.error ?? `engine said ${res.status}`);
	}
	return `flow #${body.flow_id} is open in Repeater`;
}

chrome.runtime.onInstalled.addListener(() => {
	chrome.contextMenus.create({
		id: "bc-send-to-repeater",
		title: "burpclone: send this page to Repeater",
		contexts: ["page", "link", "frame"],
	});
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
	if (info.menuItemId !== "bc-send-to-repeater") return;
	const url = info.linkUrl ?? info.frameUrl ?? tab?.url ?? "";
	void sendToRepeater(url).catch(async (err) => {
		await chrome.storage.local.set({ lastError: String(err.message ?? err) });
		await badge("!");
	});
});
