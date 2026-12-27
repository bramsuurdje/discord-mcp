import { sql } from "drizzle-orm";
import type { SyncConfig } from "../config";
import type { Db } from "../db";
import {
	claimNext,
	completeOutbox,
	failOutbox,
	type OutboxItem,
	requeueInterrupted,
	type SyncScope,
} from "../db/outbox";
import { syncState } from "../db/schema";
import { createDiscordClient, DiscordApiError } from "../discord/client";
import { type Clock, systemClock } from "../discord/limiter";
import type { Logger } from "../lib/logger";
import { executeAction } from "./actions";
import type { SyncContext } from "./context";
import { fetchHistoryPage, nextBackfillChannel } from "./history";
import { createImageReader } from "./images";
import { syncRun } from "./run";
import { applySyncConfig } from "./store";

/** How often the outbox is checked when there is nothing to do. Local only: no request is sent. */
const IDLE_POLL_MS = 500;
const HEARTBEAT_MS = 10_000;

/** How long a channel is left alone after its backfill failed unexpectedly. */
const BACKFILL_RETRY_MS = 60 * 60_000;

/**
 * Which queued syncs may interrupt a run of each scope: only narrower ones. A
 * channel or guild an agent asks for is then fresh within seconds instead of
 * after a full sync, while syncs of the same width still run in the order they
 * were queued.
 */
const INTERRUPTED_BY: Record<SyncScope["type"], readonly SyncScope["type"][]> = {
	all: ["guild", "channel"],
	guild: ["channel"],
	channel: [],
};

const ANY_SCOPE: readonly SyncScope["type"][] = ["all", ...INTERRUPTED_BY.all];

const TOKEN_REJECTED =
	"Discord rejected the token (401). Set a valid DISCORD_TOKEN and restart discord-sync.";

type ActiveRun = {
	/** Absent for the initial sync, which nobody queued. */
	item?: Extract<OutboxItem, { kind: "sync" }>;
	scope: SyncScope;
	steps: ReturnType<typeof syncRun>;
	requests: number;
};

/**
 * Starts the sync daemon: identifies the account, then hands back the work
 * loop. `run()` is what the entrypoint awaits; `step()` performs a single unit
 * of work, `settled()` waits for images being read beside the loop, and both
 * exist so tests can drive the daemon deterministically.
 *
 * Each step sends at most one request (a download with an expired URL sends
 * two) and then returns, so the next step can pick more urgent work:
 *
 *   1. a queued action other than `sync`, or a queued `sync` when no run is in
 *      progress or its scope is narrower than the run's. Starting a sync sends
 *      nothing: the run in progress is paused and resumes when the new one ends.
 *   2. the next request of the innermost sync run
 *   3. the initial sync, on the very first start
 *   4. one page of backfill
 *   5. the download of one image to read (see images.ts)
 *
 * When none of those exist the daemon is idle and sends nothing at all. New
 * messages are only fetched when a client queues a `sync`.
 *
 * A rejected token, or a database that belongs to another account, puts the
 * daemon in a fatal state: it records why, never sends another request, and
 * stays alive so a restart policy cannot hammer Discord.
 *
 * Abort `signal` to shut down: it interrupts the in-flight request and any
 * wait, and `run()` resolves.
 */
