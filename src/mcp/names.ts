import { eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "../db";
import { channelRecipients, channels, guilds, users } from "../db/schema";
import {
	CHANNEL_TYPE,
	MESSAGE_CHANNEL_TYPES,
	THREAD_TYPES,
} from "../discord/schemas";

/**
 * The one place that turns channels and users into names. Tools never print a
 * bare id where Discord would show a name, and they all name things the same way:
 *
 *   #general                  a guild channel
 *   #dev › Fix login          a thread or forum post, under its parent
 *   @alice                    a DM (group DMs list every recipient unless named)
 */

export const CHANNEL_KIND_NAMES = [
	"dm",
	"text",
	"thread",
	"forum",
	"voice",
	"category",
] as const;

export type ChannelKind = (typeof CHANNEL_KIND_NAMES)[number];

/** Discord channel types behind each kind the tools expose. */
export const CHANNEL_KINDS: Record<ChannelKind, readonly number[]> = {
	dm: [CHANNEL_TYPE.dm, CHANNEL_TYPE.groupDm],
	text: [CHANNEL_TYPE.text, CHANNEL_TYPE.announcement],
	thread: THREAD_TYPES,
	forum: [CHANNEL_TYPE.forum, CHANNEL_TYPE.media],
	voice: [CHANNEL_TYPE.voice, CHANNEL_TYPE.stage],
	category: [CHANNEL_TYPE.category],
};

export const channelKind = (type: number) =>
	CHANNEL_KIND_NAMES.find((kind) => CHANNEL_KINDS[kind].includes(type));

/** False for forums and categories, which only contain other channels. */
export const isMessageChannel = (type: number) =>
	MESSAGE_CHANNEL_TYPES.includes(type);

const parent = alias(channels, "parent");

const recipientNames = sql<string | null>`(
	select '@' || group_concat(coalesce(${users.globalName}, ${users.username}), ', @')
	from ${channelRecipients}
	join ${users} on ${users.id} = ${channelRecipients.userId}
	where ${channelRecipients.channelId} = ${channels.id}
)`;

/**
 * Base query for channels with everything needed to name them. Callers add
 * their own `where`, `orderBy` and `limit`.
 */
export const channelRows = (db: Db) =>
	db
		.select({
			channel: channels,
			guildName: guilds.name,
			parentName: parent.name,
			recipients: recipientNames,
		})
		.from(channels)
		.leftJoin(guilds, eq(guilds.id, channels.guildId))
		.leftJoin(parent, eq(parent.id, channels.parentId));

export type ChannelRow = ReturnType<
	ReturnType<typeof channelRows>["all"]
>[number];

export type Channel = ChannelRow["channel"];

/** The channel's name on its own, as described at the top of this file. */
export function channelName({ channel, parentName, recipients }: ChannelRow) {
	const kind = channelKind(channel.type);
	if (kind === "dm") return channel.name ?? recipients ?? "@unknown-user";
	const name = channel.name ?? channel.id;
	if (kind === "category") return name;
	if (kind === "thread") return `#${parentName ?? "unknown"} › ${name}`;
	return `#${name}`;
}

/** The channel's name with where it lives: `Babel HQ #general`, `DM @alice`. */
export const channelPath = (row: ChannelRow) =>
	`${row.guildName ?? "DM"} ${channelName(row)}`;

/** The path with the id to pass to other tools: `Babel HQ #general (channel 123)`. */
export const channelRef = (row: ChannelRow) =>
	`${channelPath(row)} (channel ${row.channel.id})`;

export function loadChannels(db: Db, ids: string[]) {
	const rows = channelRows(db).where(inArray(channels.id, ids)).all();
	return new Map(rows.map((row) => [row.channel.id, row]));
}

/** channelRef for an id that may not be in the archive. */
export function channelRefOf(known: Map<string, ChannelRow>, id: string) {
	const row = known.get(id);
	return row ? channelRef(row) : `unknown channel (channel ${id})`;
}

/**
 * Lays out results that come from several channels: a header line whenever the
 * channel changes, with each result indented under it. Keeps the order of
 * `items`, so it works for any sort.
 */
export function underChannelHeaders<Item>(
	db: Db,
	items: Item[],
	channelIdOf: (item: Item) => string,
	lineOf: (item: Item) => string,
) {
	const known = loadChannels(db, [...new Set(items.map(channelIdOf))]);
	const output: string[] = [];
	let current: string | undefined;
	for (const item of items) {
		const channelId = channelIdOf(item);
		if (channelId !== current) output.push(channelRefOf(known, channelId));
		current = channelId;
		output.push(`  ${lineOf(item)}`);
	}
	return output;
}

export type User = typeof users.$inferSelect;

export const displayName = (user: Pick<User, "username" | "globalName">) =>
	user.globalName ?? user.username;

/** A user with everything needed to refer to them: `Alice (@alice_dev, user 111)`. */
export const userLabel = (user: Pick<User, "id" | "username" | "globalName">) =>
	`${displayName(user)} (@${user.username}, user ${user.id})`;

export function loadUsers(db: Db, ids: string[]) {
	const rows = db.select().from(users).where(inArray(users.id, ids)).all();
	return new Map(rows.map((user) => [user.id, user]));
}

/** Display name of a user that may not be in the archive. */
export function userName(known: Map<string, User>, id: string) {
	const user = known.get(id);
	return user ? displayName(user) : `user ${id}`;
}
