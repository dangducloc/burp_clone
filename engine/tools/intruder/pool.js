/**
 * The Intruder worker pool (M9).
 *
 * The pool is deliberately small: a fixed number of workers pull from one
 * shared queue and call the shared sender. Every knob Burp exposes for
 * request pacing lives here:
 *
 *   concurrency — how many requests are in flight at once
 *   delayMs     — fixed pause after each request in a worker
 *   ratePerSec  — global ceiling on requests per second
 *
 * Pause and cancel are cooperative. Pause blocks workers at a gate before
 * their next request; cancel aborts the `AbortSignal`, which the shared
 * sender turns into a destroyed socket and an `aborted` flow.
 */

/**
 * A pause gate: workers wait here while the job is paused.
 */
export class PauseGate {
	constructor() {
		/** @type {boolean} */
		this.paused = false;
		/** @type {Array<() => void>} */
		this.waiters = [];
	}

	/**
	 * Blocks until the gate is open (or the signal aborts).
	 * @param {AbortSignal} [signal]
	 */
	async wait(signal) {
		if (!this.paused) return;
		await new Promise((resolve) => {
			const waiter = () => resolve(undefined);
			this.waiters.push(waiter);
			if (signal === undefined) return;
			const onAbort = () => {
				const at = this.waiters.indexOf(waiter);
				if (at !== -1) this.waiters.splice(at, 1);
				resolve(undefined);
			};
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** Opens the gate and releases every waiting worker. */
	resume() {
		this.paused = false;
		const waiters = this.waiters;
		this.waiters = [];
		for (const resolve of waiters) resolve();
	}

	/** Closes the gate; workers block at the next wait. */
	pause() {
		this.paused = true;
	}
}

/**
 * Sleeps, but gives up early when the signal aborts.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function sleep(ms, signal) {
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(undefined);
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve(undefined);
		};
		if (signal === undefined) return;
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Global rate limiter: hands out slots at most `ratePerSec` per second.
 * The first request goes out immediately.
 */
export class RateLimiter {
	/**
	 * @param {number} ratePerSec - 0 or less means "no limit"
	 */
	constructor(ratePerSec) {
		this.intervalMs = ratePerSec > 0 ? 1000 / ratePerSec : 0;
		/** @type {number} */
		this.nextAt = 0;
	}

	/**
	 * Waits until the next request may be sent.
	 *
	 * The wait ends early when the signal aborts, so a cancel is never held
	 * back by the rate limit.
	 * @param {AbortSignal} [signal]
	 * @returns {Promise<void>}
	 */
	async wait(signal) {
		if (this.intervalMs <= 0) return;
		const now = Date.now();
		const at = Math.max(now, this.nextAt);
		this.nextAt = at + this.intervalMs;
		const delay = at - now;
		if (delay <= 0) return;
		await sleep(delay, signal);
	}
}

/**
 * Runs `worker` over `items` with a bounded number of parallel workers.
 *
 * The worker receives the item and its 0-based index. A worker that throws
 * does not stop the pool: the error is collected and the pool moves on.
 * @template T
 * @param {T[]} items
 * @param {(item: T, index: number) => Promise<void>} worker
 * @param {{
 *   concurrency?: number,
 *   delayMs?: number,
 *   ratePerSec?: number,
 *   signal?: AbortSignal,
 *   gate?: PauseGate,
 * }} [opts]
 * @returns {Promise<{ completed: number, errors: Array<{ index: number, error: unknown }> }>}
 */
export async function runPool(items, worker, opts = {}) {
	const concurrency = Math.max(1, Math.min(opts.concurrency ?? 1, 64));
	const delayMs = Math.max(0, opts.delayMs ?? 0);
	const signal = opts.signal;
	const gate = opts.gate;
	const limiter = new RateLimiter(opts.ratePerSec ?? 0);

	let cursor = 0;
	let completed = 0;
	/** @type {Array<{ index: number, error: unknown }>} */
	const errors = [];

	const runOne = async () => {
		while (true) {
			if (signal?.aborted) return;
			const index = cursor;
			cursor += 1;
			if (index >= items.length) return;
			if (gate !== undefined) await gate.wait(signal);
			if (signal?.aborted) return;
			await limiter.wait(signal);
			try {
				await worker(items[index], index);
			} catch (err) {
				errors.push({ index, error: err });
			}
			completed += 1;
			if (delayMs > 0) {
				await sleep(delayMs, signal);
			}
		}
	};

	const workers = [];
	for (let i = 0; i < Math.min(concurrency, items.length); i++) {
		workers.push(runOne());
	}
	await Promise.all(workers);
	return { completed, errors };
}
