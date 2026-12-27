import { sql } from "drizzle-orm";
import { index, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { bool, int, snowflake } from "./columns";

/**
 * The SQLite schema is the contract between the two processes:
 * discord-sync is the only writer of Discord data, discord-mcp reads it and
 * only ever writes to `outbox`.
 *
 * Conventions: ids are snowflakes, timestamps are Unix milliseconds, and a
 * message's send time is derived from its id (see snowflakeMs) rather than stored.
 * The full-text index `messages_fts` and the `messages_view` convenience view
 * are defined in drizzle/0001_search.sql and redefined in drizzle/0002_image_text.sql.
 */

/** Single row (id = 1) describing the synced account and the health of the sync daemon. */
export const syncState = sqliteTable("sync_state", {
	id: int("id").primaryKey(),
	accountId: snowflake("account_id").notNull(),
	username: text("username").notNull(),
	globalName: text("global_name"),
	/** When this database was first linked to the account. */
	createdAt: int("created_at").notNull(),
	/** Updated by the daemon while it runs; a stale value means it is down. */
	heartbeatAt: int("heartbeat_at").notNull(),
	/** Last time the guild list and DM list were refreshed. */
	discoveredAt: int("discovered_at"),
	requestCount: int("request_count").notNull().default(0),
	rateLimitCount: int("rate_limit_count").notNull().default(0),
	/** Set while the daemon is waiting out a 429. */
	rateLimitedUntil: int("rate_limited_until"),
	lastError: text("last_error"),
	lastErrorAt: int("last_error_at"),
	/** Set when the daemon stopped for good, e.g. the token was rejected. */
	fatalError: text("fatal_error"),
});

export const guilds = sqliteTable("guilds", {
	id: snowflake("id").primaryKey(),
	name: text("name").notNull(),
	icon: text("icon"),
	isOwner: bool("is_owner").notNull(),
	/** False when the guild is excluded by SYNC_INCLUDE_GUILDS / SYNC_EXCLUDE_GUILDS. */
	syncEnabled: bool("sync_enabled").notNull(),
	/** Set when the account is no longer a member. Archived data is kept. */
	leftAt: int("left_at"),
	channelsSyncedAt: int("channels_synced_at"),
	rolesSyncedAt: int("roles_synced_at"),
});

export const roles = sqliteTable(
	"roles",
	{
		id: snowflake("id").primaryKey(),
		guildId: snowflake("guild_id").notNull(),
		name: text("name").notNull(),
		color: int("color").notNull(),
		position: int("position").notNull(),
	},
	(t) => [index("roles_guild_idx").on(t.guildId)],
);

/** Why a channel's messages cannot be read, if at all. */
export const CHANNEL_ACCESS = ["ok", "forbidden", "not_found"] as const;

/**
 * Guild channels, DMs, group DMs and threads. Threads point at their parent
 * channel through `parentId`; regular channels point at their category.
 */
export const channels = sqliteTable(
	"channels",
	{
		id: snowflake("id").primaryKey(),
		/** Null for DMs and group DMs. */
		guildId: snowflake("guild_id"),
		parentId: snowflake("parent_id"),
		/** Discord channel type, see CHANNEL_TYPE in src/discord. */
		type: int("type").notNull(),
		/** Null for one-to-one DMs: use channel_recipients for a display name. */
		name: text("name"),
		topic: text("topic"),
		position: int("position"),
		nsfw: bool("nsfw").notNull().default(false),
		/** Thread creator or group DM owner. */
		ownerId: snowflake("owner_id"),
		/** Threads only. */
		archived: bool("archived"),
		locked: bool("locked"),
		/** Newest message id as last reported by Discord. Compare with newestSyncedId. */
		lastMessageId: snowflake("last_message_id"),
		/** Set when Discord stopped listing the channel. Archived data is kept. */
		deletedAt: int("deleted_at"),

		// --- sync state, owned by discord-sync ---
		/** False when excluded by configuration. */
		syncEnabled: bool("sync_enabled").notNull(),
		access: text("access", { enum: CHANNEL_ACCESS }).notNull().default("ok"),
		/** Newest and oldest message ids stored for this channel; everything in between is stored. */
		newestSyncedId: snowflake("newest_synced_id"),
		oldestSyncedId: snowflake("oldest_synced_id"),
		/** True once history has been fetched all the way back to the first message. */
		backfillComplete: bool("backfill_complete").notNull().default(false),
		/** Last time new messages were fetched. */
		headSyncedAt: int("head_synced_at"),
		/** Last completed scan for threads under this channel. */
		threadsScannedAt: int("threads_scanned_at"),
	},
	(t) => [index("channels_guild_idx").on(t.guildId), index("channels_parent_idx").on(t.parentId)],
);

/** Members of DMs and group DMs, excluding the synced account itself. */
export const channelRecipients = sqliteTable(
	"channel_recipients",
	{
		channelId: snowflake("channel_id").notNull(),
		userId: snowflake("user_id").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.channelId, t.userId] }),
		index("channel_recipients_user_idx").on(t.userId),
	],
);

