// `bc serve` — proxy + REST/WS API in one process (extracted from bc.js).
import { generateApiAuth } from "../../api/auth.js";
import { createApiApp } from "../../api/rest.js";
import { writeApiRuntimeState } from "../../api/runtime.js";
import {
	CdpBrowserSession,
	connectCdp,
	waitForDevtoolsUrl,
} from "../../browser/cdp.js";
import {
	computeSpkiPin,
	ensureChromeExecutable,
	launchBrowser,
	pickFreePort,
} from "../../browser/launcher.js";
import { createBrowserRecorder } from "../../browser/recorder.js";
import { discoverSpa } from "../../discovery/spa.js";
import { HookRegistry } from "../../pipeline/hooks.js";
import { InterceptQueue } from "../../pipeline/intercept.js";
import { startProxyListener } from "../../proxy/listener.js";
import { loadOrCreateCa } from "../../proxy/tls/ca.js";
import { BatchWriter } from "../../store/batch_writer.js";
import { BlobStore } from "../../store/blobs.js";
import { checkpointWal, optimizeSearchIndex } from "../../store/maintenance.js";
import { openDb } from "../../store/repo.js";
import { IntruderManager } from "../../tools/intruder/manager.js";
import { MacroManager } from "../../tools/macro/manager.js";
import { OastManager } from "../../tools/oast/manager.js";
import { startOastServer } from "../../tools/oast/server.js";
import { WsRepeaterManager } from "../../tools/ws_repeater/manager.js";
import {
	blobDirFor,
	flagValue,
	openUi,
	prepareExtensionDir,
	tempDirFor,
} from "../cli.js";
import { installShutdownHandlers } from "../shutdown.js";

/** How often the write-ahead log is folded back into the database file. */
const CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Starts the proxy + API pair shared by `bc serve` and the UI.
 * @param {string[]} argv
 */
