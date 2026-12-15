import { and, desc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { Db } from "../db";
import { channels } from "../db/schema";
import { DiscordApiError, MESSAGE_PAGE_SIZE } from "../discord/client";
import { MESSAGE_CHANNEL_TYPES } from "../discord/schemas";
import { isNewer } from "../lib/snowflake";
import type { SyncContext } from "./context";
import { saveMessages } from "./store";

/**
 * Message history, one page (one request) at a time.
 *
 * `newestSyncedId` and `oldestSyncedId` bound a range in which every message is
 * stored. Head sync extends it forward with `after`, backfill extends it
 * backward with `before`, and the first request for a channel takes the newest
 * page and sets both. The range only ever grows from its edges, so it cannot
 * get a gap.
 */

export type Channel = typeof channels.$inferSelect;

/** Channels the configuration and Discord both allow us to read. */
export const readable = and(
	eq(channels.syncEnabled, true),
	eq(channels.access, "ok"),
	isNull(channels.deletedAt),
);

export const holdsMessages = inArray(channels.type, MESSAGE_CHANNEL_TYPES);

/** DMs before guild channels. */
export const dmsFirst = desc(sql`${channels.guildId} IS NULL`);

/**
 * Runs a read against a channel. A 403 or 404 is how inaccessible channels are
 * discovered: it is recorded in `channels.access`, which takes the channel out
 * of all automatic work, and `undefined` is returned.
 */
export async function readChannel<T>(
	ctx: SyncContext,
	channelId: string,
	read: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		const access = inaccessible(error);
		if (!access) throw error;
		ctx.db
			.update(channels)
			.set({ access })
			.where(eq(channels.id, channelId))
			.run();
		ctx.log.info("channel is not readable", { channelId, access });
		return undefined;
	}
}

/** How Discord says "you cannot read this": the access value to record, if the error is one. */
export function inaccessible(error: unknown) {
	if (!(error instanceof DiscordApiError)) return undefined;
	if (error.status === 403) return "forbidden" as const;
	if (error.status === 404) return "not_found" as const;
	return undefined;
}

const newerOf = (a: string | null, b: string | null) =>
	a !== null && b !== null ? (isNewer(a, b) ? a : b) : (a ?? b);

/**
 * Fetches and stores one page of a channel's history and advances its cursors,
 * in one transaction.
 *
 * Returns the number of messages stored and whether a head sync has more to
 * fetch, or `undefined` when the channel turned out to be inaccessible.
 */
export async function fetchHistoryPage(
	ctx: SyncContext,
	channel: Channel,
	direction: "head" | "backfill",
): Promise<{ stored: number; more: boolean } | undefined> {
	const cursor =
		direction === "head" ? channel.newestSyncedId : channel.oldestSyncedId;
	const position =
		cursor === null
			? {}
			: direction === "head"
				? { after: cursor }
				: { before: cursor };

	const page = await readChannel(ctx, channel.id, () =>
		ctx.discord.listMessages(channel.id, position),
	);
	if (!page) return undefined;

	const now = ctx.clock.now();
	const full = page.length === MESSAGE_PAGE_SIZE;
	const newest = page[0]?.id ?? null;
	const oldest = page.at(-1)?.id ?? null;

	// Only `after` pages can leave newer messages unfetched.
	const more = "after" in position && full;

	const cursors =
		"before" in position
			? { oldestSyncedId: oldest ?? cursor, backfillComplete: !full }
			: {
					headSyncedAt: now,
					oldestSyncedId: channel.oldestSyncedId ?? oldest,
					// Once caught up, everything up to Discord's last_message_id is stored,
					// even if that message itself was deleted. Without this the channel
					// would look behind, and be fetched again, on every sync.
					newestSyncedId: more
						? newest
						: newerOf(newest ?? cursor, channel.lastMessageId),
					// The first page reaches back to the first message only when it is not full.
					...(cursor === null && { backfillComplete: !full }),
				};

	ctx.db.transaction((tx) => {
		saveMessages(tx, page, now);
		tx.update(channels)
			.set({ access: "ok", ...cursors })
			.where(eq(channels.id, channel.id))
			.run();
	});
	ctx.log.debug("stored history page", {
		channelId: channel.id,
		direction,
		messages: page.length,
	});
	return { stored: page.length, more };
}

/**
 * The channel whose history to deepen next. Ordering by the oldest stored
 * message, newest first, deepens the whole archive evenly back through time
 * instead of draining one channel at a time. Never-fetched channels come last.
 * `skip` holds channels whose backfill recently failed.
 */
export function nextBackfillChannel(db: Db, skip: string[]) {
	return db
		.select()
		.from(channels)
		.where(
			and(
				readable,
				holdsMessages,
				eq(channels.backfillComplete, false),
				notInArray(channels.id, skip),
			),
		)
		.orderBy(dmsFirst, desc(channels.oldestSyncedId))
		.limit(1)
		.get();
}
