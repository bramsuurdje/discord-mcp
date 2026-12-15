import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, count, desc, eq, inArray, max, min, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db";
import { channelRecipients, channels, messages, users } from "../../db/schema";
import { CHANNEL_TYPE } from "../../discord/schemas";
import { contains } from "../filters";
import { fields, lines, nextPage, pageRange, plural } from "../format";
import { requireUser } from "../lookup";
import { channelRefOf, loadChannels, userLabel } from "../names";
import { limitParam, offsetParam, userParam } from "../params";
import { sentAt } from "../time";
import { type Deps, READ_ONLY, tool } from "../tool";

/** How many channels get_user names. */
const TOP_CHANNELS = 5;

/** The one-to-one DM channel with each of the given users, where one exists. */
function dmChannelIds(db: Db, userIds: string[]) {
	return new Map(
		db
			.select({
				userId: channelRecipients.userId,
				channelId: channelRecipients.channelId,
			})
			.from(channelRecipients)
			.innerJoin(channels, eq(channels.id, channelRecipients.channelId))
			.where(
				and(
					// A group DM is not "the DM with" anyone.
					eq(channels.type, CHANNEL_TYPE.dm),
					inArray(channelRecipients.userId, userIds),
				),
			)
			.all()
			.map((row) => [row.userId, row.channelId]),
	);
}

// A correlated subquery has to name its tables literally: Drizzle drops the
// table qualifier of interpolated columns in single-table selects.
const messageCount = sql<number>`(select count(*) from messages where messages.author_id = users.id)`;

export function registerUserTools(server: McpServer, deps: Deps) {
	const { db } = deps;

	server.registerTool(
		"find_users",
		{
			title: "Find users",
			description:
				"Finds people by part of their username or display name, most active first. Each line has the user id (for `author_id` and `mentions_user_id` in search_messages), how many of their messages are stored, and the DM channel with them when there is one. Next: get_user user_id=… for a profile, read_messages channel_id=<DM channel> to read the DM.",
			inputSchema: z.strictObject({
				query: z
					.string()
					.min(1)
					.describe("Part of a username or display name, case-insensitive."),
				limit: limitParam(20, 100),
				offset: offsetParam,
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ query, limit, offset }) => {
			const where = or(
				contains(users.username, query),
				contains(users.globalName, query),
			);
			const total =
				db.select({ n: count() }).from(users).where(where).get()?.n ?? 0;
			const page = db
				.select({ user: users, messages: messageCount.mapWith(Number) })
				.from(users)
				.where(where)
				.orderBy(desc(messageCount), users.id)
				.limit(limit)
				.offset(offset)
				.all();
			const dms = dmChannelIds(
				db,
				page.map((row) => row.user.id),
			);

			return lines(
				`Users matching ${JSON.stringify(query)}: ${pageRange(offset, page.length, total)}, most active first.`,
				...page.map((row) =>
					fields(
						userLabel(row.user),
						row.user.bot && "bot",
						plural(row.messages, "message"),
						dms.has(row.user.id) && `DM channel ${dms.get(row.user.id)}`,
					),
				),
				nextPage(offset, page.length, total),
			);
		}),
	);

	server.registerTool(
		"get_user",
		{
			title: "Get user",
			description:
				"Shows one person: names, whether they are a bot, how many of their messages are stored and when the first and last were sent, the channels they are most active in, and the DM channel with them. Next: search_messages author_id=… for what they wrote, read_messages channel_id=<DM channel> for the DM.",
			inputSchema: z.strictObject({
				user_id: userParam("The user to show. Find ids with find_users."),
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ user_id }) => {
			const user = requireUser(db, user_id);
			const byUser = eq(messages.authorId, user.id);
			const stored = db
				.select({
					n: count(),
					first: min(messages.id),
					last: max(messages.id),
				})
				.from(messages)
				.where(byUser)
				.get();
			const topChannels = db
				.select({ channelId: messages.channelId, n: count() })
				.from(messages)
				.where(byUser)
				.groupBy(messages.channelId)
				.orderBy(desc(sql`count(*)`))
				.limit(TOP_CHANNELS)
				.all();
			const channelNames = loadChannels(
				db,
				topChannels.map((row) => row.channelId),
			);
			const dm = dmChannelIds(db, [user.id]).get(user.id);

			return lines(
				fields(userLabel(user), user.bot && "bot"),
				user.avatar &&
					`Avatar: https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`,
				`Messages: ${fields(
					`${plural(stored?.n ?? 0, "message")} stored`,
					stored?.first && `first ${sentAt(stored.first)}`,
					stored?.last && `last ${sentAt(stored.last)} UTC`,
				)}`,
				dm
					? `DM: channel ${dm} (read_messages channel_id=${dm})`
					: "DM: none in the archive",
				topChannels.length > 0 &&
					`Most active in: ${fields(
						...topChannels.map(
							(row) =>
								`${channelRefOf(channelNames, row.channelId)} ${plural(row.n, "message")}`,
						),
					)}`,
			);
		}),
	);
}
