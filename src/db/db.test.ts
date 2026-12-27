import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { snowflakeMs } from "./columns";
import { openDb } from "./index";
import {
	cancelOutbox,
	claimNext,
	completeOutbox,
	enqueue,
	getOutboxItem,
	OUTBOX_ACTIONS,
	OUTBOX_KINDS,
} from "./outbox";
import { messages } from "./schema";

const message = {
	id: "1234567890123456789",
	channelId: "987654321098765432",
	authorId: "111111111111111111",
	type: 0,
	content: "héllo wereld",
	pinned: false,
	mentionEveryone: false,
	flags: 0,
	attachmentCount: 0,
	embedCount: 0,
};

const search = (db: ReturnType<typeof openDb>, query: string) =>
	db.all<{ rowid: bigint }>(sql`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${query}`);

test("snowflakes survive a round trip and expose their send time", () => {
	const db = openDb(":memory:", { migrate: true });
	db.insert(messages).values(message).run();

	const row = db
		.select({ id: messages.id, sentAt: snowflakeMs(messages.id) })
		.from(messages)
		.where(eq(messages.id, message.id))
		.get();

	expect(row).toEqual({ id: message.id, sentAt: 1714414322167 });
});

test("the full-text index follows inserts, edits and deletes", () => {
	const db = openDb(":memory:", { migrate: true });
	db.insert(messages).values(message).run();
	expect(search(db, "hello")).toHaveLength(1);

	db.insert(messages)
		.values({ ...message, content: "tot ziens", searchExtra: "report.pdf" })
		.onConflictDoUpdate({
			target: messages.id,
			set: { content: "tot ziens", searchExtra: "report.pdf" },
		})
		.run();
	expect(search(db, "hello")).toHaveLength(0);
	expect(search(db, "ziens")).toHaveLength(1);
	expect(search(db, "report")).toHaveLength(1);

	const setImageText = (imageText: string) =>
		db.update(messages).set({ imageText }).where(eq(messages.id, message.id)).run();

	setImageText("invoice overdue");
	expect(search(db, "invoice")).toHaveLength(1);
	setImageText("receipt paid");
	expect(search(db, "invoice")).toHaveLength(0);
	expect(search(db, "receipt")).toHaveLength(1);
	expect(search(db, "ziens")).toHaveLength(1);

	db.delete(messages).where(eq(messages.id, message.id)).run();
	expect(search(db, "ziens")).toHaveLength(0);
	expect(search(db, "receipt")).toHaveLength(0);
});

test("outbox items are claimed in order, once, and carry typed results", () => {
	const db = openDb(":memory:", { migrate: true });
	const syncId = enqueue(db, "sync", { scope: { type: "all" } });

	const sendId = enqueue(db, "send_message", {
		channelId: message.channelId,
		content: "hi",
	});

	const claimed = claimNext(db, { syncScopes: [] });
	expect(claimed?.id).toBe(sendId);
	expect(claimNext(db, { syncScopes: [] })).toBeUndefined();
	expect(cancelOutbox(db, sendId)).toBe(false);
	expect(cancelOutbox(db, syncId)).toBe(true);

	if (claimed?.kind !== "send_message") throw new Error("expected a send_message item");
	completeOutbox(db, claimed, { messageId: message.id });
	expect(getOutboxItem(db, sendId)).toMatchObject({
		status: "done",
		result: { messageId: message.id },
	});
});

test("every action that can be queued can also be read back and claimed", () => {
	expect<string[]>(OUTBOX_KINDS.toSorted()).toEqual(Object.keys(OUTBOX_ACTIONS).toSorted());
});

test("enqueue rejects payloads that do not match the action", () => {
	const db = openDb(":memory:", { migrate: true });
	expect(() => enqueue(db, "send_message", { channelId: "nope", content: "hi" })).toThrow();
});
