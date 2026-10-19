import "reflect-metadata";
import crypto from "node:crypto";
import net from "node:net";
import * as x509 from "@peculiar/x509";
import { RSA_ALG, toPem } from "./ca.js";

x509.cryptoProvider.set(crypto.webcrypto);

const webcrypto = crypto.webcrypto;
const IMPORT_ALG = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

/**
 * @typedef {Object} LeafPems
 * @property {string} key - PKCS8 private key PEM
 * @property {string} cert - leaf certificate PEM
 */

/**
 * Generates and caches one leaf certificate per host, signed by the root CA.
 * Concurrent requests for the same host share one in-flight generation
 * (the lock against duplicate generation required by the plan).
 */
export class LeafCertCache {
	/**
	 * @param {import("./ca.js").CaPair} ca
	 * @param {{ maxEntries?: number }} [opts]
	 */
	constructor(ca, opts = {}) {
		this.ca = ca;
		this.maxEntries = opts.maxEntries ?? 2000;
		/** @type {Map<string, LeafPems>} */
		this.cache = new Map();
		/** @type {Map<string, Promise<LeafPems>>} */
		this.inflight = new Map();
	}

	/**
	 * @param {string} host - SNI hostname or IP
	 * @returns {Promise<LeafPems>}
	 */
	async forHost(host) {
		const key = host.toLowerCase();
		const hit = this.cache.get(key);
		if (hit !== undefined) return hit;
		const pending = this.inflight.get(key);
		if (pending !== undefined) return pending;
		const p = this.generate(key)
			.then((pems) => {
				this.inflight.delete(key);
				if (this.cache.size >= this.maxEntries) {
					const oldest = this.cache.keys().next().value;
					if (oldest !== undefined) this.cache.delete(oldest);
				}
				this.cache.set(key, pems);
				return pems;
			})
			.catch((e) => {
				this.inflight.delete(key);
				throw e;
			});
		this.inflight.set(key, p);
		return p;
	}

	/**
	 * @param {string} host
	 * @returns {Promise<LeafPems>}
	 */
	async generate(host) {
		const pair =
			/** @type {{ publicKey: CryptoKey, privateKey: CryptoKey }} */ (
				await webcrypto.subtle.generateKey(RSA_ALG, true, ["sign", "verify"])
			);
		const san = net.isIP(host)
			? [{ type: "ip", value: host }]
			: [{ type: "dns", value: host }];
		const cert = await x509.X509CertificateGenerator.create({
			serialNumber: crypto.randomBytes(16).toString("hex"),
			subject: `CN=${host}`,
			issuer: this.ca.cert.subject,
			notBefore: new Date(Date.now() - 60 * 60 * 1000),
			notAfter: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
			publicKey: pair.publicKey,
			signingKey: this.ca.key,
			signingAlgorithm: IMPORT_ALG,
			extensions: [
				new x509.BasicConstraintsExtension(false, 0, false),
				new x509.KeyUsagesExtension(
					x509.KeyUsageFlags.digitalSignature |
						x509.KeyUsageFlags.keyEncipherment,
					true,
				),
				new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
				new x509.SubjectAlternativeNameExtension(san),
				await x509.SubjectKeyIdentifierExtension.create(pair.publicKey),
			],
		});
		return {
			key: toPem(
				await webcrypto.subtle.exportKey("pkcs8", pair.privateKey),
				"PRIVATE KEY",
			),
			cert: cert.toString("pem"),
		};
	}
}