export async function serve(argv) {
	const proxyPort = Number(flagValue(argv, "--proxy-port") ?? 8080);
	const apiPort = Number(flagValue(argv, "--api-port") ?? 8081);
	const dbPath = flagValue(argv, "--db") ?? "data/proxy.sqlite";
	// the packaged bundle ships a built UI and serves it from the API port;
	// in development Vite serves it instead and this stays unset
	const uiDir = flagValue(argv, "--ui-dir");
	const shouldOpenUi = argv.includes("--open-ui");
	// the engine-managed extension bundle directory (Phase 4.1)
	const extensionsDir =
		flagValue(argv, "--extensions-dir") ?? "data/extensions";
	const auth = generateApiAuth();
	// the OAST listener: where a target's out-of-band callbacks land
	const oastPort = Number(flagValue(argv, "--oast-port") ?? 8085);
	const oastHost = flagValue(argv, "--oast-host") ?? "127.0.0.1";
	const oastBaseUrl =
		flagValue(argv, "--oast-base-url") ?? process.env.BC_OAST_BASE_URL;
	// --ws-no-deflate (Phase 5): the operator opt-in that strips
	// Sec-WebSocket-Extensions from forwarded upgrades so frames stay mutable
	const wsNoDeflate = argv.includes("--ws-no-deflate");

	const ca = await loadOrCreateCa("data/ca");
	const db = openDb(dbPath);
	const blobStore = new BlobStore(blobDirFor(dbPath));
	// the writer is created here so the shutdown path can flush it even if
	// the proxy never got as far as starting
	const writer = new BatchWriter(db);
	const intercept = new InterceptQueue();
	const hooks = new HookRegistry({ db });
	// the macro engine is shared: Repeater/Macro routes resolve through it and
	// the Intruder refreshes its tokens before every request (Stage 0.7)
	const macroManager = new MacroManager({ db, blobStore, hooks });
	// the WS Repeater (Stage 5.3): shares the proxy's batch writer so session
	// frames persist through the same queue
	const wsRepeater = new WsRepeaterManager({ db, blobStore, writer });
	const intruder = new IntruderManager({
		db,
		blobStore,
		payloadDir: "data/payloads",
		hooks,
		macros: macroManager,
	});
	// the OAST listener is its own server: a target has to reach it directly,
	// so it gets its own port (and optionally its own public base URL)
	const oast = new OastManager({
		db,
		port: oastPort,
		host: oastHost,
		...(oastBaseUrl === undefined ? {} : { baseUrl: oastBaseUrl }),
	});
	let oastHandle = null;
	try {
		oastHandle = await startOastServer({
			manager: oast,
			port: oastPort,
			host: oastHost,
		});
		oast.setPort(oastHandle.port);
	} catch (err) {
		// a busy port should not stop the proxy: OAST is opt-in evidence
		console.log(
			`oast     : disabled (${err instanceof Error ? err.message : String(err)})`,
		);
	}
	const proxy = await startProxyListener({
		port: proxyPort,
		db,
		ca,
		blobStore,
		intercept,
		hooks,
		batchWriter: writer,
		wsNoDeflate,
	});

	const spkiPin = computeSpkiPin(ca.certPem);
	/** @type {import("../../browser/recorder.js").BrowserRecorder | null} */
	let activeBrowser = null;
	const api = createApiApp({
		db,
		auth,
		blobStore,
		tempDir: tempDirFor(dbPath),
		extensionsDir,
		intercept,
		hooks,
		intruder,
		macros: macroManager,
		oast,
		wsRepeater,
		browser: {
			open: async (openUrl) => {
				// only browser launches need the per-port bridge copy: preparing it at
				// serve startup littered data/extension-<port> for every eval run
				const extensionDir = prepareExtensionDir(apiPort, auth.credential);
				const { executablePath } = await ensureChromeExecutable({
					cacheDir: "data/browsers",
				});
				const debugPort = await pickFreePort();
				const launched = launchBrowser({
					executablePath,
					spkiPin,
					proxy: { host: "127.0.0.1", port: proxy.port },
					url: openUrl,
					debugPort,
					extensionDir,
				});
				void launched.done.then(async () => {
					const current = activeBrowser;
					activeBrowser = null;
					await current?.close();
				});
				try {
					activeBrowser = await createBrowserRecorder({
						db,
						debugPort,
					});
				} catch {
					activeBrowser = null; // proxy works, just no tab context
				}
				// the command-line URL is best-effort in Chromium — the startup
				// navigation may never run, so drive it over CDP for real
				if (openUrl !== undefined) {
					await activeBrowser?.navigate(openUrl).catch(() => {});
				}
				return {
					pid: launched.process.pid ?? -1,
					profileDir: launched.profileDir,
					debugPort,
				};
			},
			tabs: () => activeBrowser?.tabs() ?? [],
			discovery: async (input) => {
				const { executablePath } = await ensureChromeExecutable({
					cacheDir: "data/browsers",
				});
				const debugPort = await pickFreePort();
				const launched = launchBrowser({
					executablePath,
					spkiPin,
					proxy: { host: "127.0.0.1", port: proxy.port },
					debugPort,
					headless: true,
					extraArgs: ["--disable-gpu", "--no-sandbox"],
				});
				const connection = await connectCdp(
					await waitForDevtoolsUrl(debugPort),
				);
				const cdp = new CdpBrowserSession({
					connection,
					fetchPatterns: [{ requestStage: "Request" }],
				});
				await cdp.start();
				const session = {
					/** @param {(info: any) => Promise<"continue" | "fail">} handler */
					onPausedRequest: (handler) => {
						cdp.onPausedRequest = handler;
					},
					/** @param {string} url */
					navigate: (url) => cdp.navigate(url),
					/** @param {number} [timeoutMs] */
					waitForLoad: (timeoutMs) => cdp.waitForLoad(timeoutMs),
					collectLinks: () => cdp.collectLinks(),
					close: async () => cdp.close(),
				};
				try {
					return await discoverSpa(db, { ...input, session });
				} finally {
					launched.close();
					await Promise.race([
						launched.done.catch(() => {}),
						new Promise((resolve) => setTimeout(resolve, 1000)),
					]);
				}
			},
		},
		...(uiDir !== undefined ? { uiDir } : {}),
	});
	await api.listen({ port: apiPort, host: "127.0.0.1" });
	const apiAddr = api.server.address();
	const apiBound =
		typeof apiAddr === "object" && apiAddr !== null ? apiAddr.port : apiPort;
	// the db path travels in the runtime record so `bc mcp` can match a live
	// engine to the project it was asked about (Stage 0.6)
	const runtime = writeApiRuntimeState(apiBound, auth, dbPath);
	if (shouldOpenUi && uiDir !== undefined) {
		openUi(
			`${runtime.engineUrl}/#bootstrap=${encodeURIComponent(auth.bootstrapSecret)}`,
		);
	}

	console.log(`proxy : 127.0.0.1:${proxy.port}`);
	console.log(
		`api   : http://127.0.0.1:${apiBound} (REST + /v1/events + /v1/mcp)`,
	);
	console.log(`CA SPKI: ${spkiPin}`);
	console.log("payloads: data/payloads");
	console.log(
		uiDir !== undefined
			? `UI: http://127.0.0.1:${apiBound} (serving ${uiDir})`
			: "UI: pnpm -C ui dev  (dev server proxies /v1 here)",
	);
	if (oastHandle !== null) {
		console.log(
			`oast  : ${oast.baseUrl} (callbacks land here; set BC_OAST_BASE_URL when the target cannot reach ${oastHost})`,
		);
	}

	// Merge the search index once at startup: without it the FTS b-tree keeps
	// every historical segment (a project file grew 16 MB of index for a few
	// hundred flows).
	try {
		optimizeSearchIndex(db);
		checkpointWal(db);
	} catch (err) {
		console.error(
			`maintenance: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	// Folding the WAL back in keeps the sidecar file from growing without
	// bound; the timer is unref'd so it never keeps the process alive.
	const maintenanceTimer = setInterval(() => {
		try {
			checkpointWal(db);
		} catch {
			// a busy database is retried on the next tick
		}
	}, CHECKPOINT_INTERVAL_MS);
	maintenanceTimer.unref();

	let closed = false;
	/** @returns {Promise<void>} */
	const closeAll = async () => {
		if (closed) return;
		closed = true;
		clearInterval(maintenanceTimer);
		await api.close();
		// the WS Repeater's live sockets close first: their final flow states
		// and queued frame rows must land before the writer stops
		await wsRepeater.closeAll();
		await proxy.close();
		writer.stop();
		checkpointWal(db);
		db.close();
	};

	installShutdownHandlers(closeAll, {
		// last resort for a hard exit: flush the queued writes
		onExit: () => {
			writer.stop();
		},
	});
}
