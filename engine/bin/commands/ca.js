// `bc ca export` — hand the machine-local root CA to other tools.
//
// Copies `ca.cert.pem` (public) to the requested path — the supported way to
// make curl, another browser, or a second machine trust the proxy
// (docs/ca.md). The private key (`ca.key.pem`) is never read or written by
// this command: whoever holds it can MITM any host this CA is trusted for.

import { X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { computeSpkiPin } from "../../browser/launcher.js";
import { flagValue } from "../cli.js";

/**
 * @param {string[]} argv
 */
export function caCommand(argv) {
	const action = argv[1];
	if (action !== "export") {
		console.error("usage: bc ca export <file> [--ca-dir data/ca] [--force]");
		process.exitCode = 1;
		return;
	}
	const out = argv[2];
	if (out === undefined || out.startsWith("-")) {
		console.error(
			"ca: missing <file> — usage: bc ca export <file> [--ca-dir data/ca] [--force]",
		);
		process.exitCode = 1;
		return;
	}
	const caDir = flagValue(argv, "--ca-dir") ?? join("data", "ca");
	const certPath = join(caDir, "ca.cert.pem");
	if (!existsSync(certPath)) {
		console.error(
			`ca: no-ca: ${certPath} does not exist — start the engine once (bc serve or bc browser open) to generate it, then export`,
		);
		process.exitCode = 2;
		return;
	}
	if (existsSync(out) && !argv.includes("--force")) {
		console.error(
			`ca: output-exists: ${out} already exists — pass --force to overwrite`,
		);
		process.exitCode = 1;
		return;
	}
	// Copy the PEM bytes exactly as stored — the cert is already the artifact
	// every trust store accepts (certutil, update-ca-certificates, keychain).
	const certPem = readFileSync(certPath, "utf8");
	mkdirSync(dirname(out), { recursive: true });
	writeFileSync(out, certPem, { mode: 0o644 });
	const cert = new X509Certificate(certPem);
	console.log(`ca: wrote ${out}`);
	console.log(`  subject : ${cert.subject.replaceAll("\n", ", ")}`);
	console.log(`  expires : ${cert.validTo}`);
	console.log(`  SPKI    : ${computeSpkiPin(certPem)}`);
}
