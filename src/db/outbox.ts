import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./index";
import { OUTBOX_STATUS, outbox } from "./schema";

/**
 * The outbox is the only way discord-mcp can cause a request to Discord.
 * It inserts a row describing what it wants; discord-sync executes rows through
 * its rate limiter and writes back a result or an error.
 *
 * OUTBOX_ACTIONS is the single source of truth for what can be queued: adding a
 * kind here makes it enqueueable, and the daemon's handler map fails to
 * typecheck until it handles it.
 */

const id = z.string().regex(/^\d{15,22}$/, "expected a Discord id");

const messageTarget = z.object({ channelId: id, messageId: id });

const reaction = messageTarget.extend({
	/** A unicode emoji, or `name:id` for a custom emoji. */
	emoji: z.string().min(1),
});

export const OUTBOX_ACTIONS = {
	send_message: {
		payload: z.object({
			channelId: id,
			content: z.string().min(1).max(2000),
			replyToMessageId: id.optional(),
		}),
		result: z.object({ messageId: id }),
	},
	edit_message: {
		payload: messageTarget.extend({ content: z.string().min(1).max(2000) }),
		result: z.object({}),
	},
	delete_message: {
		payload: messageTarget,
		result: z.object({}),
	},
	add_reaction: { payload: reaction, result: z.object({}) },
	remove_reaction: { payload: reaction, result: z.object({}) },
	/** Download an attachment to DATA_DIR, refreshing its signed URL if it expired. */
	download_attachment: {
		payload: z.object({ attachmentId: id }),
		result: z.object({ localPath: z.string() }),
	},
	/**
	 * Catch the database up with Discord. There is no automatic polling: after
	 * the initial sync, new messages are only fetched when a client queues this.
	 */
	sync: {
		payload: z.object({
			scope: z.discriminatedUnion("type", [
				z.object({ type: z.literal("all") }),
				z.object({ type: z.literal("guild"), guildId: id }),
				z.object({ type: z.literal("channel"), channelId: id }),
			]),
		}),
		result: z.object({
			requests: z.number(),
			newMessages: z.number(),
			channelsUpdated: z.number(),
		}),
	},
} as const;

export type OutboxKind = keyof typeof OUTBOX_ACTIONS;

export type OutboxPayload<K extends OutboxKind> = z.output<(typeof OUTBOX_ACTIONS)[K]["payload"]>;

export type OutboxResult<K extends OutboxKind> = z.output<(typeof OUTBOX_ACTIONS)[K]["result"]>;

export type OutboxStatus = (typeof OUTBOX_STATUS)[number];

export type SyncScope = OutboxPayload<"sync">["scope"];

function itemSchema<K extends OutboxKind>(kind: K) {
	// Read through an annotated Pick: plain `OUTBOX_ACTIONS[kind].payload` is
	// typed as the union of every action's schema, which un-narrows OutboxItem.
	const action: Pick<(typeof OUTBOX_ACTIONS)[K], "payload" | "result"> = OUTBOX_ACTIONS[kind];

	return z.object({
		id: z.number(),
		kind: z.literal(kind),
		payload: action.payload,
		status: z.enum(OUTBOX_STATUS),
		result: z.nullable(action.result),
		error: z.string().nullable(),
		createdAt: z.number(),
		startedAt: z.number().nullable(),
		completedAt: z.number().nullable(),
	});
}

const outboxItemSchema = z.discriminatedUnion("kind", [
	itemSchema("send_message"),
	itemSchema("edit_message"),
	itemSchema("delete_message"),
	itemSchema("add_reaction"),
	itemSchema("remove_reaction"),
	itemSchema("download_attachment"),
	itemSchema("sync"),
]);

/** Every kind of action, read from the union so it cannot name one that rows would fail to parse as. */
export const OUTBOX_KINDS = outboxItemSchema.options.map((item) => item.shape.kind.value);

/** An outbox row with `payload` and `result` narrowed by `kind`. */
export type OutboxItem = z.output<typeof outboxItemSchema>;

const TERMINAL: readonly OutboxStatus[] = ["done", "failed", "cancelled"];

export const isTerminal = (status: OutboxStatus) => TERMINAL.includes(status);