export async function startDaemon(options: {
	config: SyncConfig;
	db: Db;
	log: Logger;
	signal: AbortSignal;
	clock?: Clock;
}) {
	const { config, db, log, signal, clock = systemClock } = options;

	let fatal = false;
	/** The run in progress is last; the ones before it are paused until it ends. */
	const runs: ActiveRun[] = [];
	let initialSyncConsidered = false;
	/** Channel id to the time its backfill may be tried again. */
	const parked = new Map<string, number>();

	const discord = createDiscordClient({
		config,
		clock,
		signal,
		log,
		onResponse: () =>
			db
				.update(syncState)
				.set({
					requestCount: sql`${syncState.requestCount} + 1`,
					rateLimitedUntil: null,
				})
				.run(),
		onRateLimited: ({ until, ...hit }) => {
			log.warn("rate limited by Discord", { ...hit, waitMs: until - clock.now() });
			db.update(syncState)
				.set({
					rateLimitCount: sql`${syncState.rateLimitCount} + 1`,
					rateLimitedUntil: until,
				})
				.run();
		},
	});

	const ctx: SyncContext = { config, db, discord, clock, log };

	function recordError(what: string, message: string) {
		log.error(`${what} failed`, { error: message });
		db.update(syncState)
			.set({ lastError: `${what}: ${message}`, lastErrorAt: clock.now() })
			.run();
	}

	const images = createImageReader(ctx, { signal, onError: recordError });

	function halt(reason: string) {
		fatal = true;
		log.error("stopping for good", { reason });
		db.update(syncState).set({ fatalError: reason }).run();
	}

	/** Links the database to the token's account, or halts when it belongs to another one. */
	async function identify() {
		const me = await discord.getMe();
		const state = db.select().from(syncState).get();

		if (state && state.accountId !== me.id) {
			halt(
				`This database belongs to ${state.username} (${state.accountId}), but the token is for ${me.username} (${me.id}).`,
			);

			return;
		}

		const now = clock.now();

		const account = {
			accountId: me.id,
			username: me.username,
			globalName: me.global_name ?? null,
			heartbeatAt: now,
			rateLimitedUntil: null,
			fatalError: null,
		};

		db.insert(syncState)
			.values({ id: 1, createdAt: now, ...account })
			.onConflictDoUpdate({ target: syncState.id, set: account })
			.run();
		log.info("identified", { account: me.username });
	}

	/**
	 * Runs one unit of work. A failure is recorded and handed to `onFailure`,
	 * never thrown: only a shutdown unwinds the loop.
	 */
	async function attempt(
		what: string,
		work: () => Promise<void>,
		onFailure: (message: string) => void,
	) {
		try {
			await work();
		} catch (error) {
			if (signal.aborted) throw error;
			const message = error instanceof Error ? error.message : String(error);
			onFailure(message);
			recordError(what, message);

			if (error instanceof DiscordApiError && error.tokenRejected) halt(TOKEN_REJECTED);
		}
	}

	function startRun(scope: SyncScope, item?: ActiveRun["item"]) {
		log.info("sync started", { sync: scope, pauses: runs.at(-1)?.scope });
		runs.push({ item, scope, steps: syncRun(ctx, scope), requests: 0 });
	}

	/** Takes one step of the innermost run and retires it when it ends or fails. */
	function advanceRun(run: ActiveRun) {
		return attempt(
			"sync",
			async () => {
				const next = await run.steps.next();

				if (!next.done) {
					run.requests += 1;

					return;
				}

				runs.pop();
				const result = { requests: run.requests, ...next.value };

				if (run.scope.type === "all") {
					db.update(syncState).set({ discoveredAt: clock.now() }).run();
				}

				if (run.item) completeOutbox(db, run.item, result);
				log.info("sync finished", { sync: run.scope, ...result });
			},
			(message) => {
				runs.pop();

				if (run.item) failOutbox(db, run.item.id, message);
			},
		);
	}

	/** Fetches one older page for the channel that is next in line. False when the archive is complete. */
	async function backfill() {
		const now = clock.now();

		for (const [channelId, until] of parked) {
			if (until <= now) parked.delete(channelId);
		}

		const channel = nextBackfillChannel(db, [...parked.keys()]);

		if (!channel) return false;
		await attempt(
			`backfill of channel ${channel.id}`,
			async () => {
				await fetchHistoryPage(ctx, channel, "backfill");
			},
			() => parked.set(channel.id, clock.now() + BACKFILL_RETRY_MS),
		);

		return true;
	}

	/** Fetches one image that has not been read yet. False when there is none to fetch now. */
	async function readNextImage() {
		const image = images.next();

		if (!image) return false;
		await attempt(
			`download of image ${image.id}`,
			() => images.start(image),
			() => images.hold(image.id),
		);

		return true;
	}

	/** Performs the most urgent unit of work. False when there was nothing to do. */
	async function step(): Promise<boolean> {
		if (fatal) return false;

		const current = runs.at(-1);

		const item = claimNext(db, {
			syncScopes: current ? INTERRUPTED_BY[current.scope.type] : ANY_SCOPE,
		});

		if (item?.kind === "sync") {
			startRun(item.payload.scope, item);

			return true;
		}

		if (item) {
			await attempt(
				`${item.kind} #${item.id}`,
				() => executeAction(ctx, item),
				(message) => failOutbox(db, item.id, message),
			);

			return true;
		}

		if (current) {
			await advanceRun(current);

			return true;
		}

		// The only sync that starts on its own: the first one for this database.
		// If it fails it is not retried until a restart or a queued `sync`.
		if (!initialSyncConsidered) {
			initialSyncConsidered = true;
			const state = db.select().from(syncState).get();

			if (state?.discoveredAt === null) {
				startRun({ type: "all" });

				return true;
			}
		}

		return (await backfill()) || readNextImage();
	}

	async function run() {
		while (!signal.aborted) {
			try {
				if (!(await step())) await clock.sleep(IDLE_POLL_MS, signal);
			} catch (error) {
				if (!signal.aborted) throw error;
			}
		}

		// They notice the shutdown too, and must be done before the database closes.
		await images.settled();
		log.info("stopped");
	}

	requeueInterrupted(db);
	// A changed configuration applies from the first request, without waiting for a sync.
	applySyncConfig(db, config);

	// On its own timer so it stays fresh while the loop waits out a rate limit.
	const heartbeat = setInterval(
		() => db.update(syncState).set({ heartbeatAt: clock.now() }).run(),
		HEARTBEAT_MS,
	);

	signal.addEventListener("abort", () => clearInterval(heartbeat), {
		once: true,
	});

	try {
		await identify();
	} catch (error) {
		if (!(error instanceof DiscordApiError && error.tokenRejected)) {
			clearInterval(heartbeat);
			throw error;
		}

		halt(TOKEN_REJECTED);
	}

	return { step, run, settled: images.settled };
}
