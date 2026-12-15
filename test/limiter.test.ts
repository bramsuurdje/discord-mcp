import { expect, test } from "bun:test";
import { createLimiter } from "../src/discord/limiter";
import { fakeClock } from "./harness";

const gaps = (times: number[]) => times.slice(1).map((time, index) => time - (times[index] ?? 0));

test("requests start at least one interval apart and never overlap", async () => {
	const clock = fakeClock();
	const limiter = createLimiter({ intervalMs: 1000, clock });
	const starts: number[] = [];
	let running = 0;
	let peak = 0;

	await Promise.all(
		Array.from({ length: 5 }, () =>
			limiter.run("a", async (slot) => {
				await slot();
				starts.push(clock.now());
				running += 1;
				peak = Math.max(peak, running);
				await Bun.sleep(2);
				running -= 1;
			}),
		),
	);

	expect(peak).toBe(1);
	expect(gaps(starts)).toEqual([1000, 1000, 1000, 1000]);
});

test("the interval counts from when the previous request started, not when it finished", async () => {
	const clock = fakeClock();
	const limiter = createLimiter({ intervalMs: 1000, clock });
	const started = clock.now();

	await limiter.run("a", async (slot) => {
		await slot();
		clock.advance(2500);
	});
	await limiter.run("a", (slot) => slot());

	expect(clock.now() - started).toBe(2500);
});

test("a retry keeps the gate: it is paced, and nothing else runs before it", async () => {
	const clock = fakeClock();
	const limiter = createLimiter({ intervalMs: 1000, clock });
	const started = clock.now();
	const attempts: [string, number][] = [];

	const attempt = (name: string) => attempts.push([name, clock.now() - started]);

	await Promise.all([
		limiter.run("a", async (slot) => {
			await slot();
			attempt("first");
			limiter.pauseUntil(clock.now() + 5000);
			await slot();
			attempt("first, retried");
		}),
		limiter.run("a", async (slot) => {
			await slot();
			attempt("second");
		}),
	]);

	expect(attempts).toEqual([
		["first", 0],
		["first, retried", 5000],
		["second", 6000],
	]);
});

test("a failed request does not block the ones queued behind it", async () => {
	const limiter = createLimiter({ intervalMs: 1000, clock: fakeClock() });

	const failed = limiter.run("a", async () => {
		throw new Error("boom");
	});

	const next = limiter.run("a", async () => "ok");

	await expect(failed).rejects.toThrow("boom");
	expect(await next).toBe("ok");
});
