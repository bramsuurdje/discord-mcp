import {
	type AnyColumn,
	and,
	eq,
	inArray,
	isNotNull,
	isNull,
	not,
	notInArray,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { SyncConfig } from "../config";
import type { Db } from "../db";
import {
	attachments,
	channelRecipients,
	channels,
	guilds,
	type MessageExtra,
	messageMentions,
	messages,
	reactions,
	roles,
	users,
} from "../db/schema";
import {
	type DiscordChannel,
	type DiscordGuild,
	type DiscordMessage,
	type DiscordRole,
	type DiscordUser,
	THREAD_TYPES,
} from "../discord/schemas";

/**
 * Writes Discord objects into the archive. Rows are upserted one statement at
 * a time inside a transaction, which keeps every write a plain "insert, or
 * update these columns" without `excluded.*` plumbing.
 *
 * Channel and guild upserts never touch sync-state columns (cursors, access,
 * scan times): those belong to the code that fetches.
 */

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Writer = Db | Tx;

type SyncFilters = Pick<
	SyncConfig,
	"includeGuilds" | "excludeGuilds" | "excludeChannels" | "syncDms"
>;

const isThread = inArray(channels.type, THREAD_TYPES);

/**
 * Recomputes `syncEnabled` for every guild and channel from the configuration.
 * It is the single place the include/exclude rules live: upserts insert new
 * rows disabled and call this in the same transaction, and the daemon calls it
 * at startup so a changed configuration applies without a sync.
 *
 * A channel is disabled when its guild is disabled (or SYNC_DMS is off, for
 * DMs), or when its id or its parent's id is excluded. Threads inherit from
 * their parent channel. Only rows whose value changes are written.
 */
export function applySyncConfig(tx: Writer, config: SyncFilters) {
	const excluded = (column: AnyColumn) =>
		sql`(${inArray(column, config.excludeChannels)}) IS TRUE`;
	const parent = alias(channels, "parent");
	const ownGuild = tx
		.select({ enabled: guilds.syncEnabled })
		.from(guilds)
		.where(eq(guilds.id, channels.guildId));
	const ownParent = tx
		.select({ enabled: parent.syncEnabled })
		.from(parent)
		.where(eq(parent.id, channels.parentId));

	const guildEnabled = sql`(${and(
		config.includeGuilds.length > 0
			? inArray(guilds.id, config.includeGuilds)
			: undefined,
		notInArray(guilds.id, config.excludeGuilds),
	)})`;
	const channelEnabled = sql`(
		CASE WHEN ${channels.guildId} IS NULL THEN ${config.syncDms ? 1 : 0}
		ELSE coalesce((${ownGuild}), 0) END
		AND NOT ${excluded(channels.id)} AND NOT ${excluded(channels.parentId)})`;
	const threadEnabled = sql`(
		coalesce((${ownParent}), 0) AND NOT ${excluded(channels.id)})`;

	const changed = (column: AnyColumn, value: SQL) =>
		sql`${column} IS NOT ${value}`;

	tx.update(guilds)
		.set({ syncEnabled: guildEnabled })
		.where(changed(guilds.syncEnabled, guildEnabled))
		.run();
	tx.update(channels)
		.set({ syncEnabled: channelEnabled })
		.where(and(not(isThread), changed(channels.syncEnabled, channelEnabled)))
		.run();
	tx.update(channels)
		.set({ syncEnabled: threadEnabled })
		.where(and(isThread, changed(channels.syncEnabled, threadEnabled)))
		.run();
}

/** Stores the account's current guilds and flags the ones it has left. */
export function saveGuilds(
	db: Db,
	config: SyncFilters,
	listed: DiscordGuild[],
	now: number,
) {
	db.transaction((tx) => {
		for (const guild of listed) {
			const row = {
				id: guild.id,
				name: guild.name,
				icon: guild.icon ?? null,
				isOwner: guild.owner,
				leftAt: null,
			};
			tx.insert(guilds)
				.values({ ...row, syncEnabled: false })
				.onConflictDoUpdate({ target: guilds.id, set: row })
				.run();
		}

		const ids = listed.map((guild) => guild.id);
		tx.update(guilds)
			.set({ leftAt: now })
			.where(and(isNull(guilds.leftAt), notInArray(guilds.id, ids)))
			.run();
		tx.update(channels)
			.set({ deletedAt: now })
			.where(
				and(
					isNull(channels.deletedAt),
					isNotNull(channels.guildId),
					notInArray(channels.guildId, ids),
				),
			)
			.run();
		applySyncConfig(tx, config);
	});
}

function upsertChannels(
	tx: Writer,
	guildId: string | null,
	listed: DiscordChannel[],
) {
	for (const channel of listed) {
		const row = {
			id: channel.id,
			guildId,
			parentId: channel.parent_id ?? null,
			type: channel.type,
			name: channel.name ?? null,
			topic: channel.topic ?? null,
			position: channel.position ?? null,
			nsfw: channel.nsfw,
			ownerId: channel.owner_id ?? null,
			archived: channel.thread_metadata?.archived ?? null,
			locked: channel.thread_metadata?.locked ?? null,
			lastMessageId: channel.last_message_id ?? null,
			deletedAt: null,
		};
		tx.insert(channels)
			.values({ ...row, syncEnabled: false })
			.onConflictDoUpdate({ target: channels.id, set: row })
			.run();
	}
}

/** Stores the open DMs and group DMs with their recipients. */
export function saveDmChannels(
	db: Db,
	config: SyncFilters,
	listed: DiscordChannel[],
	now: number,
) {
	db.transaction((tx) => {
		upsertChannels(tx, null, listed);
		saveUsers(
			tx,
			listed.flatMap((channel) => channel.recipients),
			now,
		);
		for (const channel of listed) {
			tx.delete(channelRecipients)
				.where(eq(channelRecipients.channelId, channel.id))
				.run();
			for (const user of channel.recipients) {
				tx.insert(channelRecipients)
					.values({ channelId: channel.id, userId: user.id })
					.onConflictDoNothing()
					.run();
			}
		}

		tx.update(channels)
			.set({ deletedAt: now })
			.where(
				and(
					isNull(channels.deletedAt),
					isNull(channels.guildId),
					notInArray(
						channels.id,
						listed.map((channel) => channel.id),
					),
				),
			)
			.run();
		applySyncConfig(tx, config);
	});
}

/**
 * Stores a guild's channel list and flags channels that are no longer listed
 * as deleted. Threads are never part of this list, so they follow their
 * parent in both directions: deleted with it, and restored with it when the
 * account rejoins a guild.
 */
export function saveGuildChannels(
	db: Db,
	config: SyncFilters,
	guildId: string,
	listed: DiscordChannel[],
	now: number,
) {
	db.transaction((tx) => {
		upsertChannels(tx, guildId, listed);

		const ids = listed.map((channel) => channel.id);
		const inGuild = eq(channels.guildId, guildId);
		tx.update(channels)
			.set({ deletedAt: now })
			.where(
				and(
					inGuild,
					isNull(channels.deletedAt),
					or(
						and(not(isThread), notInArray(channels.id, ids)),
						and(isThread, notInArray(channels.parentId, ids)),
					),
				),
			)
			.run();
		tx.update(channels)
			.set({ deletedAt: null })
			.where(
				and(
					inGuild,
					isThread,
					isNotNull(channels.deletedAt),
					inArray(channels.parentId, ids),
				),
			)
			.run();
		tx.update(guilds)
			.set({ channelsSyncedAt: now })
			.where(eq(guilds.id, guildId))
			.run();
		applySyncConfig(tx, config);
	});
}

export function saveRoles(
	db: Db,
	guildId: string,
	listed: DiscordRole[],
	now: number,
) {
	db.transaction((tx) => {
		tx.delete(roles).where(eq(roles.guildId, guildId)).run();
		for (const role of listed) {
			tx.insert(roles)
				.values({ ...role, guildId })
				.run();
		}
		tx.update(guilds)
			.set({ rolesSyncedAt: now })
			.where(eq(guilds.id, guildId))
			.run();
	});
}

/** Stores one page of a thread scan. `guildId` is the parent channel's guild. */
export function saveThreads(
	db: Db,
	config: SyncFilters,
	guildId: string | null,
	threads: DiscordChannel[],
) {
	db.transaction((tx) => {
		upsertChannels(tx, guildId, threads);
		applySyncConfig(tx, config);
	});
}

export function saveUsers(tx: Writer, list: DiscordUser[], now: number) {
	const unique = new Map(list.map((user) => [user.id, user]));
	for (const user of unique.values()) {
		const row = {
			id: user.id,
			username: user.username,
			globalName: user.global_name ?? null,
			avatar: user.avatar ?? null,
			bot: user.bot,
			updatedAt: now,
		};
		tx.insert(users)
			.values(row)
			.onConflictDoUpdate({ target: users.id, set: row })
			.run();
	}
}

/**
 * Stores messages with everything hanging off them: authors and mentioned
 * users, attachments, reactions and mentions. Call it inside a transaction.
 * Reactions and mentions are replaced, so an edited message stays accurate.
 * The full-text index follows through triggers on `messages`.
 */
export function saveMessages(tx: Writer, list: DiscordMessage[], now: number) {
	if (list.length === 0) return;
	saveUsers(
		tx,
		list.flatMap((message) => [message.author, ...message.mentions]),
		now,
	);

	const ids = list.map((message) => message.id);
	tx.delete(reactions).where(inArray(reactions.messageId, ids)).run();
	tx.delete(messageMentions)
		.where(inArray(messageMentions.messageId, ids))
		.run();

	for (const message of list) {
		const row = messageRow(message);
		tx.insert(messages)
			.values(row)
			.onConflictDoUpdate({ target: messages.id, set: row })
			.run();

		for (const attachment of message.attachments) {
			const attachmentRow = {
				id: attachment.id,
				messageId: message.id,
				channelId: message.channel_id,
				filename: attachment.filename,
				contentType: attachment.content_type ?? null,
				size: attachment.size,
				url: attachment.url,
				width: attachment.width ?? null,
				height: attachment.height ?? null,
				description: attachment.description ?? null,
			};
			tx.insert(attachments)
				.values(attachmentRow)
				.onConflictDoUpdate({ target: attachments.id, set: attachmentRow })
				.run();
		}
		for (const reaction of message.reactions) {
			tx.insert(reactions)
				.values({
					messageId: message.id,
					emoji: reactionKey(reaction.emoji),
					count: reaction.count,
					me: reaction.me,
				})
				.onConflictDoNothing()
				.run();
		}
		for (const user of message.mentions) {
			tx.insert(messageMentions)
				.values({ messageId: message.id, userId: user.id })
				.onConflictDoNothing()
				.run();
		}
	}
}

/** Matches the outbox reaction format: a unicode emoji, or `name:id` for a custom one. */
const reactionKey = (emoji: { id: string | null; name: string | null }) =>
	emoji.id === null ? (emoji.name ?? "") : `${emoji.name ?? ""}:${emoji.id}`;

function messageRow(message: DiscordMessage) {
	return {
		id: message.id,
		channelId: message.channel_id,
		authorId: message.author.id,
		type: message.type,
		content: message.content,
		searchExtra: searchExtra(message),
		editedAt: message.edited_timestamp
			? Date.parse(message.edited_timestamp)
			: null,
		referenceId: message.message_reference?.message_id ?? null,
		pinned: message.pinned,
		mentionEveryone: message.mention_everyone,
		flags: message.flags,
		attachmentCount: message.attachments.length,
		embedCount: message.embeds.length,
		extra: messageExtra(message),
	};
}

/** Text worth finding a message by that is not part of its content. */
function searchExtra(message: DiscordMessage): string | null {
	const parts = [
		...message.embeds.flatMap((embed) => [
			embed.author?.name,
			embed.title,
			embed.description,
			...(embed.fields ?? []).flatMap((field) => [field.name, field.value]),
			embed.footer?.text,
		]),
		...message.attachments.flatMap((file) => [file.filename, file.description]),
		message.poll?.question.text,
		...(message.poll?.answers ?? []).map((answer) => answer.poll_media.text),
		...message.sticker_items.map((sticker) => sticker.name),
		...message.message_snapshots.map((snapshot) => snapshot.message.content),
	].filter((part): part is string => Boolean(part));
	return parts.length > 0 ? parts.join("\n") : null;
}

function messageExtra(message: DiscordMessage): MessageExtra | null {
	const present = <T>(list: T[]) => (list.length > 0 ? list : undefined);
	const extra: MessageExtra = {
		embeds: present(message.embeds),
		stickers: present(message.sticker_items),
		poll: message.poll,
		components: present(message.components),
		snapshots: present(message.message_snapshots),
	};
	// Absent parts are undefined, which JSON drops: only present keys are stored.
	return Object.values(extra).some((part) => part !== undefined) ? extra : null;
}
