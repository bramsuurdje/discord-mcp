import { count, eq, max, min, sql } from "drizzle-orm";
import type { Db } from "../db";
import { messages } from "../db/schema";
import { isNewer } from "../lib/snowflake";
import { fmtTimeAgo } from "./format";
import type { Account } from "./lookup";
import { type Channel, isMessageChannel } from "./names";
import { sentAt, sentOn } from "./time";

/**
 * How much of Discord the archive actually holds. There is no automatic
 * polling, so every tool that shows data also has to say how complete and how
 * fresh it is. These are the shared words for that.
 */

/**
 * discord-sync refreshes its heartbeat every 10 seconds. Older than this and it
 * is treated as down: the same limit as its own healthcheck (src/sync/healthcheck.ts).
 */
const HEARTBEAT_STALE_MS = 60_000;

export type DaemonHealth =
	| { state: "running" }
	| { state: "rate_limited"; until: number }
	| { state: "down" }
	| { state: "stopped"; reason: string };

export function daemonHealth(account: Account, now = Date.now()): DaemonHealth {
	if (account.fatalError) {
		return { state: "stopped", reason: account.fatalError };
	}

	// The heartbeat keeps going while the daemon waits out a rate limit.
	if (now - account.heartbeatAt > HEARTBEAT_STALE_MS) return { state: "down" };

	return account.rateLimitedUntil !== null && account.rateLimitedUntil > now
		? { state: "rate_limited", until: account.rateLimitedUntil }
		: { state: "running" };
}

/** Why the daemon cannot fetch a channel's messages, if it cannot. */
export function unreadableReason(channel: Channel) {
	if (!channel.syncEnabled) return "excluded from sync";

	if (channel.access === "forbidden") return "no access";

	if (channel.access === "not_found" || channel.deletedAt !== null) {
		return "deleted on Discord";
	}

	return undefined;
}

/** True when Discord reported a newer message than the newest one stored. */
export const isBehind = (channel: Channel) =>
	channel.lastMessageId !== null &&
	(channel.newestSyncedId === null || isNewer(channel.lastMessageId, channel.newestSyncedId));

/** Short marker for channel lists. Undefined when the channel is fully archived. */
export function syncMarker(channel: Channel) {
	if (!isMessageChannel(channel.type)) return undefined;
	const reason = unreadableReason(channel);

	if (reason) return reason;

	if (!channel.backfillComplete) {
		return channel.oldestSyncedId === null
			? "not synced yet"
			: `history back to ${sentOn(channel.oldestSyncedId)} only`;
	}

	return isBehind(channel) ? "newer messages on Discord" : undefined;
}

/** Completes "History: …": how far back the stored messages of a channel go. */
export function historyStatus(channel: Channel) {
	if (channel.backfillComplete) {
		return "complete, stored back to the first message of the channel";
	}

	const reason = unreadableReason(channel);

	return reason
		? `incomplete, and older messages will not be fetched (${reason})`
		: "incomplete, older messages exist on Discord and are still being fetched (status shows the progress)";
}

/** Completes "Freshness: …": whether Discord may hold newer messages than stored. */
export function headStatus(channel: Channel, now = Date.now()) {
	const reason = unreadableReason(channel);

	if (reason) return `newer messages will not be fetched (${reason})`;
	const sync = `call sync channel_id=${channel.id}`;

	if (isBehind(channel)) {
		return `Discord has newer messages than stored, ${sync} to fetch them`;
	}

	return channel.headSyncedAt === null
		? `never synced, ${sync} to fetch new messages`
		: `last synced ${fmtTimeAgo(channel.headSyncedAt, now)}, ${sync} to check for newer messages`;
}

type Activity = Pick<Channel, "lastMessageId" | "newestSyncedId">;

/** Id of the latest message known for a channel, stored or only reported by Discord. */
export const lastActivityId = ({ lastMessageId, newestSyncedId }: Activity) =>
	lastMessageId !== null && (newestSyncedId === null || isNewer(lastMessageId, newestSyncedId))
		? lastMessageId
		: newestSyncedId;

/** `last 2026-12-15 18:20`, a field for lists. */
export function lastActivity(activity: Activity) {
	const id = lastActivityId(activity);

	return id === null ? undefined : `last ${sentAt(id)}`;
}

/** Sort comparator matching lastActivityId: most recently active first. */
export function mostActiveFirst(a: Activity, b: Activity) {
	const idA = BigInt(lastActivityId(a) ?? 0);
	const idB = BigInt(lastActivityId(b) ?? 0);

	return idA === idB ? 0 : idB > idA ? 1 : -1;
}

/** ORDER BY expression matching lastActivityId, for a query on `channels`. */
export const byLastActivity = sql`max(coalesce(channels.last_message_id, 0), coalesce(channels.newest_synced_id, 0)) desc`;

/** Number of stored messages of a channel and the ids of the oldest and newest one. */
export const storedMessages = (db: Db, channelId: string) =>
	db
		.select({ n: count(), oldest: min(messages.id), newest: max(messages.id) })
		.from(messages)
		.where(eq(messages.channelId, channelId))
		.get() ?? { n: 0, oldest: null, newest: null };
