import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db";
import {
	cancelOutbox,
	getOutboxItem,
	type OutboxPayload,
} from "../../db/outbox";
import { OUTBOX_STATUS, outbox } from "../../db/schema";
import { unreadableReason } from "../coverage";
import { fmtCount, lines, nextPage, pageRange } from "../format";
import {
	getAccount,
	requireGuild,
	requireMessage,
	requireMessageChannel,
} from "../lookup";
import { channelPath } from "../names";
import {
	follow,
	loadOutboxNames,
	outboxLine,
	outcome,
	submit,
} from "../outbox";
import { idParam, limitParam, offsetParam, waitParam } from "../params";
import { type Deps, queues, READ_ONLY, ToolError, tool } from "../tool";

/** How long message actions wait for the daemon: they are one request each. */
const ACTION_WAIT_MS = 15_000;

const MAX_CONTENT_LENGTH = 2000;

const contentParam = z
	.string()
	.describe(
		`The message text, at most ${fmtCount(MAX_CONTENT_LENGTH)} characters. Discord markdown works. Mention a user as <@user_id> and a channel as <#channel_id>.`,
	);

function checkContent(content: string) {
	if (content.trim() === "") {
		throw new ToolError("`content` is empty. A message needs some text.");
	}
	if (content.length > MAX_CONTENT_LENGTH) {
		throw new ToolError(
			`\`content\` is ${fmtCount(content.length)} characters; Discord allows ${fmtCount(MAX_CONTENT_LENGTH)}. Shorten it or send it as several messages.`,
		);
	}
}

/** A channel the account can post in, as far as the archive knows. */
function requireWritableChannel(db: Db, channelId: string) {
	const row = requireMessageChannel(db, channelId);
	const { channel } = row;
	if (channel.access !== "ok" || channel.deletedAt !== null) {
		throw new ToolError(
			`${channelPath(row)} cannot be written to: ${channel.access === "forbidden" ? "the account has no access to it" : "it no longer exists on Discord"}.`,
		);
	}
	return row;
}

/** A message the archived account wrote itself: the only ones it may change. */
function requireOwnMessage(db: Db, messageId: string, verb: string) {
	const message = requireMessage(db, messageId);
	if (message.authorId !== getAccount(db).accountId) {
		throw new ToolError(
			`Message ${messageId} was not written by the archived account, so it cannot be ${verb}. Only the account's own messages can be changed.`,
		);
	}
	if (message.deletedAt !== null) {
		throw new ToolError(`Message ${messageId} is already deleted on Discord.`);
	}
	return message;
}

