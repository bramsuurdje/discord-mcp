import { inArray } from "drizzle-orm";
import type { Db } from "../db";
import {
	enqueue,
	type OutboxItem,
	type OutboxKind,
	type OutboxPayload,
	waitForOutbox,
} from "../db/outbox";
import { guilds } from "../db/schema";
import { daemonHealth } from "./coverage";
import { fields, fmtAgo, fmtTimeAgo, oneLine, plural } from "./format";
import { getAccount } from "./lookup";
import { jumpLink } from "./message-view";
import { channelPath, loadChannels } from "./names";
import { type Deps, ToolError } from "./tool";

/**
 * The write path. discord-mcp never calls Discord: a write tool queues an
 * outbox item, waits a bounded time for discord-sync to execute it, and reports
 * what actually happened. list_outbox shows the same items with the same words.
 */

/**
 * Waits up to `waitMs` for a queued item to finish and returns it as it is
 * then. Does not wait when the daemon is not running: nothing will happen to
 * the item until it is back.
 */
export function follow(deps: Deps, itemId: number, waitMs: number) {
	const { state } = daemonHealth(getAccount(deps.db));
	const daemonIsUp = state === "running" || state === "rate_limited";

	return waitForOutbox(deps.db, itemId, daemonIsUp ? waitMs : 0);
}

/**
 * Queues an action and waits up to `waitMs` for its outcome. Refuses when the
 * daemon has stopped for good, so nothing is sent by surprise after a repair.
 */
export function submit<K extends OutboxKind>(
	deps: Deps,
	kind: K,
	payload: OutboxPayload<K>,
	waitMs: number,
) {
	const health = daemonHealth(getAccount(deps.db));

	if (health.state === "stopped") {
		throw new ToolError(
			`Nothing was queued: discord-sync has stopped (${health.reason}). It has to be fixed and restarted before anything can reach Discord.`,
		);
	}

	return follow(deps, enqueue(deps.db, kind, payload), waitMs);
}

type Target = { channelId?: string; guildId?: string };

/** The guild and channel an item is about, for naming them. */
function target(item: OutboxItem): Target {
	switch (item.kind) {
		case "sync": {
			const { scope } = item.payload;

			if (scope.type === "channel") return { channelId: scope.channelId };

			return scope.type === "guild" ? { guildId: scope.guildId } : {};
		}

		case "download_attachment":
			return {};
		default:
			return { channelId: item.payload.channelId };
	}
}

/** Loads the names needed to describe `items`. */
export function loadOutboxNames(db: Db, items: OutboxItem[]) {
	const targets = items.map(target);

	return {
		channels: loadChannels(
			db,
			targets.flatMap(({ channelId }) => channelId ?? []),
		),
		guilds: new Map(
			db
				.select({ id: guilds.id, name: guilds.name })
				.from(guilds)
				.where(
					inArray(
						guilds.id,
						targets.flatMap(({ guildId }) => guildId ?? []),
					),
				)
				.all()
				.map((guild) => [guild.id, guild.name]),
		),
	};
}

type OutboxNames = ReturnType<typeof loadOutboxNames>;

/** What the item asks Discord to do: `send to Babel HQ #general: "hello"`. */
function describeAction(item: OutboxItem, names: OutboxNames) {
	const where = (channelId: string) => {
		const channel = names.channels.get(channelId);

		return channel ? channelPath(channel) : `channel ${channelId}`;
	};

	switch (item.kind) {
		case "send_message":
			return `send to ${where(item.payload.channelId)}: "${oneLine(item.payload.content, 60)}"`;
		case "edit_message":
			return `edit message ${item.payload.messageId} in ${where(item.payload.channelId)}: "${oneLine(item.payload.content, 60)}"`;
		case "delete_message":
			return `delete message ${item.payload.messageId} in ${where(item.payload.channelId)}`;
		case "add_reaction":
			return `react ${item.payload.emoji} to message ${item.payload.messageId} in ${where(item.payload.channelId)}`;
		case "remove_reaction":
			return `remove reaction ${item.payload.emoji} from message ${item.payload.messageId} in ${where(item.payload.channelId)}`;
		case "download_attachment":
			return `download attachment ${item.payload.attachmentId}`;
		case "sync": {
			const { scope } = item.payload;

			if (scope.type === "channel") return `sync ${where(scope.channelId)}`;

			return scope.type === "guild"
				? `sync guild ${names.guilds.get(scope.guildId) ?? scope.guildId}`
				: "sync everything";
		}
	}
}

/** What a finished item produced, when that is more than "it worked". */
function describeResult(item: OutboxItem, names: OutboxNames) {
	if (item.result === null) return undefined;

	switch (item.kind) {
		case "send_message": {
			const channel = names.channels.get(item.payload.channelId);

			return fields(
				`message ${item.result.messageId}`,
				channel && jumpLink(channel.channel, item.result.messageId),
			);
		}

		case "sync":
			return `${plural(item.result.newMessages, "new message")} in ${plural(item.result.channelsUpdated, "channel")} (${plural(item.result.requests, "request")} to Discord)`;
		case "download_attachment":
			return `saved as ${item.result.localPath}`;
		default:
			return undefined;
	}
}

function describeStatus(item: OutboxItem, now: number) {
	switch (item.status) {
		case "pending":
			return `pending, queued ${fmtAgo(item.createdAt, now)}`;
		case "processing":
			return `running, started ${fmtAgo(item.startedAt ?? item.createdAt, now)}`;
		case "failed":
			return `FAILED ${fmtTimeAgo(item.completedAt ?? item.createdAt, now)}: ${item.error ?? "no error was recorded"}`;
		case "done":
		case "cancelled":
			return `${item.status} ${fmtTimeAgo(item.completedAt ?? item.createdAt, now)}`;
	}
}

/** One line per item, as list_outbox shows it. */
export const outboxLine = (item: OutboxItem, names: OutboxNames, now: number) =>
	fields(
		`#${item.id} ${describeAction(item, names)}`,
		describeStatus(item, now),
		describeResult(item, names),
	);

/**
 * The answer of a write tool after `submit`: the real outcome when the daemon
 * got to it in time, otherwise where the item is and how to follow it. A
 * failure is a tool error.
 */
export function outcome(deps: Deps, item: OutboxItem) {
	const now = Date.now();
	const names = loadOutboxNames(deps.db, [item]);
	const action = describeAction(item, names);

	switch (item.status) {
		case "failed":
			throw new ToolError(
				`Discord did not accept this (outbox #${item.id}, ${action}): ${item.error ?? "no error was recorded"}`,
			);
		case "done":
			return `Done: ${fields(action, describeResult(item, names))}`;
		case "cancelled":
			return `Outbox #${item.id} (${action}) was cancelled before it ran.`;
		case "pending":
		case "processing": {
			const account = getAccount(deps.db);

			const waiting =
				daemonHealth(account, now).state === "down"
					? `discord-sync looks down (last heartbeat ${fmtAgo(account.heartbeatAt, now)}), so it will only run once the daemon is started.`
					: "It continues in the background.";

			return `Queued as outbox #${item.id} (${action}), ${item.status === "pending" ? "not started yet" : "still running"}. ${waiting} Follow it with list_outbox${item.status === "pending" ? `, or withdraw it with cancel_outbox outbox_id=${item.id}` : ""}.`;
		}
	}
}
