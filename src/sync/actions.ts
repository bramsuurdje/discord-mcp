import { join, relative } from "node:path";
import { and, eq, lte, sql } from "drizzle-orm";
import {
	completeOutbox,
	type OutboxKind,
	type OutboxPayload,
	type OutboxResult,
} from "../db/outbox";
import { attachments, messages, reactions } from "../db/schema";
import { msToSnowflake } from "../lib/snowflake";
import type { SyncContext } from "./context";
import { saveMessages } from "./store";

/**
 * Outbox actions that are a single exchange with Discord: everything except
 * `sync`, which the daemon runs step by step (see run.ts).
 *
 * `handlers` is keyed by kind, so adding an action to OUTBOX_ACTIONS fails to
 * compile here until it is handled. A handler that throws fails its outbox
 * item with the error message; the daemon takes care of that.
 */

export type ActionKind = Exclude<OutboxKind, "sync">;

/** The part of an outbox row an action needs, with `payload` tied to `kind`. */
export type ActionItem<K extends ActionKind = ActionKind> = {
	[P in K]: {
		id: number;
		kind: P;
		payload: OutboxPayload<P>;
		createdAt: number;
	};
}[K];

type Handlers = {
	[K in ActionKind]: (
		ctx: SyncContext,
		payload: OutboxPayload<K>,
		item: { id: number; createdAt: number },
	) => Promise<OutboxResult<K>>;
};

/**
 * Deterministic per outbox item, so a send that is retried after a crash or a
 * timeout is recognised by Discord (`enforce_nonce`) and not posted twice.
 * Shaped like a snowflake, which is what Discord's own clients send.
 */
const sendNonce = (item: { id: number; createdAt: number }) =>
	String(BigInt(msToSnowflake(item.createdAt)) + BigInt(item.id % 2 ** 22));

/** Signed CDN URLs carry their expiry as `ex`, in hexadecimal Unix seconds. */
function isExpired(url: string, now: number) {
	const expires = new URL(url).searchParams.get("ex");
	return expires !== null && Number.parseInt(expires, 16) * 1000 <= now;
}

/** A file name that cannot escape its directory, whatever the uploader called it. */
const safeFilename = (name: string) =>
	name.replace(/[^\w.-]/g, "_").replace(/^\.+/, "") || "file";

/** Fetches the attachment's message again, which returns freshly signed URLs, and stores it. */
async function refreshAttachmentUrl(
	ctx: SyncContext,
	attachment: typeof attachments.$inferSelect,
) {
	const [message] = await ctx.discord.listMessages(
		attachment.channelId,
		{ around: attachment.messageId },
		1,
	);
	const fresh =
		message?.id === attachment.messageId
			? message.attachments.find((file) => file.id === attachment.id)
			: undefined;
	if (!message || !fresh) {
		throw new Error(
			`Attachment ${attachment.id} no longer exists on Discord: its message was deleted or edited.`,
		);
	}
	ctx.db.transaction((tx) => saveMessages(tx, [message], ctx.clock.now()));
	return fresh.url;
}

const handlers: Handlers = {
	// The channel cursors are left alone: the message is picked up again by the
	// next head sync, and moving them here could hide messages sent in between.
	async send_message(ctx, payload, item) {
		const message = await ctx.discord.createMessage(payload.channelId, {
			content: payload.content,
			nonce: sendNonce(item),
			replyToMessageId: payload.replyToMessageId,
		});
		ctx.db.transaction((tx) => saveMessages(tx, [message], ctx.clock.now()));
		return { messageId: message.id };
	},

	async edit_message(ctx, payload) {
		const message = await ctx.discord.editMessage(
			payload.channelId,
			payload.messageId,
			payload.content,
		);
		ctx.db.transaction((tx) => saveMessages(tx, [message], ctx.clock.now()));
		return {};
	},

	async delete_message(ctx, payload) {
		await ctx.discord.deleteMessage(payload.channelId, payload.messageId);
		ctx.db
			.update(messages)
			.set({ deletedAt: ctx.clock.now() })
			.where(eq(messages.id, payload.messageId))
			.run();
		return {};
	},

	async add_reaction(ctx, { channelId, messageId, emoji }) {
		await ctx.discord.addReaction(channelId, messageId, emoji);
		ctx.db
			.insert(reactions)
			.values({ messageId, emoji, count: 1, me: true })
			.onConflictDoUpdate({
				target: [reactions.messageId, reactions.emoji],
				set: { count: sql`${reactions.count} + 1`, me: true },
				setWhere: eq(reactions.me, false),
			})
			.run();
		return {};
	},

	async remove_reaction(ctx, { channelId, messageId, emoji }) {
		await ctx.discord.removeReaction(channelId, messageId, emoji);
		const reaction = and(
			eq(reactions.messageId, messageId),
			eq(reactions.emoji, emoji),
		);
		ctx.db.transaction((tx) => {
			tx.update(reactions)
				.set({ count: sql`${reactions.count} - 1`, me: false })
				.where(and(reaction, eq(reactions.me, true)))
				.run();
			tx.delete(reactions)
				.where(and(reaction, lte(reactions.count, 0)))
				.run();
		});
		return {};
	},

	async download_attachment(ctx, { attachmentId }) {
		const attachment = ctx.db
			.select()
			.from(attachments)
			.where(eq(attachments.id, attachmentId))
			.get();
		if (!attachment) {
			throw new Error(`Attachment ${attachmentId} is not in the archive.`);
		}
		if (
			attachment.localPath !== null &&
			(await Bun.file(join(ctx.config.dataDir, attachment.localPath)).exists())
		) {
			return { localPath: attachment.localPath };
		}

		const url = isExpired(attachment.url, ctx.clock.now())
			? await refreshAttachmentUrl(ctx, attachment)
			: attachment.url;
		const destination = join(
			ctx.config.attachmentsDir,
			attachmentId,
			safeFilename(attachment.filename),
		);
		await ctx.discord.download(url, destination);

		const localPath = relative(ctx.config.dataDir, destination);
		ctx.db
			.update(attachments)
			.set({ localPath, downloadedAt: ctx.clock.now() })
			.where(eq(attachments.id, attachmentId))
			.run();
		return { localPath };
	},
};

/** Performs a claimed action and marks it done. Throws when it fails. */
export async function executeAction<K extends ActionKind>(
	ctx: SyncContext,
	item: ActionItem<K>,
) {
	const result = await handlers[item.kind](ctx, item.payload, item);
	completeOutbox(ctx.db, item, result);
	ctx.log.info("action done", { id: item.id, kind: item.kind });
}
