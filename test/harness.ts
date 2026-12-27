import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSyncConfig } from "../src/config";
import { openDb } from "../src/db";
import type { Clock } from "../src/discord/limiter";
import type { Logger } from "../src/lib/logger";
import { startDaemon } from "../src/sync/daemon";
import { startFakeDiscord } from "./fake-discord";

/**
 * Test rig for the daemon: a fake Discord, an in-memory database and a virtual
 * clock. Nothing waits for real: a sleep advances the clock instead, so the
 * one-request-per-second pacing costs no time and request timestamps are exact.
 */

export const HOUR_MS = 60 * 60_000;

/** A clock that only moves when something sleeps on it, or a test advances it. */
export function fakeClock() {
	let time = Date.UTC(2026, 0, 1);

	return {
		now: () => time,
		async sleep(ms: number, signal?: AbortSignal) {
			signal?.throwIfAborted();
			time += ms;
			// Yield to the event loop so an idle daemon loop cannot starve the test.
			await new Promise((resolve) => setImmediate(resolve));
		},
		advance(ms: number) {
			time += ms;
		},
	} satisfies Clock & { advance: (ms: number) => void };
}

export const silentLog: Logger = {
	debug() {},
	info() {},
	warn() {},
	error() {},
};

/**
 * `start()` boots a daemon against the fake; calling it again stops the
 * previous one first, like a process restart on the same database. Drive it
 * with `step()` for one unit of work or `drain()` to run until it is idle.
 */
export function createHarness() {
	const clock = fakeClock();
	const fake = startFakeDiscord({ now: clock.now });
	const db = openDb(":memory:", { migrate: true });
	const dataDir = mkdtempSync(join(tmpdir(), "discord-sync-test-"));
	let running: AbortController | undefined;

	async function start(env: Record<string, string> = {}) {
		running?.abort();
		const controller = new AbortController();
		running = controller;

		const config = loadSyncConfig({
			DISCORD_TOKEN: fake.token,
			DISCORD_API_BASE: fake.apiBase,
			DATA_DIR: dataDir,
			...env,
		});

		const daemon = await startDaemon({
			config,
			db,
			clock,
			log: silentLog,
			signal: controller.signal,
		});

		return {
			...daemon,
			config,
			async drain() {
				do {
					while (await daemon.step());
					await daemon.settled();
				} while (await daemon.step());
			},
			stop: () => controller.abort(),
		};
	}

	return {
		clock,
		fake,
		db,
		dataDir,
		start,
		close() {
			running?.abort();
			fake.stop();
			db.$client.close();
			rmSync(dataDir, { recursive: true, force: true });
		},
	};
}

export type Harness = ReturnType<typeof createHarness>;
