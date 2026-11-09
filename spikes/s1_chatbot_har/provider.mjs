// S1 spike providers: thin OpenAI-compatible chat-completions clients, zero
// dependencies (plain fetch). Two providers, selected by S1_PROVIDER:
//   nim        NVIDIA NIM         https://integrate.api.nvidia.com/v1      (NVIDIA_API_KEY)
//   cloudflare Cloudflare Workers AI                                       (CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN)
// Model override via S1_MODEL.

const DEFAULT_MODELS = {
	nim: "nvidia/nemotron-3.5-lightning-30b-a3b",
	cloudflare: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
};

/**
 * @typedef {Object} Provider
 * @property {string} name
 * @property {string} model
 * @property {(body: object) => Promise<object>} chatCompletion
 */

/**
 * @param {"nim" | "cloudflare"} [kind] defaults to S1_PROVIDER
 * @returns {Provider}
 */
export function makeProvider(kind) {
	const which =
		kind ??
		/** @type {"nim" | "cloudflare"} */ (process.env.S1_PROVIDER ?? "nim");
	/** @type {string} */
	let base;
	/** @type {Record<string, string>} */
	let headers;
	if (which === "nim") {
		const key = process.env.NVIDIA_API_KEY ?? process.env.NVDIA_NIM_API_KEY;
		if (!key) throw new Error("NVIDIA_API_KEY is not set");
		base = "https://integrate.api.nvidia.com/v1";
		headers = { authorization: `Bearer ${key}` };
	} else if (which === "cloudflare") {
		const account = process.env.CLOUDFLARE_ACCOUNT_ID;
		const key = process.env.CLOUDFLARE_API_TOKEN;
		if (!account || !key)
			throw new Error(
				"CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set",
			);
		base = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1`;
		headers = { authorization: `Bearer ${key}` };
	} else {
		throw new Error(`unknown provider: ${which} (use "nim" or "cloudflare")`);
	}
	const model = process.env.S1_MODEL ?? DEFAULT_MODELS[which];
	return {
		name: which,
		model,
		/**
		 * @param {object} body - chat-completions request body
		 * @returns {Promise<object>} parsed response json
		 */
		async chatCompletion(body) {
			// NIM occasionally hangs or 504s — never let a question stall the eval
			const timeout = AbortSignal.timeout(
				Number(process.env.S1_TIMEOUT_MS) || 120_000,
			);
			const res = await fetch(`${base}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify({ model, ...body }),
				signal: timeout,
			});
			const text = await res.text();
			if (!res.ok) {
				throw new Error(`${which} ${res.status}: ${text.slice(0, 500)}`);
			}
			return JSON.parse(text);
		},
	};
}
