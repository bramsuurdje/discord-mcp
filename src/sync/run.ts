import { and, desc, eq, gt, inArray, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db";
import type { OutboxResult, SyncScope } from "../db/outbox";
import { channels, guilds } from "../db/schema";
import { DiscordApiError, GUILD_PAGE_SIZE } from "../discord/client";
import {
	type DiscordChannel,
	type DiscordGuild,
	MESSAGE_CHANNEL_TYPES,
	THREAD_PARENT_TYPES,
	THREAD_TYPES,
} from "../discord/schemas";
import type { SyncContext } from "./context";
import {
	type Channel,
	dmsFirst,
	fetchHistoryPage,
	holdsMessages,
	readable,
	readChannel,
} from "./history";
import { saveDmChannels, saveGuildChannels, saveGuilds, saveRoles, saveThreads } from "./store";

/**
 * A sync run: catching the archive up with Discord for a scope.
 *
 * A run is an async generator that yields after every request it makes. The
 * daemon pulls one step at a time, so queued actions can cut in between any
 * two requests, and it counts the yields to report how many requests the run
 * took. All progress is written to the database as it happens; a run that is
 * interrupted simply starts over and skips what is already up to date.
 *
 * A narrower run can cut in between two steps of a wider one, and may do part
 * of its work. That is why channels are looked up again right before each
 * request instead of being trusted from an earlier listing.
 */

type SyncTotals = Omit<OutboxResult<"sync">, "requests">;

type Steps<Result = void> = AsyncGenerator<void, Result>;

type Guild = typeof guilds.$inferSelect;

type Tally = { newMessages: number; channels: Set<string> };

const ROLES_MAX_AGE_MS = 24 * 60 * 60_000;

/** Discord's search endpoints do not page further than this. */
const MAX_THREAD_SEARCH_OFFSET = 9975;

/** Throws when the scope names a guild or channel that is unknown or excluded. */
export async function* syncRun(ctx: SyncContext, scope: SyncScope): Steps<SyncTotals> {
	const tally: Tally = { newMessages: 0, channels: new Set() };

	switch (scope.type) {
		case "all": {
			yield* refreshAccount(ctx);

			const enabled = ctx.db
				.select()
				.from(guilds)
				.where(and(eq(guilds.syncEnabled, true), isNull(guilds.leftAt)))
				.all();

			for (const guild of enabled) yield* refreshGuild(ctx, guild);
			yield* syncChannels(ctx, tally, undefined);
			break;
		}

		case "guild": {
			const guild = ctx.db.select().from(guilds).where(eq(guilds.id, scope.guildId)).get();

			if (!guild) {
				throw new Error(`Guild ${scope.guildId} is not in the archive. Run a full sync first.`);
			}

			if (!guild.syncEnabled) {
				throw new Error(`Guild ${scope.guildId} is excluded from sync by the configuration.`);
			}

			const inGuild = eq(channels.guildId, guild.id);
			yield* refreshGuild(ctx, guild);
			yield* syncChannels(ctx, tally, inGuild);
			break;
		}

		case "channel":
			yield* syncChannel(ctx, tally, scope.channelId);
			break;
	}

	return {
		newMessages: tally.newMessages,
		channelsUpdated: tally.channels.size,
	};
}

/**
 * Brings the messages of every channel in scope up to date, threads included.
 * Channels go first: reading their messages is what reveals the ones the
 * account cannot access, and those are then skipped by the thread scan instead
 * of costing a second refused request each.
 */
async function* syncChannels(ctx: SyncContext, tally: Tally, scope: SQL | undefined): Steps {
	yield* headSync(ctx, tally, scope);
	yield* scanStaleThreads(ctx, scope);
	// Picks up the threads the scan just found or saw new activity in.
	yield* headSync(ctx, tally, scope);
}

/** Refreshes which guilds and DMs exist. */
async function* refreshAccount(ctx: SyncContext): Steps {
	const listed: DiscordGuild[] = [];

	for (let more = true; more;) {
		const page = await ctx.discord.listGuilds(listed.at(-1)?.id);
		yield;
		listed.push(...page);
		more = page.length === GUILD_PAGE_SIZE;
	}

	saveGuilds(ctx.db, ctx.config, listed, ctx.clock.now());

	const dms = await ctx.discord.listDmChannels();
	yield;
	saveDmChannels(ctx.db, ctx.config, dms, ctx.clock.now());
}

/** Refreshes a guild's channel list, and its roles when they are a day old. */
async function* refreshGuild(ctx: SyncContext, guild: Guild): Steps {
	const listed = await ctx.discord.listGuildChannels(guild.id);
	yield;
	saveGuildChannels(ctx.db, ctx.config, guild.id, listed, ctx.clock.now());

	if (guild.rolesSyncedAt === null || ctx.clock.now() - guild.rolesSyncedAt > ROLES_MAX_AGE_MS) {
		const roles = await ctx.discord.listGuildRoles(guild.id);
		yield;
		saveRoles(ctx.db, guild.id, roles, ctx.clock.now());
	}
}

/**
 * The channels matching `where`, in `order`, each handed out only if it still
 * matches when its turn comes: a sync that cut in may have done the work.
 */
function* stillMatching(db: Db, where: SQL | undefined, ...order: SQL[]) {
	const ids = db
		.select({ id: channels.id })
		.from(channels)
		.where(where)
		.orderBy(...order)
		.all();

	for (const { id } of ids) {
		const channel = db
			.select()
			.from(channels)
			.where(and(eq(channels.id, id), where))
			.get();

		if (channel) yield channel;
	}
}

/** Scans every channel in scope whose last thread scan is older than the configured interval. */
async function* scanStaleThreads(ctx: SyncContext, scope: SQL | undefined): Steps {
	if (!ctx.config.syncThreads) return;
	const staleBefore = ctx.clock.now() - ctx.config.threadIntervalMs;

	const stale = and(
		readable,
		inArray(channels.type, THREAD_PARENT_TYPES),
		or(isNull(channels.threadsScannedAt), lt(channels.threadsScannedAt, staleBefore)),
		scope,
	);

	for (const parent of stillMatching(ctx.db, stale)) yield* scanThreads(ctx, parent);
}

/**
 * One page of a channel's threads, or `undefined` when Discord refuses to list
 * them. For a forum that is its only content, so the refusal is recorded as the
 * channel's access. Whether a text channel is readable is decided by reading
 * its messages; there a refusal only means it has no thread list.
 */
async function listThreads(
	ctx: SyncContext,
	parent: Channel,
	page: { archived: boolean; offset: number },
) {
	const search = () => ctx.discord.searchThreads(parent.id, page);

	if (!MESSAGE_CHANNEL_TYPES.includes(parent.type)) {
		return readChannel(ctx, parent.id, search);
	}

	try {
		return await search();
	} catch (error) {
		if (!(error instanceof DiscordApiError && error.deniedAccess)) throw error;
		ctx.log.info("threads cannot be listed", { channelId: parent.id });

		return undefined;
	}
}

/**
 * Lists the threads under a channel, active ones first and then archived ones,
 * and stores them as channels. `threadsScannedAt` is set when the scan runs to
 * completion or Discord refuses it, so an interrupted scan is redone in full
 * and a refused one is not repeated on every sync.
 */
async function* scanThreads(ctx: SyncContext, parent: Channel): Steps {
	// Results are ordered by last activity. Once a full scan has completed, a
	// thread we already hold unchanged means everything after it is known too.
	const incremental = parent.threadsScannedAt !== null;

	const markScanned = () =>
		ctx.db
			.update(channels)
			.set({ threadsScannedAt: ctx.clock.now() })
			.where(eq(channels.id, parent.id))
			.run();

	for (const archived of [false, true]) {
		for (let offset = 0, more = true; more;) {
			const page = await listThreads(ctx, parent, { archived, offset });
			yield;

			if (!page) {
				markScanned();

				return;
			}

			const caughtUp = incremental && hasUnchangedThread(ctx.db, page.threads);
			saveThreads(ctx.db, ctx.config, parent.guildId, page.threads);
			offset += page.threads.length;
			more = page.has_more && page.threads.length > 0 && !caughtUp;

			if (more && offset > MAX_THREAD_SEARCH_OFFSET) {
				ctx.log.warn("too many threads to list them all", {
					channelId: parent.id,
					archived,
					listed: offset,
				});
				more = false;
			}
		}
	}

	markScanned();
}

function hasUnchangedThread(db: Db, threads: DiscordChannel[]) {
	const stored = new Map(
		db
			.select({ id: channels.id, lastMessageId: channels.lastMessageId })
			.from(channels)
			.where(
				inArray(
					channels.id,
					threads.map((thread) => thread.id),
				),
			)
			.all()
			.map((row) => [row.id, row.lastMessageId]),
	);

	return threads.some(
		(thread) => stored.has(thread.id) && stored.get(thread.id) === (thread.last_message_id ?? null),
	);
}

/**
 * Fetches new messages for every channel in scope that was never fetched or
 * that Discord reports a newer message for. Most recently active first, DMs
 * before guild channels.
 */
async function* headSync(ctx: SyncContext, tally: Tally, scope: SQL | undefined): Steps {
	const behind = and(
		readable,
		holdsMessages,
		or(
			isNull(channels.headSyncedAt),
			gt(channels.lastMessageId, sql`coalesce(${channels.newestSyncedId}, 0)`),
		),
		scope,
	);

	for (const channel of stillMatching(ctx.db, behind, dmsFirst, desc(channels.lastMessageId))) {
		yield* catchUp(ctx, tally, channel.id);
	}
}

/** Fetches a channel's history forward, page by page, until nothing newer is left. */
async function* catchUp(ctx: SyncContext, tally: Tally, channelId: string): Steps {
	for (let more = true; more;) {
		const page = await fetchHistoryPage(ctx, findChannel(ctx.db, channelId), "head");

		yield;

		if (page && page.stored > 0) {
			tally.newMessages += page.stored;
			tally.channels.add(channelId);
		}

		more = page?.more ?? false;
	}
}

/**
 * Forces one channel fresh, whatever the database believes about it: fetches
 * its newest messages (which also re-checks a channel marked inaccessible),
 * and for a channel with threads re-scans them and fetches theirs.
 */
async function* syncChannel(ctx: SyncContext, tally: Tally, channelId: string): Steps {
	const channel = findChannel(ctx.db, channelId);

	if (!channel.syncEnabled) {
		throw new Error(`Channel ${channelId} is excluded from sync by the configuration.`);
	}

	const hasMessages = MESSAGE_CHANNEL_TYPES.includes(channel.type);

	const hasThreads = ctx.config.syncThreads && THREAD_PARENT_TYPES.includes(channel.type);

	if (!hasMessages && !hasThreads) {
		throw new Error(`Channel ${channelId} holds no messages or threads to sync.`);
	}

	const assertReadable = () => {
		const { access } = findChannel(ctx.db, channelId);

		if (access !== "ok") {
			throw new Error(`Channel ${channelId} cannot be read: Discord reports it as ${access}.`);
		}
	};

	if (hasMessages) {
		yield* catchUp(ctx, tally, channelId);
		assertReadable();
	}

	if (hasThreads) {
		yield* scanThreads(ctx, findChannel(ctx.db, channelId));
		assertReadable();
		yield* headSync(
			ctx,
			tally,
			and(eq(channels.parentId, channelId), inArray(channels.type, THREAD_TYPES)),
		);
	}
}

function findChannel(db: Db, channelId: string) {
	const channel = db.select().from(channels).where(eq(channels.id, channelId)).get();

	if (!channel) {
		throw new Error(`Channel ${channelId} is not in the archive. Sync its guild first.`);
	}

	return channel;
}
