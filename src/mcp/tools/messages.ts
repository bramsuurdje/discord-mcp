import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	and,
	asc,
	count,
	desc,
	eq,
	gt,
	gte,
	inArray,
	like,
	lt,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { z } from "zod";
import { messageMentions, messages } from "../../db/schema";
import { headStatus, historyStatus, storedMessages } from "../coverage";
import { channelsOfGuild, dmChannels } from "../filters";
import { fields, fmtTime, lines, nextPage, oneLine, pageRange, plural } from "../format";
import {
	requireChannel,
	requireGuild,
	requireMessage,
	requireMessageChannel,
	requireUser,
} from "../lookup";
import {
	formatTranscript,
	jumpLink,
	loadMessageDetails,
	messageBody,
	messageDetailLines,
	messageHead,
	referenceVerb,
} from "../message-view";
import { channelRef, underChannelHeaders, userLabel } from "../names";
import { idParam, limitParam, offsetParam, timeParam, userParam } from "../params";
import { compileSearchQuery, SEARCH_GRAMMAR } from "../search-query";
import { parseTimePoint, pointId, sentAfter, sentAt, sentBefore, sentRange } from "../time";
import { type Deps, READ_ONLY, ToolError, tool } from "../tool";

const FTS = sql`messages_fts`;

/** The best matching passage, with the matched words between « and ». */
const SNIPPET = sql<string>`snippet(messages_fts, -1, '«', '»', '…', 24)`;

/**
 * Whether that passage comes from the message's images. FTS5 does not say which
 * column it picked, but the same call on `image_text` (column 2) then gives the
 * same passage.
 */
const SNIPPET_IN_IMAGE = sql<
	number | null
>`${SNIPPET} = snippet(messages_fts, 2, '«', '»', '…', 24)`;

