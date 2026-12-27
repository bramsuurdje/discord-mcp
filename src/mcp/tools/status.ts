import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, count, eq, gt, inArray, isNotNull, max, min, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
	attachments,
	channels,
	guilds,
	messages,
	outbox,
	READABLE_IMAGE_TYPES,
} from "../../db/schema";
import { MESSAGE_CHANNEL_TYPES } from "../../discord/schemas";
import {
	byLastActivity,
	daemonHealth,
	isBehind,
	lastActivity,
	mostActiveFirst,
	syncMarker,
	unreadableReason,
} from "../coverage";
import {
	fields,
	fmtAgo,
	fmtClock,
	fmtCount,
	fmtDate,
	fmtTimeAgo,
	lines,
	nextPage,
	pageRange,
	plural,
} from "../format";
import { type Account, getAccount } from "../lookup";
import { CHANNEL_KINDS, channelRef, channelRows, displayName } from "../names";
import { limitParam, offsetParam } from "../params";
import { sentOn } from "../time";
import { type Deps, READ_ONLY, tool } from "../tool";

const DAY_MS = 86_400_000;

const NO_ACTIVITY = { lastMessageId: null, newestSyncedId: null };

/** How many channels that are still backfilling `status` names. */
const BACKFILL_SHOWN = 8;

function daemonLine(account: Account, now: number) {
	const health = daemonHealth(account, now);
	const heartbeat = `heartbeat ${fmtAgo(account.heartbeatAt, now)}`;

	switch (health.state) {
		case "running":
			return `Daemon: running · ${heartbeat}`;
		case "rate_limited":
			return `Daemon: running, rate limited by Discord until ${fmtClock(health.until)} (${fmtAgo(health.until, now)}) · ${heartbeat}`;
		case "down":
			return `Daemon: DOWN · last ${heartbeat}. Nothing is being synced and queued actions will not run until discord-sync is started.`;
		case "stopped":
			return `Daemon: STOPPED · ${health.reason}. Nothing is being synced and queued actions will not run until discord-sync is fixed and restarted.`;
	}
}

