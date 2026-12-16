import { gzipSync } from "node:zlib";

/**
 * Encodes a text body as gzip and splits it across two wire chunks.
 * @param {string} text
 * @returns {Buffer}
 */
export function chunkedGzipBody(text) {
	const encoded = gzipSync(Buffer.from(text, "utf8"));
	const split = Math.ceil(encoded.length / 2);
	const chunks = [encoded.subarray(0, split), encoded.subarray(split)];
	const framed = chunks.map((chunk) =>
		Buffer.concat([
			Buffer.from(`${chunk.length.toString(16)}\r\n`, "latin1"),
			chunk,
			Buffer.from("\r\n", "latin1"),
		]),
	);
	return Buffer.concat([...framed, Buffer.from("0\r\n\r\n", "latin1")]);
}

/**
 * Builds a complete chunked + gzip HTML response.
 * @param {string} html
 * @returns {Buffer}
 */
export function chunkedGzipResponse(html) {
	return Buffer.concat([
		Buffer.from(
			"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip\r\nConnection: close\r\n\r\n",
			"latin1",
		),
		chunkedGzipBody(html),
	]);
}
