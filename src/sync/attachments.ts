import type { attachments } from "../db/schema";
import type { SyncContext } from "./context";
import { readChannel } from "./history";
import { saveMessages } from "./store";

/**
 * Getting an attachment's file from Discord, shared by the download action and
 * the background image reader.
 */

export type Attachment = typeof attachments.$inferSelect;

/** The attachment cannot be downloaded any more, now or later. */
export class AttachmentGoneError extends Error {}

/** The account lost access to the attachment's channel. This is recorded on the channel. */
export class ChannelUnreadableError extends Error {}

/** Signed CDN URLs carry their expiry as `ex`, in hexadecimal Unix seconds. */
function isExpired(url: string, now: number) {
	const expires = new URL(url).searchParams.get("ex");

	return expires !== null && Number.parseInt(expires, 16) * 1000 <= now;
}

/**
 * Fetches the attachment's message again, which returns freshly signed URLs,
 * and stores it. `pageSize` messages around it come along in the same request.
 */
async function refreshUrl(ctx: SyncContext, attachment: Attachment, pageSize: number) {
	const page = await readChannel(ctx, attachment.channelId, () =>
		ctx.discord.listMessages(attachment.channelId, { around: attachment.messageId }, pageSize),
	);

	if (!page) {
		throw new ChannelUnreadableError(
			`Channel ${attachment.channelId} can no longer be read on Discord.`,
		);
	}

	ctx.db.transaction((tx) => saveMessages(tx, page, ctx.clock.now()));

	const fresh = page
		.find((message) => message.id === attachment.messageId)
		?.attachments.find((file) => file.id === attachment.id);

	if (!fresh) {
		throw new AttachmentGoneError(
			`Attachment ${attachment.id} no longer exists on Discord: its message was deleted or edited.`,
		);
	}

	return fresh.url;
}

/** Downloads the file to `destination`, renewing its URL first when that has expired. */
export async function downloadAttachment(
	ctx: SyncContext,
	attachment: Attachment,
	destination: string,
	{ refreshPageSize = 1 } = {},
) {
	const url = isExpired(attachment.url, ctx.clock.now())
		? await refreshUrl(ctx, attachment, refreshPageSize)
		: attachment.url;

	await ctx.discord.download(url, destination);
}