export function registerActionTools(server: McpServer, deps: Deps) {
	const { db } = deps;

	server.registerTool(
		"sync",
		{
			title: "Sync with Discord",
			description:
				"Fetches new messages from Discord into the archive. Nothing is fetched automatically, so call this before answering questions about recent activity. Scope: one channel (`channel_id`, a request or two, takes seconds), one guild (`guild_id`), or everything when neither is given (also refreshes the guild, channel and DM lists; can take minutes). The daemon makes one request per second. The call waits up to `wait_seconds` and reports the number of new messages; a longer sync continues in the background, and `status` and `list_outbox` show its progress. Asking again for a sync that is already queued joins it instead of queueing another.",
			inputSchema: z.strictObject({
				channel_id: idParam("Sync only this channel, DM or thread.").optional(),
				guild_id: idParam("Sync only the channels of this guild.").optional(),
				wait_seconds: waitParam(20),
			}),
			annotations: queues({ destructive: false, idempotent: true }),
		},
		tool(deps, async ({ channel_id, guild_id, wait_seconds }) => {
			if (channel_id && guild_id) {
				throw new ToolError(
					"Pass `channel_id` or `guild_id`, not both. Pass neither to sync everything.",
				);
			}
			if (channel_id) {
				const row = requireMessageChannel(db, channel_id);
				const reason = unreadableReason(row.channel);
				if (reason) {
					throw new ToolError(
						`${channelPath(row)} cannot be synced: ${reason}.`,
					);
				}
			}
			if (guild_id) {
				const guild = requireGuild(db, guild_id);
				if (guild.leftAt !== null || !guild.syncEnabled) {
					throw new ToolError(
						`${guild.name} cannot be synced: ${guild.leftAt !== null ? "the account is no longer a member" : "it is excluded from sync"}.`,
					);
				}
			}
			const scope: OutboxPayload<"sync">["scope"] = channel_id
				? { type: "channel", channelId: channel_id }
				: guild_id
					? { type: "guild", guildId: guild_id }
					: { type: "all" };

			const running = db
				.select({ id: outbox.id })
				.from(outbox)
				.where(
					and(
						eq(outbox.kind, "sync"),
						inArray(outbox.status, ["pending", "processing"]),
					),
				)
				.all()
				.flatMap(({ id }) => getOutboxItem(db, id) ?? [])
				.find(
					(item) =>
						item.kind === "sync" && Bun.deepEquals(item.payload.scope, scope),
				);
			const item = running
				? await follow(deps, running.id, wait_seconds * 1000)
				: await submit(deps, "sync", { scope }, wait_seconds * 1000);
			return outcome(deps, item);
		}),
	);

	server.registerTool(
		"send_message",
		{
			title: "Send message",
			description:
				"Sends a message as the archived account to a channel, thread or DM that is already in the archive, optionally as a reply. It cannot open a new DM: that is deliberate. The message is queued and normally sent within a few seconds; the result has the new message id. If it is still queued when the call returns, do not send it again: check list_outbox.",
			inputSchema: z.strictObject({
				channel_id: idParam(
					"The channel, thread or DM to send to. Find it with list_channels.",
				),
				content: contentParam,
				reply_to_message_id: idParam(
					"Send as a reply to this message, which must be in the same channel.",
				).optional(),
			}),
			annotations: queues({ destructive: false, idempotent: false }),
		},
		tool(deps, async ({ channel_id, content, reply_to_message_id }) => {
			const row = requireWritableChannel(db, channel_id);
			checkContent(content);
			if (
				reply_to_message_id &&
				requireMessage(db, reply_to_message_id).channelId !== channel_id
			) {
				throw new ToolError(
					`Message ${reply_to_message_id} is not in ${channelPath(row)}. A reply has to go to the channel of the message it replies to.`,
				);
			}
			const item = await submit(
				deps,
				"send_message",
				{
					channelId: channel_id,
					content,
					replyToMessageId: reply_to_message_id,
				},
				ACTION_WAIT_MS,
			);
			return outcome(deps, item);
		}),
	);

	server.registerTool(
		"edit_message",
		{
			title: "Edit message",
			description:
				"Replaces the text of a message the archived account wrote itself. Messages by other people cannot be edited. Queued and normally applied within a few seconds.",
			inputSchema: z.strictObject({
				message_id: idParam(
					"The message to edit. It must be the account's own.",
				),
				content: contentParam,
			}),
			annotations: queues({ destructive: true, idempotent: true }),
		},
		tool(deps, async ({ message_id, content }) => {
			const message = requireOwnMessage(db, message_id, "edited");
			checkContent(content);
			const item = await submit(
				deps,
				"edit_message",
				{ channelId: message.channelId, messageId: message_id, content },
				ACTION_WAIT_MS,
			);
			return outcome(deps, item);
		}),
	);

	server.registerTool(
		"delete_message",
		{
			title: "Delete message",
			description:
				"Deletes a message the archived account wrote itself from Discord. This cannot be undone. Messages by other people cannot be deleted. Queued and normally applied within a few seconds.",
			inputSchema: z.strictObject({
				message_id: idParam(
					"The message to delete. It must be the account's own.",
				),
			}),
			annotations: queues({ destructive: true, idempotent: true }),
		},
		tool(deps, async ({ message_id }) => {
			const message = requireOwnMessage(db, message_id, "deleted");
			const item = await submit(
				deps,
				"delete_message",
				{ channelId: message.channelId, messageId: message_id },
				ACTION_WAIT_MS,
			);
			return outcome(deps, item);
		}),
	);

	server.registerTool(
		"react",
		{
			title: "React to message",
			description:
				"Adds a reaction of the archived account to a message, or removes it again with `remove=true`. Queued and normally applied within a few seconds.",
			inputSchema: z.strictObject({
				message_id: idParam("The message to react to."),
				emoji: z
					.string()
					.min(1)
					.describe(
						"The emoji character itself (👍), or `name:id` for a custom emoji, as get_message shows it under [reactions].",
					),
				remove: z
					.boolean()
					.default(false)
					.describe(
						"True to remove the account's reaction instead of adding it.",
					),
			}),
			annotations: queues({ destructive: false, idempotent: true }),
		},
		tool(deps, async ({ message_id, emoji, remove }) => {
			// A bare word is an emoji name, not an emoji: Discord would reject it.
			if (/^:?\w+:?$/.test(emoji)) {
				throw new ToolError(
					`${JSON.stringify(emoji)} is an emoji name. Pass the emoji character itself (👍), or \`name:id\` for a custom emoji.`,
				);
			}
			const message = requireMessage(db, message_id);
			const item = await submit(
				deps,
				remove ? "remove_reaction" : "add_reaction",
				{ channelId: message.channelId, messageId: message_id, emoji },
				ACTION_WAIT_MS,
			);
			return outcome(deps, item);
		}),
	);

	server.registerTool(
		"list_outbox",
		{
			title: "List outbox",
			description:
				"Lists the actions queued for Discord (sync, send, edit, delete, react, attachment downloads), newest first, with their status and their result or error. Use it to follow an action that was still pending when its tool returned, or to see what was sent recently. Next: cancel_outbox outbox_id=… withdraws one that has not started.",
			inputSchema: z.strictObject({
				status: z
					.enum(OUTBOX_STATUS)
					.optional()
					.describe("Only items with this status."),
				limit: limitParam(20, 100),
				offset: offsetParam,
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ status, limit, offset }) => {
			const where = status ? eq(outbox.status, status) : undefined;
			const total =
				db.select({ n: count() }).from(outbox).where(where).get()?.n ?? 0;
			const items = db
				.select({ id: outbox.id })
				.from(outbox)
				.where(where)
				.orderBy(desc(outbox.id))
				.limit(limit)
				.offset(offset)
				.all()
				.flatMap(({ id }) => getOutboxItem(db, id) ?? []);
			const names = loadOutboxNames(db, items);
			const now = Date.now();

			return lines(
				`Outbox ${pageRange(offset, items.length, total)}, newest first. Times are UTC.`,
				...items.map((item) => outboxLine(item, names, now)),
				nextPage(offset, items.length, total),
			);
		}),
	);

	server.registerTool(
		"cancel_outbox",
		{
			title: "Cancel queued action",
			description:
				"Withdraws a queued action before the daemon starts it. An action that is already running or finished cannot be cancelled. Find the id with list_outbox.",
			inputSchema: z.strictObject({
				outbox_id: z
					.number()
					.int()
					.positive()
					.describe("The outbox id: the number after # in list_outbox."),
			}),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		tool(deps, ({ outbox_id }) => {
			if (cancelOutbox(db, outbox_id)) return `Cancelled outbox #${outbox_id}.`;
			const item = getOutboxItem(db, outbox_id);
			throw new ToolError(
				item
					? `Outbox #${outbox_id} is already ${item.status} and cannot be cancelled.`
					: `There is no outbox item ${outbox_id}. Use list_outbox to find it.`,
			);
		}),
	);
}
