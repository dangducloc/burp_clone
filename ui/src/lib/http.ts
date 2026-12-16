// Thin fetch helpers shared by the API client (extracted from api.ts so it
// stays under the 400-line rule). GET/POST-any-method with a readable error
// message pulled from the engine's `{ error, message }` bodies.

export async function get<T>(url: string): Promise<T> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
	return (await res.json()) as T;
}

/** Extracts a readable reason from an error response body, when present. */
export async function explain(res: Response): Promise<string> {
	try {
		const data = (await res.json()) as {
			error?: string;
			message?: string;
			host?: string;
			port?: number;
			path?: string;
		};
		let out = data.error ?? "";
		if (data.host !== undefined)
			out += ` ${data.host}${data.port !== undefined ? `:${data.port}` : ""}`;
		if (data.path !== undefined) out += ` ${data.path}`;
		if (data.message !== undefined && data.message !== "")
			out += out === "" ? data.message : ` — ${data.message}`;
		return out;
	} catch {
		return "";
	}
}

export async function send<T>(
	method: string,
	url: string,
	body?: unknown,
): Promise<T> {
	const res = await fetch(url, {
		method,
		headers:
			body === undefined ? undefined : { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	if (!res.ok) {
		const reason = await explain(res);
		throw new Error(
			`${method} ${url} -> ${res.status}${reason === "" ? "" : ` ${reason}`}`,
		);
	}
	return (await res.json()) as T;
}
