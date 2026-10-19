import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Bodies at or below this size are stored inline in the `flow` table
 * (schema CHECK enforces the same number). Larger bodies go to a
 * content-addressed blob file — or, when no BlobStore is configured,
 * are truncated to this size with the `*_body_truncated` flag set.
 */
export const INLINE_MAX = 262144;

/**
 * @typedef {Object} StoredBody
 * @property {Buffer | null} inline - wire bytes when stored in the flow row
 * @property {string | null} ref - sha256 hex key of a blob file, or null
 * @property {number} len - number of bytes stored
 * @property {number | null} seen - total bytes received before truncation;
 *   null when the body was captured in full (then total = len)
 * @property {0 | 1} truncated - capture cap was hit
 */

/**
 * Content-addressed blob store: files named `<sha256-hex>.blob` next to the
 * project database. Writes are idempotent (same bytes → same name), so a
 * crash between writing the file and referencing it in the DB only leaves a
 * harmless orphan that a later GC pass can remove.
 *
 * `maxBytes` should match the proxy's `maxBodyBytes` so both agree on the
 * capture cap.
 */
export class BlobStore {
	/**
	 * @param {string} dir - created on demand
	 * @param {{ maxBytes?: number }} [opts]
	 */
	constructor(dir, opts = {}) {
		mkdirSync(dir, { recursive: true });
		this.dir = dir;
		this.maxBytes = opts.maxBytes ?? 16 * 1024 * 1024;
	}

	/**
	 * Writes `buf` (capped at maxBytes) under its sha256 key.
	 * @param {Buffer} buf
	 * @returns {{ ref: string, truncated: 0 | 1 }}
	 */
	write(buf) {
		const capped =
			buf.length > this.maxBytes ? buf.subarray(0, this.maxBytes) : buf;
		const ref = createHash("sha256").update(capped).digest("hex");
		const file = this.path(ref);
		if (!existsSync(file)) {
			writeFileSync(file, capped);
		}
		return { ref, truncated: buf.length > this.maxBytes ? 1 : 0 };
	}

	/**
	 * @param {string} ref - sha256 hex, validated to prevent path traversal
	 * @returns {Buffer | null} null when the file is missing
	 */
	read(ref) {
		try {
			return readFileSync(this.path(ref));
		} catch {
			return null;
		}
	}

	/**
	 * @param {string} ref
	 * @returns {string}
	 */
	path(ref) {
		if (!/^[0-9a-f]{64}$/.test(ref)) {
			throw new Error(`invalid blob ref: ${ref}`);
		}
		return join(this.dir, `${ref}.blob`);
	}
}

/**
 * Splits a wire body into its stored form: inline when small, a blob file
 * when large, truncated when over the capture cap. Without a BlobStore,
 * oversized bodies degrade to a truncated inline capture so a
 * `:memory:` database still works.
 * @param {BlobStore | null | undefined} blobStore
 * @param {Buffer} buf - exact wire bytes of the body
 * @returns {StoredBody}
 */
export function storeBody(blobStore, buf) {
	if (buf.length === 0) {
		return { inline: null, ref: null, len: 0, seen: null, truncated: 0 };
	}
	if (buf.length <= INLINE_MAX) {
		return {
			inline: buf,
			ref: null,
			len: buf.length,
			seen: null,
			truncated: 0,
		};
	}
	if (blobStore !== null && blobStore !== undefined) {
		const written = blobStore.write(buf);
		return {
			inline: null,
			ref: written.ref,
			len: written.truncated === 1 ? blobStore.maxBytes : buf.length,
			seen: written.truncated === 1 ? buf.length : null,
			truncated: written.truncated,
		};
	}
	return {
		inline: buf.subarray(0, INLINE_MAX),
		ref: null,
		len: INLINE_MAX,
		seen: buf.length,
		truncated: 1,
	};
}

/**
 * Decodes wire bytes for `flow_text` and display. UTF-8 with replacement:
 * binary bodies become noise but stay searchable on ASCII substrings.
 * Capped at 256 KB per the schema's flow_text convention.
 * @param {Buffer | null} buf
 * @returns {string | null}
 */
export function decodeText(buf) {
	if (buf === null) return null;
	if (buf.length === 0) return "";
	return buf.subarray(0, INLINE_MAX).toString("utf8");
}
