import "reflect-metadata";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as x509 from "@peculiar/x509";

x509.cryptoProvider.set(crypto.webcrypto);

const webcrypto = crypto.webcrypto;

/** Key + signature algorithm for the CA and every leaf certificate. */
export const RSA_ALG = {
	name: "RSASSA-PKCS1-v1_5",
	modulusLength: 2048,
	publicExponent: new Uint8Array([1, 0, 1]),
	hash: "SHA-256",
};

const IMPORT_ALG = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

/**
 * @typedef {Object} CaPair
 * @property {string} certPem
 * @property {string} keyPem - PKCS8 private key PEM (never leave the machine)
 * @property {x509.X509Certificate} cert
 * @property {CryptoKey} key - private signing key
 * @property {string} dir
 */

/**
 * DER ArrayBuffer from a PEM string (copied — Buffer pools must not back a
 * webcrypto key import).
 * @param {string} pem
 * @returns {ArrayBuffer}
 */
export function pemToDer(pem) {
	const b64 = pem
		.replace(/-----(BEGIN|END) [^-]+-----/g, "")
		.replace(/\s+/g, "");
	const buf = Buffer.from(b64, "base64");
	const ab = new ArrayBuffer(buf.length);
	new Uint8Array(ab).set(buf);
	return ab;
}

/**
 * @param {ArrayBuffer} der
 * @param {string} label
 * @returns {string}
 */
export function toPem(der, label) {
	const b64 = Buffer.from(der).toString("base64");
	const lines = b64.match(/.{1,64}/g) ?? [];
	return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** @returns {string} random 16-byte hex serial */
function randomSerial() {
	return crypto.randomBytes(16).toString("hex");
}

/**
 * @param {string} pem
 * @returns {Promise<CryptoKey>}
 */
export async function importPkcs8(pem) {
	return webcrypto.subtle.importKey("pkcs8", pemToDer(pem), IMPORT_ALG, true, [
		"sign",
	]);
}

/**
 * Loads the machine-local root CA from `dir`, generating it on first use.
 * The private key never leaves the machine and must never be committed.
 * @param {string} dir
 * @returns {Promise<CaPair>}
 */
export async function loadOrCreateCa(dir) {
	mkdirSync(dir, { recursive: true });
	const certPath = join(dir, "ca.cert.pem");
	const keyPath = join(dir, "ca.key.pem");
	if (existsSync(certPath) && existsSync(keyPath)) {
		const certPem = readFileSync(certPath, "utf8");
		const keyPem = readFileSync(keyPath, "utf8");
		return {
			certPem,
			keyPem,
			cert: new x509.X509Certificate(certPem),
			key: await importPkcs8(keyPem),
			dir,
		};
	}
	const pair = /** @type {{ publicKey: CryptoKey, privateKey: CryptoKey }} */ (
		await webcrypto.subtle.generateKey(RSA_ALG, true, ["sign", "verify"])
	);
	const cert = await x509.X509CertificateGenerator.createSelfSigned({
		serialNumber: randomSerial(),
		name: "CN=burpclone-ca, O=burpclone",
		notBefore: new Date(Date.now() - 60 * 60 * 1000),
		notAfter: new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000),
		keys: pair,
		signingAlgorithm: IMPORT_ALG,
		extensions: [
			new x509.BasicConstraintsExtension(true, 0, true),
			new x509.KeyUsagesExtension(
				x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
				true,
			),
			await x509.SubjectKeyIdentifierExtension.create(pair.publicKey),
		],
	});
	const certPem = cert.toString("pem");
	const keyPem = toPem(
		await webcrypto.subtle.exportKey("pkcs8", pair.privateKey),
		"PRIVATE KEY",
	);
	// best-effort tight permissions; POSIX honors mode, Windows ACLs vary
	writeFileSync(keyPath, keyPem, { mode: 0o600 });
	writeFileSync(certPath, certPem, { mode: 0o644 });
	return {
		certPem,
		keyPem,
		cert,
		key: pair.privateKey,
		dir,
	};
}