/** Every user seen as a message author, mention or DM recipient. */
export const users = sqliteTable("users", {
	id: snowflake("id").primaryKey(),
	username: text("username").notNull(),
	globalName: text("global_name"),
	avatar: text("avatar"),
	bot: bool("bot").notNull().default(false),
	updatedAt: int("updated_at").notNull(),
});

/**
 * Rich message parts that are rarely queried, stored as raw Discord JSON.
 * Only the keys present on the message are set.
 */
export type MessageExtra = {
	embeds?: unknown[];
	stickers?: unknown[];
	poll?: unknown;
	components?: unknown[];
	/** Forwarded messages. */
	snapshots?: unknown[];
};

export const messages = sqliteTable(
	"messages",
	{
		id: snowflake("id").primaryKey(),
		channelId: snowflake("channel_id").notNull(),
		authorId: snowflake("author_id").notNull(),
		/** Discord message type: 0 default, 19 reply, 7 member join, ... */
		type: int("type").notNull(),
		content: text("content").notNull(),
		/**
		 * Searchable text that is not in `content`: embed text, attachment names,
		 * poll questions, forwarded content. Null when there is none.
		 */
		searchExtra: text("search_extra"),
		/**
		 * Searchable text read from the message's images: the `ocrText` and
		 * `aiDescription` of its attachments. Null when there is none.
		 */
		imageText: text("image_text"),
		editedAt: int("edited_at"),
		/** The message this one replies to or forwards. */
		referenceId: snowflake("reference_id"),
		pinned: bool("pinned").notNull(),
		mentionEveryone: bool("mention_everyone").notNull(),
		flags: int("flags").notNull(),
		attachmentCount: int("attachment_count").notNull(),
		embedCount: int("embed_count").notNull(),
		extra: text("extra", { mode: "json" }).$type<MessageExtra>(),
		/** Set when we know the message was deleted on Discord. */
		deletedAt: int("deleted_at"),
	},
	(t) => [
		index("messages_channel_idx").on(t.channelId, t.id),
		index("messages_author_idx").on(t.authorId, t.id),
	],
);

/**
 * The images discord-sync reads: attachments of these content types that Discord
 * gave dimensions for. Without dimensions it could not decode the file either.
 */
export const READABLE_IMAGE_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"image/avif",
];

export const attachments = sqliteTable(
	"attachments",
	{
		id: snowflake("id").primaryKey(),
		messageId: snowflake("message_id").notNull(),
		channelId: snowflake("channel_id").notNull(),
		filename: text("filename").notNull(),
		contentType: text("content_type"),
		size: int("size").notNull(),
		/** Signed CDN URL. It expires, so downloads go through the outbox. */
		url: text("url").notNull(),
		width: int("width"),
		height: int("height"),
		/** Alt text. */
		description: text("description"),
		/** Path relative to DATA_DIR once downloaded. */
		localPath: text("local_path"),
		downloadedAt: int("downloaded_at"),

		// --- images only, owned by src/sync/images.ts ---
		/** Text read from the image. Null until it is read, empty when there is none. */
		ocrText: text("ocr_text"),
		/** What a vision model says the image shows. Null until asked, empty when it had no answer. */
		aiDescription: text("ai_description"),
		/** Why the image can never be read, e.g. it is gone from Discord. It is not tried again. */
		imageError: text("image_error"),
	},
	(t) => [index("attachments_message_idx").on(t.messageId)],
);

export const reactions = sqliteTable(
	"reactions",
	{
		messageId: snowflake("message_id").notNull(),
		/** A unicode emoji, or `name:id` for custom emoji. */
		emoji: text("emoji").notNull(),
		count: int("count").notNull(),
		/** Whether the synced account reacted. */
		me: bool("me").notNull(),
	},
	(t) => [primaryKey({ columns: [t.messageId, t.emoji] })],
);

/** Users mentioned by a message, for "who pinged me" queries. */
export const messageMentions = sqliteTable(
	"message_mentions",
	{
		messageId: snowflake("message_id").notNull(),
		userId: snowflake("user_id").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.messageId, t.userId] }),
		index("message_mentions_user_idx").on(t.userId, t.messageId),
	],
);

export const OUTBOX_STATUS = ["pending", "processing", "done", "failed", "cancelled"] as const;

/**
 * Everything that needs a request to Discord on behalf of an MCP client.
 * discord-mcp inserts rows, discord-sync executes them in order through its
 * rate limiter. `kind`, `payload` and `result` are typed in src/db/outbox.ts.
 */
export const outbox = sqliteTable(
	"outbox",
	{
		// SQLite assigns the next rowid when NULL is inserted into an INTEGER PRIMARY KEY.
		id: int("id")
			.primaryKey()
			.$defaultFn(() => sql`NULL`),
		kind: text("kind").notNull(),
		payload: text("payload", { mode: "json" }).notNull(),
		status: text("status", { enum: OUTBOX_STATUS }).notNull().default("pending"),
		result: text("result", { mode: "json" }),
		error: text("error"),
		createdAt: int("created_at").notNull(),
		startedAt: int("started_at"),
		completedAt: int("completed_at"),
	},
	(t) => [index("outbox_status_idx").on(t.status, t.id)],
);
