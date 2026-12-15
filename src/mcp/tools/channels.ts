import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, count, desc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { channelRecipients, channels, messages, users } from "../../db/schema";
import {
	byLastActivity,
	headStatus,
	historyStatus,
	lastActivity,
	storedMessages,
	syncMarker,
} from "../coverage";
import { contains } from "../filters";
import { fields, lines, nextPage, pageRange, plural } from "../format";
import { requireChannel, requireGuild } from "../lookup";
import {
	CHANNEL_KIND_NAMES,
	CHANNEL_KINDS,
	channelKind,
	channelName,
	channelPath,
	channelRef,
	channelRows,
	isMessageChannel,
	loadUsers,
	userLabel,
	userName,
} from "../names";
import { idParam, limitParam, offsetParam } from "../params";
import { sentRange } from "../time";
import { type Deps, READ_ONLY, tool } from "../tool";

/** How many authors get_channel names. */
const TOP_AUTHORS = 5;

export function registerChannelTools(server: McpServer, deps: Deps) {
	const { db } = deps;

	server.registerTool(
		"list_channels",
		{
			title: "List channels",
			description:
				"Lists channels, DMs and threads, most recently active first, with their stored message count and last activity. DMs are named after their recipients (`@alice`), threads after their parent (`#dev › Fix login`). A trailing note marks channels that are not fully archived: history still being fetched, no access, excluded from sync, or newer messages waiting on Discord. Combine the filters freely. Next: read_messages channel_id=… to read one, get_channel for details, sync channel_id=… to refresh one.",
			inputSchema: z.strictObject({
				guild_id: idParam("Only channels of this guild.").optional(),
				kind: z
					.enum(CHANNEL_KIND_NAMES)
					.optional()
					.describe(
						"Only this kind: dm (DMs and group DMs), text (text and announcement channels), thread (threads and forum posts), forum, voice, category.",
					),
				parent_id: idParam(
					"Only children of this channel: the threads of a text or forum channel, or the channels of a category.",
				).optional(),
				query: z
					.string()
					.min(1)
					.optional()
					.describe(
						"Part of the channel name, case-insensitive. For DMs: part of a recipient's username or display name.",
					),
				limit: limitParam(50, 200),
				offset: offsetParam,
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ guild_id, kind, parent_id, query, limit, offset }) => {
			if (guild_id) requireGuild(db, guild_id);
			if (parent_id) requireChannel(db, parent_id);

			const where = and(
				guild_id ? eq(channels.guildId, guild_id) : undefined,
				kind ? inArray(channels.type, [...CHANNEL_KINDS[kind]]) : undefined,
				parent_id ? eq(channels.parentId, parent_id) : undefined,
				query
					? or(
							contains(channels.name, query),
							inArray(
								channels.id,
								db
									.select({ id: channelRecipients.channelId })
									.from(channelRecipients)
									.innerJoin(users, eq(users.id, channelRecipients.userId))
									.where(
										or(
											contains(users.username, query),
											contains(users.globalName, query),
										),
									),
							),
						)
					: undefined,
			);

			const total =
				db.select({ n: count() }).from(channels).where(where).get()?.n ?? 0;
			const page = channelRows(db)
				.where(where)
				.orderBy(byLastActivity, channels.id)
				.limit(limit)
				.offset(offset)
				.all();
			const messageCounts = new Map(
				db
					.select({ channelId: messages.channelId, n: count() })
					.from(messages)
					.where(
						inArray(
							messages.channelId,
							page.map((row) => row.channel.id),
						),
					)
					.groupBy(messages.channelId)
					.all()
					.map((row) => [row.channelId, row.n]),
			);

			return lines(
				`Channels ${pageRange(offset, page.length, total)}, most recently active first. Times are UTC.`,
				...page.map((row) => {
					const { channel } = row;
					return fields(
						`${guild_id ? channelName(row) : channelPath(row)} (channel ${channel.id})`,
						channelKind(channel.type) ?? `type ${channel.type}`,
						isMessageChannel(channel.type) &&
							plural(messageCounts.get(channel.id) ?? 0, "message"),
						lastActivity(channel),
						channel.archived && "archived",
						syncMarker(channel),
					);
				}),
				nextPage(offset, page.length, total),
			);
		}),
	);

	server.registerTool(
		"get_channel",
		{
			title: "Get channel",
			description:
				"Shows one channel, DM or thread in detail: where it lives, topic, recipients of a DM, how many messages are stored and over which dates, whether its history is complete, how fresh it is, its threads and its most active authors. Use it to judge how much to trust the archive for a channel before answering from it. Next: read_messages channel_id=…, or sync channel_id=… when it is stale.",
			inputSchema: z.strictObject({
				channel_id: idParam("The channel, DM or thread to describe."),
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ channel_id }) => {
			const row = requireChannel(db, channel_id);
			const { channel } = row;
			const stored = storedMessages(db, channel_id);
			const threadCount =
				db
					.select({ n: count() })
					.from(channels)
					.where(eq(channels.parentId, channel_id))
					.get()?.n ?? 0;
			const recipients = db
				.select({ user: users })
				.from(channelRecipients)
				.innerJoin(users, eq(users.id, channelRecipients.userId))
				.where(eq(channelRecipients.channelId, channel_id))
				.all();
			const topAuthors = db
				.select({ authorId: messages.authorId, n: count() })
				.from(messages)
				.where(eq(messages.channelId, channel_id))
				.groupBy(messages.authorId)
				.orderBy(desc(sql`count(*)`))
				.limit(TOP_AUTHORS)
				.all();
			const authors = loadUsers(
				db,
				topAuthors.map((author) => author.authorId),
			);
			const readable = isMessageChannel(channel.type);

			return lines(
				fields(
					channelRef(row),
					channelKind(channel.type) ?? `type ${channel.type}`,
					channel.nsfw && "nsfw",
					channel.archived && "archived",
					channel.locked && "locked",
				),
				channel.guildId !== null &&
					`Guild: ${row.guildName} (guild ${channel.guildId})`,
				channel.parentId !== null &&
					`Parent: ${row.parentName} (channel ${channel.parentId})`,
				channel.topic && `Topic: ${channel.topic}`,
				recipients.length > 0 &&
					`Recipients: ${fields(...recipients.map(({ user }) => userLabel(user)))}`,
				readable &&
					`Messages: ${fields(
						`${plural(stored.n, "message")} stored`,
						stored.oldest &&
							stored.newest &&
							sentRange(stored.oldest, stored.newest),
					)}`,
				readable && `History: ${historyStatus(channel)}.`,
				readable && `Freshness: ${headStatus(channel)}.`,
				threadCount > 0 &&
					`Children: ${plural(threadCount, "thread or channel")} (list_channels parent_id=${channel.id})`,
				topAuthors.length > 0 &&
					`Top authors: ${fields(...topAuthors.map((author) => `${userName(authors, author.authorId)} (user ${author.authorId}) ${plural(author.n, "message")}`))}`,
			);
		}),
	);
}