export function registerMessageTools(server: McpServer, deps: Deps) {
	const { db } = deps;

	server.registerTool(
		"read_messages",
		{
			title: "Read messages",
			description:
				"Reads a channel, DM or thread as a transcript, oldest message first. Without a position it returns the latest messages. `before` pages backwards, `after` pages forwards (add `before` to bound the range), `around` shows the context of a message or moment. Each line is `[message id] HH:MM author: content`, under a header per day, followed by indented lines for the reply target, files (`[file <attachment id>]`), embeds and reactions. Under an image, `text in image` is text read from the picture and `AI description` is what a vision model says it shows; both are cut to one line and only there once the image has been read. The output ends with the cursors for the older and newer page, or says that the stored history ends there and whether more exists on Discord. Next: get_message for one message in full, get_attachment for a file, sync channel_id=… when newer messages are missing.",
			inputSchema: z.strictObject({
				channel_id: idParam("The channel, DM or thread to read. Find it with list_channels."),
				before: timeParam("Read messages sent before this point.").optional(),
				after: timeParam("Read messages sent after this point.").optional(),
				around: timeParam(
					"Read the messages around this point, half before and half from it onwards. Cannot be combined with `before` or `after`.",
				).optional(),
				limit: limitParam(50, 200),
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ channel_id, limit, ...position }) => {
			const row = requireMessageChannel(db, channel_id);

			if (position.around && (position.before || position.after)) {
				throw new ToolError(
					"`around` cannot be combined with `before` or `after`. Use `around` for context, or `after` plus `before` for a range.",
				);
			}

			const before = position.before ? parseTimePoint("before", position.before) : undefined;

			const after = position.after ? parseTimePoint("after", position.after) : undefined;

			const around = position.around ? parseTimePoint("around", position.around) : undefined;

			const inChannel = eq(messages.channelId, channel_id);

			const select = (bound: SQL | undefined) =>
				db.select().from(messages).where(and(inChannel, bound));

			/** The `n` newest messages within the bound, oldest first. */
			const newest = (bound: SQL | undefined, n: number) =>
				select(bound).orderBy(desc(messages.id)).limit(n).all().reverse();

			/** The `n` oldest messages within the bound. */
			const oldest = (bound: SQL | undefined, n: number) =>
				select(bound).orderBy(asc(messages.id)).limit(n).all();

			const half = Math.floor(limit / 2);

			const rows = around
				? [
						...newest(lt(messages.id, pointId(around)), half),
						...oldest(gte(messages.id, pointId(around)), limit - half),
					]
				: after
					? oldest(
							and(sentAfter(messages.id, after), before && sentBefore(messages.id, before)),
							limit,
						)
					: newest(before && sentBefore(messages.id, before), limit);

			const { channel } = row;
			const history = `History: ${historyStatus(channel)}.`;
			const freshness = `Freshness: ${headStatus(channel)}.`;
			const first = rows[0];
			const last = rows.at(-1);

			if (!first || !last) {
				const stored = storedMessages(db, channel_id);

				return lines(
					`${channelRef(row)} · no stored messages in that range.`,
					stored.oldest && stored.newest
						? `Stored: ${plural(stored.n, "message")}, ${sentRange(stored.oldest, stored.newest)}.`
						: "Nothing is stored for this channel yet.",
					history,
					freshness,
				);
			}

			const exists = (bound: SQL) => select(bound).limit(1).get() !== undefined;
			const hasOlder = exists(lt(messages.id, first.id));
			const hasNewer = exists(gt(messages.id, last.id));

			return lines(
				`${channelRef(row)} · ${plural(rows.length, "message")} · ${sentRange(first.id, last.id)}`,
				formatTranscript(rows, loadMessageDetails(db, rows)),
				"",
				hasOlder ? `Older: before=${first.id}` : `Oldest stored message reached. ${history}`,
				hasNewer ? `Newer: after=${last.id}` : `Newest stored message reached. ${freshness}`,
			);
		}),
	);

	server.registerTool(
		"search_messages",
		{
			title: "Search messages",
			description: `Finds messages across the whole archive, or inside a guild, channel or DM. With \`query\` it is a full-text search over message text, embed text, attachment filenames, and the text in images and their AI descriptions; without \`query\` it lists the messages matching the filters, which answers "what happened since yesterday" (\`after=1d\`) or "who mentioned me" (\`mentions_user_id=me\`). ${SEARCH_GRAMMAR} Results are grouped under the channel they are in, one line per message: \`[message id] date time author: snippet\`, with matches between « and ». A snippet that starts with \`(in image)\` comes from an image of the message, not from what the author wrote. Only what has been synced can be found: call sync first when recent messages matter. Next: read_messages channel_id=… around=<message id> for the conversation around a hit, get_message for one hit in full.`,
			inputSchema: z.strictObject({
				query: z
					.string()
					.optional()
					.describe(
						"What to search for, in the query grammar of this tool. Omit to browse by filters only.",
					),
				guild_id: idParam("Only messages in this guild.").optional(),
				channel_id: idParam("Only messages in this channel, DM or thread.").optional(),
				author_id: userParam("Only messages written by this user.").optional(),
				mentions_user_id: userParam("Only messages that mention this user.").optional(),
				dms_only: z.boolean().optional().describe("True to search only DMs and group DMs."),
				has: z
					.enum(["attachment", "embed", "link"])
					.optional()
					.describe("Only messages that have a file, an embed, or a URL."),
				pinned: z
					.boolean()
					.optional()
					.describe("True for pinned messages only, false to exclude them."),
				before: timeParam("Only messages sent before this point.").optional(),
				after: timeParam("Only messages sent after this point.").optional(),
				sort: z
					.enum(["relevance", "newest", "oldest"])
					.optional()
					.describe(
						"Order of the results. Default: relevance with a query, newest without. relevance needs a query.",
					),
				limit: limitParam(20, 100),
				offset: offsetParam,
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ query, limit, offset, ...filter }) => {
			if (filter.guild_id) requireGuild(db, filter.guild_id);

			if (filter.channel_id) requireChannel(db, filter.channel_id);
			const match = query?.trim() ? compileSearchQuery(query) : undefined;
			const sort = filter.sort ?? (match ? "relevance" : "newest");

			if (sort === "relevance" && !match) {
				throw new ToolError(
					"sort=relevance needs a `query`. Use sort=newest or sort=oldest to browse by filters.",
				);
			}

			const where = and(
				match ? sql`messages_fts MATCH ${match}` : undefined,
				filter.channel_id ? eq(messages.channelId, filter.channel_id) : undefined,
				filter.guild_id
					? inArray(messages.channelId, channelsOfGuild(db, filter.guild_id))
					: undefined,
				filter.dms_only ? inArray(messages.channelId, dmChannels(db)) : undefined,
				filter.author_id ? eq(messages.authorId, requireUser(db, filter.author_id).id) : undefined,
				filter.mentions_user_id
					? inArray(
							messages.id,
							db
								.select({ id: messageMentions.messageId })
								.from(messageMentions)
								.where(eq(messageMentions.userId, requireUser(db, filter.mentions_user_id).id)),
						)
					: undefined,
				filter.has === "attachment" ? gt(messages.attachmentCount, 0) : undefined,
				filter.has === "embed" ? gt(messages.embedCount, 0) : undefined,
				filter.has === "link"
					? or(like(messages.content, "%http://%"), like(messages.content, "%https://%"))
					: undefined,
				filter.pinned === undefined ? undefined : eq(messages.pinned, filter.pinned),
				filter.before
					? sentBefore(messages.id, parseTimePoint("before", filter.before))
					: undefined,
				filter.after ? sentAfter(messages.id, parseTimePoint("after", filter.after)) : undefined,
			);

			// The full-text index is only joined when there is something to match.
			const ftsJoin = sql`messages_fts.rowid = ${messages.id}`;
			let counting = db.select({ n: count() }).from(messages).$dynamic();

			let selecting = db
				.select({
					message: messages,
					snippet: match ? SNIPPET : sql<null>`null`,
					inImage: match ? SNIPPET_IN_IMAGE : sql<null>`null`,
				})
				.from(messages)
				.$dynamic();

			if (match) {
				counting = counting.innerJoin(FTS, ftsJoin);
				selecting = selecting.innerJoin(FTS, ftsJoin);
			}

			const total = counting.where(where).get()?.n ?? 0;

			const hits = selecting
				.where(where)
				.orderBy(
					...(sort === "relevance"
						? [sql`bm25(messages_fts)`, desc(messages.id)]
						: [sort === "newest" ? desc(messages.id) : asc(messages.id)]),
				)
				.limit(limit)
				.offset(offset)
				.all();

			if (hits.length === 0) {
				return total === 0
					? "No stored messages match. Loosen the filters or the query (fewer words, `word*`, `a OR b`), or call sync if the messages may be newer than the archive."
					: `No more results: only ${plural(total, "message")} match.`;
			}

			const details = loadMessageDetails(
				db,
				hits.map((hit) => hit.message),
			);

			const hitLine = ({ message, snippet, inImage }: (typeof hits)[number]) => {
				const body = oneLine(
					snippet === null ? messageBody(message, details.render) : details.render(snippet),
					300,
				);

				const parts = fields(
					message.attachmentCount > 0 && plural(message.attachmentCount, "file"),
					message.embedCount > 0 && plural(message.embedCount, "embed"),
				);

				const shown = inImage ? `(in image) ${body}` : body || "(no text)";

				return `${messageHead(message, details, sentAt(message.id), shown)}${parts && ` [${parts}]`}`;
			};

			return lines(
				`Messages ${pageRange(offset, hits.length, total)}, by ${sort}. Times are UTC.`,
				...underChannelHeaders(db, hits, (hit) => hit.message.channelId, hitLine),
				nextPage(offset, hits.length, total),
			);
		}),
	);

	server.registerTool(
		"get_message",
		{
			title: "Get message",
			description:
				"Shows one message in full: untruncated content, the message it replies to, every file with its attachment id, all the text read from its images (`text in image`) and what a vision model says they show (`AI description`), embeds in full, reactions (custom emoji as `name:id`, the form the react tool takes), and a discord.com link that opens it in Discord. Use it after read_messages or search_messages when a line was truncated or you need the details. Next: read_messages around=<message id> for the conversation, get_attachment for a file.",
			inputSchema: z.strictObject({
				message_id: idParam(
					"The message to show: the id in square brackets in read_messages and search_messages output.",
				),
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ message_id }) => {
			const message = requireMessage(db, message_id);
			const channel = requireChannel(db, message.channelId);
			const details = loadMessageDetails(db, [message]);
			const author = details.authors.get(message.authorId);

			const target =
				message.referenceId === null ? undefined : details.referenced.get(message.referenceId);

			return lines(
				`Message ${message.id} in ${channelRef(channel)}`,
				`From: ${fields(
					author ? userLabel(author) : `user ${message.authorId}`,
					author?.bot && "bot",
				)}`,
				`Sent: ${fields(
					`${sentAt(message.id)} UTC`,
					message.pinned && "pinned",
					message.editedAt !== null && `edited ${fmtTime(message.editedAt)}`,
					message.deletedAt !== null && `deleted on Discord, noticed ${fmtTime(message.deletedAt)}`,
				)}`,
				`Link: ${jumpLink(channel.channel, message.id)}`,
				message.referenceId !== null &&
					`↳ ${referenceVerb(message)} ${
						target
							? messageHead(
									target,
									details,
									sentAt(target.id),
									oneLine(messageBody(target, details.render), 300),
								)
							: `message ${message.referenceId} (not in the archive)`
					}`,
				"",
				messageBody(message, details.render) || "(no text)",
				"",
				...messageDetailLines(message, details, true),
			);
		}),
	);
}
