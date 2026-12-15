import { type AnyColumn, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db";
import { channels } from "../db/schema";

/** Query conditions shared by the list and search tools. */

/** Makes `%`, `_` and `\` in user text literal inside a LIKE pattern. */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, "\\$&");

/** Case-insensitive "contains" on a text column. */
export const contains = (column: AnyColumn, text: string) =>
	sql`${column} like ${`%${escapeLike(text)}%`} escape '\\'`;

/** Case-insensitive "starts with" on a text column. */
export const startsWith = (column: AnyColumn, text: string) =>
	sql`${column} like ${`${escapeLike(text)}%`} escape '\\'`;

/** Subquery of the channel ids of a guild, for `inArray(x.channelId, …)`. */
export const channelsOfGuild = (db: Db, guildId: string) =>
	db
		.select({ id: channels.id })
		.from(channels)
		.where(eq(channels.guildId, guildId));

/** Subquery of the ids of all DMs and group DMs. */
export const dmChannels = (db: Db) =>
	db.select({ id: channels.id }).from(channels).where(isNull(channels.guildId));
