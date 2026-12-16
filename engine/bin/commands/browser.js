// `bc browser open` — proxy + isolated Chrome for Testing (extracted from bc.js).
import {
	computeSpkiPin,
	ensureChromeExecutable,
	launchBrowser,
	pickFreePort,
} from "../../browser/launcher.js";
import { createBrowserRecorder } from "../../browser/recorder.js";
import { HookRegistry } from "../../pipeline/hooks.js";
import { startProxyListener } from "../../proxy/listener.js";
import { loadOrCreateCa } from "../../proxy/tls/ca.js";
import { BatchWriter } from "../../store/batch_writer.js";
import { BlobStore } from "../../store/blobs.js";
import { openDb } from "../../store/repo.js";
import {
	blobDirFor,
	firstPositionalAfterBrowser,
	flagValue,
	prepareExtensionDir,
} from "../cli.js";
import { installShutdownHandlers } from "../shutdown.js";

/** @param {string[]} argv */
export async function browserOpen(argv) {
	const url =
		firstPositionalAfterBrowser(argv.slice(1)) ?? "http://localhost:3000/";
	const proxyPort = Number(flagValue(argv, "--proxy-port") ?? 8080);
	const dbPath = flagValue(argv, "--db") ?? "data/proxy.sqlite";
	const cacheDir = flagValue(argv, "--cache-dir") ?? "data/browsers";

	const ca = await loadOrCreateCa("data/ca");
	const db = openDb(dbPath);
	const blobStore = new BlobStore(blobDirFor(dbPath));
	// own the writer so the shutdown path can flush it
	const writer = new BatchWriter(db);
	const hooks = new HookRegistry({ db });
	// `bc browser open` runs no API, so the extension points at the default
	// port: if a `bc serve` is running there, sink reports still land
	const extensionDir = prepareExtensionDir(8081);
	const proxy = await startProxyListener({
		port: proxyPort,
		db,
		ca,
		blobStore,
		batchWriter: writer,
		hooks,
	});

	const { executablePath, downloaded } = await ensureChromeExecutable({
		cacheDir,
	});
	const spkiPin = computeSpkiPin(ca.certPem);
	const debugPort = await pickFreePort();
	const launched = launchBrowser({
		executablePath,
		spkiPin,
		proxy: { host: "127.0.0.1", port: proxy.port },
		url,
		debugPort,
		extensionDir,
	});

	// M7: attach the CDP session so flows correlate to tabs and
	// out-of-scope navigations are blocked; without it we simply run
	// with no tab context
	let recorder = null;
	try {
		recorder = await createBrowserRecorder({ db, debugPort });
	} catch (err) {
		console.log(
			`cdp      : unavailable (${/** @type {Error} */ (err).message})`,
		);
	}

	console.log(`proxy    : 127.0.0.1:${proxy.port}`);
	console.log(
		`cdp      : ${recorder === null ? "off" : `127.0.0.1:${debugPort}`}`,
	);
	console.log(`CA SPKI  : ${spkiPin}`);
	console.log(
		`browser  : ${executablePath}${downloaded ? " (just downloaded)" : ""}`,
	);
	console.log(
		`profile  : ${launched.profileDir} (removed when the browser closes)`,
	);
	console.log(`opened   : ${url}`);
	console.log("close the browser window to stop the proxy and clean up.");

	let closed = false;
	/** @returns {Promise<void>} */
	const closeAll = async () => {
		if (closed) return;
		closed = true;
		await recorder?.close();
		await proxy.close();
		writer.stop();
		db.close();
	};

	installShutdownHandlers(closeAll, {
		// last resort for a hard exit: flush the queued writes
		onExit: () => {
			writer.stop();
		},
	});

	await launched.done;
	await closeAll();
}
