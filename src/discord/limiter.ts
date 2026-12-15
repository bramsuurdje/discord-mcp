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
 *
 * Every task names its route. A route that Discord limits more tightly than
 * `intervalMs` is slowed down on its own with `widen`: its attempts are then
 * spaced by what its 429s added up to, while other routes keep the base pace.
 * What is learned lives in memory, so a restart learns it again.
 */
export function createLimiter(options: { intervalMs: number; clock: Clock; signal?: AbortSignal }) {
	const { intervalMs, clock, signal } = options;
	let tail: Promise<unknown> = Promise.resolve();
	let nextStartAt = 0;
	/** Only routes that were rate limited: their spacing and when their last attempt started. */
	const paces = new Map<string, { spacingMs: number; startedAt: number }>();

	async function slot(route: string) {
		const pace = paces.get(route);
		const startAt = Math.max(nextStartAt, pace ? pace.startedAt + pace.spacingMs : 0);
		const wait = startAt - clock.now();

		if (wait > 0) await clock.sleep(wait, signal);
		const now = clock.now();
		nextStartAt = now + intervalMs;

		if (pace) pace.startedAt = now;
	}

	return {
		run<T>(route: string, task: (slot: () => Promise<void>) => Promise<T>): Promise<T> {
			const result = tail.then(() => task(() => slot(route)));
			tail = result.catch(() => {});

			return result;
		},
		/** Holds back the next attempt on any route until `time` (rate limits, backoff). */
		pauseUntil(time: number) {
			nextStartAt = Math.max(nextStartAt, time);
		},
		/**
		 * Records that `route` was rate limited with a wait of `byMs`: the attempt
		 * came that much too early, so the route's spacing grows by it. Returns the
		 * new spacing. Does not delay the retry itself; use `pauseUntil` for that.
		 */
		widen(route: string, byMs: number) {
			const pace = paces.get(route) ?? { spacingMs: intervalMs, startedAt: 0 };
			pace.spacingMs += byMs;
			paces.set(route, pace);

			return pace.spacingMs;
		},
	};
}