export function registerStatusTools(server: McpServer, deps: Deps) {
	const { db } = deps;

	server.registerTool(
		"status",
		{
			title: "Archive status",
			description:
				"Start here. Shows whose Discord account is archived, whether the sync daemon is running, when the last full sync finished, how much is stored (guilds, channels, messages, date range), how many images have been read, how far the history backfill is, and how many actions are queued. Call it again to follow a running sync. Next: list_guilds or list_channels to browse, search_messages to find something, sync to fetch new messages.",
			inputSchema: z.strictObject({}),
			annotations: READ_ONLY,
		},
		tool(deps, () => {
			const now = Date.now();
			const account = getAccount(db);

			const guildCount = db.select({ n: count() }).from(guilds).get()?.n ?? 0;

			const channelsByType = new Map(
				db
					.select({ type: channels.type, n: count() })
					.from(channels)
					.groupBy(channels.type)
					.all()
					.map((row) => [row.type, row.n]),
			);

			const channelCount = (types: readonly number[]) =>
				types.reduce((sum, type) => sum + (channelsByType.get(type) ?? 0), 0);

			const stored = db
				.select({
					n: count(),
					oldest: min(messages.id),
					newest: max(messages.id),
				})
				.from(messages)
				.get();

			// Reading and describing are separate settings of the daemon that are not
			// known here, so this only counts what is there.
			const images = db
				.select({
					n: count(),
					read: count(attachments.ocrText),
					unreadable: count(
						sql`case when ${attachments.ocrText} is null then ${attachments.imageError} end`,
					),
					described: count(sql`nullif(${attachments.aiDescription}, '')`),
				})
				.from(attachments)
				.where(
					and(
						inArray(attachments.contentType, READABLE_IMAGE_TYPES),
						isNotNull(attachments.width),
						isNotNull(attachments.height),
					),
				)
				.get();

			const messageChannels = db
				.select()
				.from(channels)
				.where(inArray(channels.type, MESSAGE_CHANNEL_TYPES))
				.all();

			const readable = messageChannels.filter((channel) => !unreadableReason(channel));

			const backfilling = readable.filter((channel) => !channel.backfillComplete);

			const behind = readable.filter(isBehind);

			const backfillingShown = channelRows(db)
				.where(
					inArray(
						channels.id,
						backfilling
							.toSorted(mostActiveFirst)
							.slice(0, BACKFILL_SHOWN)
							.map((channel) => channel.id),
					),
				)
				.orderBy(byLastActivity)
				.all();

			const queued = new Map(
				db
					.select({ status: outbox.status, n: count() })
					.from(outbox)
					.where(
						or(
							inArray(outbox.status, ["pending", "processing"]),
							and(eq(outbox.status, "failed"), gt(outbox.createdAt, now - DAY_MS)),
						),
					)
					.groupBy(outbox.status)
					.all()
					.map((row) => [row.status, row.n]),
			);

			return lines(
				`Account: ${displayName(account)} (@${account.username}, user id ${account.accountId})`,
				daemonLine(account, now),
				account.lastError !== null &&
					account.lastErrorAt !== null &&
					`Last error: ${fmtTimeAgo(account.lastErrorAt, now)} · ${account.lastError}`,
				`Requests to Discord: ${fmtCount(account.requestCount)} · rate limited ${fmtCount(account.rateLimitCount)} times`,
				account.discoveredAt === null
					? "Last full sync: none finished yet. The first sync is still running."
					: `Last full sync: ${fmtTimeAgo(account.discoveredAt, now)}. Messages sent since then are only stored for channels synced later.`,
				`Archive: ${fields(
					plural(guildCount, "guild"),
					`${plural(channelCount([...channelsByType.keys()]), "channel")} (${plural(channelCount(CHANNEL_KINDS.dm), "DM")}, ${plural(channelCount(CHANNEL_KINDS.thread), "thread")})`,
					plural(stored?.n ?? 0, "message"),
					stored?.oldest && stored.newest && `${sentOn(stored.oldest)} → ${sentOn(stored.newest)}`,
				)}`,
				images !== undefined &&
					images.n > 0 &&
					`Images: ${fields(
						`text read from ${fmtCount(images.read)} of ${fmtCount(images.n)}`,
						`${fmtCount(images.n - images.read - images.unreadable)} not read yet`,
						`${fmtCount(images.unreadable)} unreadable`,
						`${fmtCount(images.described)} with an AI description`,
					)}`,
				`History backfill: ${fields(
					`${fmtCount(readable.length - backfilling.length)} of ${plural(readable.length, "readable message channel")} complete`,
					messageChannels.length > readable.length &&
						`${fmtCount(messageChannels.length - readable.length)} excluded, inaccessible or deleted`,
				)}`,
				backfilling.length > 0 &&
					`Still fetching history (${backfillingShown.length} of ${fmtCount(backfilling.length)}, most active first):`,
				...backfillingShown.map((row) => `  ${channelRef(row)} · ${syncMarker(row.channel)}`),
				behind.length > 0 &&
					`Freshness: ${plural(behind.length, "channel")} had newer messages on Discord than stored at the last full sync. Call sync to catch up.`,
				`Outbox: ${fields(
					`${queued.get("pending") ?? 0} pending`,
					`${queued.get("processing") ?? 0} running`,
					`${queued.get("failed") ?? 0} failed in the last 24h`,
				)} (list_outbox for details)`,
				"All times are UTC.",
			);
		}),
	);

	server.registerTool(
		"list_guilds",
		{
			title: "List guilds",
			description:
				"Lists the Discord servers (guilds) in the archive with their channel count, stored message count and last activity, most recently active first. Direct messages are summarised on the last line. Next: list_channels guild_id=… to see a guild's channels, or search_messages guild_id=… to search inside it.",
			inputSchema: z.strictObject({
				limit: limitParam(100, 200),
				offset: offsetParam,
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ limit, offset }) => {
			const channelStats = new Map(
				db
					.select({
						guildId: channels.guildId,
						channels: count(),
						lastMessageId: max(channels.lastMessageId),
						newestSyncedId: max(channels.newestSyncedId),
					})
					.from(channels)
					.groupBy(channels.guildId)
					.all()
					.map((row) => [row.guildId, row]),
			);

			const messageCounts = new Map(
				db
					.select({ guildId: channels.guildId, n: count() })
					.from(messages)
					.innerJoin(channels, eq(channels.id, messages.channelId))
					.groupBy(channels.guildId)
					.all()
					.map((row) => [row.guildId, row.n]),
			);

			// A null guild id is the group of all DMs.
			const activity = (guildId: string | null) => channelStats.get(guildId) ?? NO_ACTIVITY;

			const describe = (guildId: string | null) => {
				const stats = channelStats.get(guildId);

				return fields(
					plural(stats?.channels ?? 0, "channel"),
					plural(messageCounts.get(guildId) ?? 0, "message"),
					stats && lastActivity(stats),
				);
			};

			// Discord caps an account at 200 guilds, so they are sorted here.
			const all = db
				.select()
				.from(guilds)
				.all()
				.toSorted((a, b) => mostActiveFirst(activity(a.id), activity(b.id)));

			const page = all.slice(offset, offset + limit);

			return lines(
				`Guilds ${pageRange(offset, page.length, all.length)}, most recently active first. Times are UTC.`,
				...page.map((guild) =>
					fields(
						`${guild.name} (guild ${guild.id})`,
						describe(guild.id),
						guild.leftAt !== null && `left ${fmtDate(guild.leftAt)}`,
						!guild.syncEnabled && "excluded from sync",
					),
				),
				`Direct messages · ${describe(null)} · list_channels kind=dm`,
				nextPage(offset, page.length, all.length),
			);
		}),
	);
}
