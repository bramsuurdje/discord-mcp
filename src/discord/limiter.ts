import { setTimeout as delay } from "node:timers/promises";

/**
 * Time source for everything that waits. Injected so tests run on virtual
 * time; `sleep` rejects when `signal` aborts, which is how shutdown interrupts
 * a long rate-limit wait.
 */
export type Clock = {
	now: () => number;
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export const systemClock: Clock = {
	now: Date.now,
	sleep: (ms, signal) => delay(ms, undefined, { signal }),
};

/**
 * The single gate every request to Discord passes through.
 *
 * `run` executes tasks strictly one after another. Inside a task, `slot()` must
 * be awaited before each HTTP attempt: it resolves once `intervalMs` has passed
 * since the previous attempt started and any `pauseUntil` deadline is over.
 * Because a task keeps the gate until it settles, a request that is retried
 * (429, 5xx) is retried before anything else is sent.
 */
export function createLimiter(options: {
	intervalMs: number;
	clock: Clock;
	signal?: AbortSignal;
}) {
	const { intervalMs, clock, signal } = options;
	let tail: Promise<unknown> = Promise.resolve();
	let nextStartAt = 0;

	async function slot() {
		const wait = nextStartAt - clock.now();
		if (wait > 0) await clock.sleep(wait, signal);
		nextStartAt = clock.now() + intervalMs;
	}

	return {
		run<T>(task: (slot: () => Promise<void>) => Promise<T>): Promise<T> {
			const result = tail.then(() => task(slot));
			tail = result.catch(() => {});
			return result;
		},
		/** Holds back the next attempt until `time` (rate limits, backoff). */
		pauseUntil(time: number) {
			nextStartAt = Math.max(nextStartAt, time);
		},
	};
}
