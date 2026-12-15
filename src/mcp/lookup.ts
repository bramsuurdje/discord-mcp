import { eq } from "drizzle-orm";
import type { Db } from "../db";
import {
	attachments,
	channels,
	guilds,
	messages,
	syncState,
	users,
} from "../db/schema";
import {
	channelKind,
	channelPath,
	channelRows,
	isMessageChannel,
} from "./names";
import { ToolError } from "./tool";

/**
 * Fetch-or-explain lookups. Each returns the row, or throws a ToolError that
 * names the tool to use to find a valid id.
 */

/** The archived account and the daemon's state. */
export function getAccount(db: Db) {
	const account = db.select().from(syncState).get();
	if (!account) {
		throw new ToolError(
			"The archive is empty: discord-sync has not logged in to Discord yet. Start it and wait for the first sync.",
		);
	}
	return account;
}

export type Account = ReturnType<typeof getAccount>;

export function requireGuild(db: Db, id: string) {
	const guild = db.select().from(guilds).where(eq(guilds.id, id)).get();
	if (!guild) {
		throw new ToolError(
			`Guild ${id} is not in the archive. Use list_guilds to find it.`,
		);
	}
	return guild;
}

export function requireChannel(db: Db, id: string) {
	const row = channelRows(db).where(eq(channels.id, id)).get();
	if (!row) {
		throw new ToolError(
			`Channel ${id} is not in the archive. Use list_channels to find it.`,
		);
	}
	return row;
}

/** A channel that can hold messages: not a category or a forum. */
export function requireMessageChannel(db: Db, id: string) {
	const row = requireChannel(db, id);
	if (!isMessageChannel(row.channel.type)) {
		throw new ToolError(
			`${channelPath(row)} is a ${channelKind(row.channel.type) ?? "channel of an unknown type"} and holds no messages of its own. Use list_channels parent_id=${id} to see the channels and threads inside it.`,
		);
	}
	return row;
}

export function requireMessage(db: Db, id: string) {
	const message = db.select().from(messages).where(eq(messages.id, id)).get();
	if (!message) {
		throw new ToolError(
			`Message ${id} is not in the archive. Use search_messages or read_messages to find it; if it is recent, call sync first.`,
		);
	}
	return message;
}

export function requireAttachment(db: Db, id: string) {
	const attachment = db
		.select()
		.from(attachments)
		.where(eq(attachments.id, id))
		.get();
	if (!attachment) {
		throw new ToolError(
			`Attachment ${id} is not in the archive. Use list_attachments to find it.`,
		);
	}
	return attachment;
}

/** Resolves a user parameter: a user id, or `me` for the archived account. */
export const resolveUserId = (db: Db, user: string) =>
	user === "me" ? getAccount(db).accountId : user;

export function requireUser(db: Db, user: string) {
	const id = resolveUserId(db, user);
	const row = db.select().from(users).where(eq(users.id, id)).get();
	if (!row) {
		throw new ToolError(
			`User ${id} is not in the archive. Use find_users to find them.`,
		);
	}
	return row;
}