/** Queues an action for discord-sync and returns its outbox id. */
export function enqueue<K extends OutboxKind>(db: Db, kind: K, payload: OutboxPayload<K>): number {
	const row = db
		.insert(outbox)
		.values({
			kind,
			payload: OUTBOX_ACTIONS[kind].payload.parse(payload),
			createdAt: Date.now(),
		})
		.returning({ id: outbox.id })
		.get();

	return row.id;
}

export function getOutboxItem(db: Db, itemId: number): OutboxItem | undefined {
	const row = db.select().from(outbox).where(eq(outbox.id, itemId)).get();

	return row && outboxItemSchema.parse(row);
}

/** A page of outbox items, newest first. */
export function listOutbox(
	db: Db,
	filter: {
		kind?: OutboxKind;
		statuses?: readonly OutboxStatus[];
		limit: number;
		offset?: number;
	},
): OutboxItem[] {
	return db
		.select()
		.from(outbox)
		.where(
			and(
				filter.kind && eq(outbox.kind, filter.kind),
				filter.statuses && inArray(outbox.status, [...filter.statuses]),
			),
		)
		.orderBy(desc(outbox.id))
		.limit(filter.limit)
		.offset(filter.offset ?? 0)
		.all()
		.map((row) => outboxItemSchema.parse(row));
}

/**
 * Resolves once the item reaches a terminal status or `timeoutMs` passes,
 * whichever comes first. Callers must check `status`: a timeout returns the
 * item as it is, still pending or processing.
 */
export async function waitForOutbox(
	db: Db,
	itemId: number,
	timeoutMs: number,
): Promise<OutboxItem> {
	const deadline = Date.now() + timeoutMs;

	for (;;) {
		const item = getOutboxItem(db, itemId);

		if (!item) throw new Error(`Outbox item ${itemId} does not exist`);

		if (isTerminal(item.status) || Date.now() >= deadline) return item;
		await Bun.sleep(200);
	}
}

/** Cancels an item that has not started yet. Returns false when it was too late. */
export function cancelOutbox(db: Db, itemId: number): boolean {
	const cancelled = db
		.update(outbox)
		.set({ status: "cancelled", completedAt: Date.now() })
		.where(and(eq(outbox.id, itemId), eq(outbox.status, "pending")))
		.returning({ id: outbox.id })
		.all();

	return cancelled.length > 0;
}

// --- daemon side ---

/**
 * Marks the oldest pending item as processing and returns it. A `sync` is only
 * taken when its scope type is in `syncScopes`; every other kind always is.
 */
export function claimNext(
	db: Db,
	options: { syncScopes: readonly SyncScope["type"][] },
): OutboxItem | undefined {
	const scopeType = sql<string>`${outbox.payload} ->> '$.scope.type'`;

	return db.transaction((tx) => {
		const next = tx
			.select({ id: outbox.id })
			.from(outbox)
			.where(
				and(
					eq(outbox.status, "pending"),
					or(ne(outbox.kind, "sync"), inArray(scopeType, [...options.syncScopes])),
				),
			)
			.orderBy(asc(outbox.id))
			.limit(1)
			.get();

		if (!next) return undefined;

		const row = tx
			.update(outbox)
			.set({ status: "processing", startedAt: Date.now() })
			.where(eq(outbox.id, next.id))
			.returning()
			.get();

		return outboxItemSchema.parse(row);
	});
}

export function completeOutbox<K extends OutboxKind>(
	db: Db,
	item: { id: number; kind: K },
	result: OutboxResult<K>,
) {
	db.update(outbox)
		.set({ status: "done", result, completedAt: Date.now() })
		.where(eq(outbox.id, item.id))
		.run();
}

export function failOutbox(db: Db, itemId: number, error: string) {
	db.update(outbox)
		.set({ status: "failed", error, completedAt: Date.now() })
		.where(eq(outbox.id, itemId))
		.run();
}

/**
 * Puts items that were mid-flight when the daemon stopped back in the queue.
 * Sends are safe to repeat because they carry a nonce derived from the outbox id.
 */
export function requeueInterrupted(db: Db) {
	db.update(outbox)
		.set({ status: "pending", startedAt: null })
		.where(eq(outbox.status, "processing"))
		.run();
}
