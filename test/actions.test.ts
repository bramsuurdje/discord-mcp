import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { enqueue, getOutboxItem } from "../src/db/outbox";
import {
	attachments,
	channels,
	messages,
	outbox,
	reactions,
	syncState,
} from "../src/db/schema";
import { createHarness, type Harness, HOUR_MS } from "./harness";

let h: Harness;
beforeEach(() => {
	h = createHarness();
});
afterEach(() => h.close());

const state = () => h.db.select().from(syncState).get();
const storedMessage = (id: string) =>
	h.db.select().from(messages).where(eq(messages.id, id)).get();
const sentSince = (mark: number) =>
	h.fake.requests
		.slice(mark)
		.map((request) => `${request.method} ${request.path}`);

/** A guild with one channel holding `count` messages, archived by a running daemon. */
async function archivedChannel(count: number) {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	const seeded = h.fake.addMessages(channel.id, count);
	const daemon = await h.start();
	await daemon.drain();
	return { daemon, channel, seeded };
}

test("a queued send goes out before the next backfill request, with a nonce, and is stored", async () => {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	h.fake.addMessages(channel.id, 450);
	const daemon = await h.start();
	const backfills = () =>
		h.fake.requests.filter((request) => request.query.before).length;
	while (backfills() === 0) await daemon.step();

	const id = enqueue(h.db, "send_message", {
		channelId: channel.id,
		content: "hello from the archive",
	});
	const mark = h.fake.requests.length;
	await daemon.step();

	// History is still incomplete, yet the very next request is the send.
	expect(
		h.db.select().from(channels).where(eq(channels.id, channel.id)).get()
			?.backfillComplete,
	).toBe(false);
	expect(h.fake.requests.slice(mark)).toMatchObject([
		{
			method: "POST",
			path: `/channels/${channel.id}/messages`,
			body: {
				content: "hello from the archive",
				nonce: expect.stringMatching(/^\d{15,22}$/),
				enforce_nonce: true,
			},
		},
	]);
	const item = getOutboxItem(h.db, id);
	if (item?.kind !== "send_message" || !item.result) {
		throw new Error("expected a finished send");
	}
	expect(item.status).toBe("done");
	expect(storedMessage(item.result.messageId)).toMatchObject({
		content: "hello from the archive",
		authorId: h.fake.me.id,
	});

	await daemon.drain();
	expect(backfills()).toBe(4);
});

test("a send that is repeated after an interruption is not posted twice", async () => {
	const { daemon, channel } = await archivedChannel(1);
	const id = enqueue(h.db, "send_message", {
		channelId: channel.id,
		content: "once",
	});
	await daemon.drain();

	// What requeueInterrupted does to an item that was in flight when the daemon died.
	h.db.update(outbox).set({ status: "pending" }).where(eq(outbox.id, id)).run();
	await daemon.drain();

	const posts = h.fake.requests.filter((request) => request.method === "POST");
	expect(posts).toHaveLength(2);
	expect(posts[0]?.body).toEqual(posts[1]?.body);
	expect(h.fake.messagesIn(channel.id)).toHaveLength(2);
});

test("an action Discord refuses fails with Discord's message and is not retried", async () => {
	const { daemon } = await archivedChannel(1);
	const guild = h.fake.addGuild();
	const locked = h.fake.addChannel(guild.id, { readable: false });
	const id = enqueue(h.db, "send_message", {
		channelId: locked.id,
		content: "let me in",
	});
	const mark = h.fake.requests.length;

	await daemon.drain();

	expect(getOutboxItem(h.db, id)).toMatchObject({
		status: "failed",
		error: "Discord API error 403: Missing Access",
	});
	expect(sentSince(mark)).toEqual([`POST /channels/${locked.id}/messages`]);
});

test("edits, deletions and reactions are mirrored in the archive", async () => {
	const { daemon, channel, seeded } = await archivedChannel(2);
	const [first, second] = seeded.map((message) => message.id);
	if (!first || !second) throw new Error("expected two messages");
	const target = { channelId: channel.id, messageId: first };
	const myReactions = () =>
		h.db.select().from(reactions).where(eq(reactions.messageId, first)).all();

	enqueue(h.db, "edit_message", { ...target, content: "edited" });
	enqueue(h.db, "add_reaction", { ...target, emoji: "👍" });
	enqueue(h.db, "delete_message", { channelId: channel.id, messageId: second });
	await daemon.drain();

	expect(storedMessage(first)).toMatchObject({
		content: "edited",
		editedAt: h.clock.now() - 2000,
		deletedAt: null,
	});
	expect(storedMessage(second)?.deletedAt).not.toBeNull();
	expect(myReactions()).toEqual([
		{ messageId: first, emoji: "👍", count: 1, me: true },
	]);
	expect(h.fake.messagesIn(channel.id).map((message) => message.id)).toEqual([
		first,
	]);

	enqueue(h.db, "remove_reaction", { ...target, emoji: "👍" });
	await daemon.drain();
	expect(myReactions()).toEqual([]);
	expect(h.fake.requests.at(-1)?.path).toBe(
		`/channels/${channel.id}/messages/${first}/reactions/${encodeURIComponent("👍")}/@me`,
	);
});

test("an attachment is downloaded once, without the token, and its expired URL is refreshed first", async () => {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	const file = h.fake.addAttachment({
		filename: "../notes 2026.txt",
		data: "remember the milk",
	});
	const message = h.fake.addMessage(channel.id, { attachments: [file] });
	const daemon = await h.start();
	await daemon.drain();
	const download = async () => {
		const id = enqueue(h.db, "download_attachment", { attachmentId: file.id });
		await daemon.drain();
		return getOutboxItem(h.db, id);
	};

	// The signed URL stored during the sync has expired by now.
	h.clock.advance(25 * HOUR_MS);
	let mark = h.fake.requests.length;
	const item = await download();

	// The uploader's file name cannot climb out of the attachment's directory.
	const localPath = `attachments/${file.id}/_notes_2026.txt`;
	expect(item).toMatchObject({ status: "done", result: { localPath } });
	expect(await Bun.file(join(h.dataDir, localPath)).text()).toBe(
		"remember the milk",
	);
	expect(h.fake.requests.slice(mark)).toMatchObject([
		{
			path: `/channels/${channel.id}/messages`,
			query: { around: message.id, limit: "1" },
			authorization: h.fake.token,
		},
		{
			path: expect.stringContaining(`/cdn/attachments/${file.id}/`),
			authorization: null,
		},
	]);
	expect(
		h.db.select().from(attachments).where(eq(attachments.id, file.id)).get(),
	).toMatchObject({ localPath, downloadedAt: h.clock.now() });

	// Already on disk: answered without talking to Discord.
	mark = h.fake.requests.length;
	expect(await download()).toMatchObject({
		status: "done",
		result: { localPath },
	});
	expect(sentSince(mark)).toEqual([]);
});

test("a rejected token stops all traffic and is recorded as fatal", async () => {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	h.fake.addMessages(channel.id, 450);
	const daemon = await h.start();
	while (state()?.discoveredAt === null) await daemon.step();

	h.fake.revokeToken();
	let mark = h.fake.requests.length;
	await daemon.drain();

	// One request met the 401; the remaining backfill was never attempted.
	expect(sentSince(mark)).toEqual([`GET /channels/${channel.id}/messages`]);
	expect(state()?.fatalError).toContain("rejected the token");

	const queued = enqueue(h.db, "send_message", {
		channelId: channel.id,
		content: "anyone there?",
	});
	mark = h.fake.requests.length;
	expect(await daemon.step()).toBe(false);
	expect(sentSince(mark)).toEqual([]);
	expect(getOutboxItem(h.db, queued)?.status).toBe("pending");

	// A restart with the dead token asks once and then stays idle.
	const stillDead = await h.start();
	await stillDead.drain();
	expect(sentSince(mark)).toEqual(["GET /users/@me"]);
	expect(state()?.fatalError).toContain("rejected the token");

	// A good token clears the error and work resumes where it stopped.
	h.fake.restoreToken();
	await (await h.start()).drain();
	expect(state()?.fatalError).toBeNull();
	expect(getOutboxItem(h.db, queued)?.status).toBe("done");
	expect(
		h.db.select().from(channels).where(eq(channels.id, channel.id)).get()
			?.backfillComplete,
	).toBe(true);
});

test("a database that belongs to another account is refused", async () => {
	const { channel } = await archivedChannel(1);
	h.fake.me.id = "999999999999999999";
	const queued = enqueue(h.db, "send_message", {
		channelId: channel.id,
		content: "wrong account",
	});
	const mark = h.fake.requests.length;

	await (await h.start()).drain();

	expect(sentSince(mark)).toEqual(["GET /users/@me"]);
	expect(state()?.fatalError).toContain("belongs to archivist");
	expect(getOutboxItem(h.db, queued)?.status).toBe("pending");
});

test("rate limits and request counts are visible in sync_state", async () => {
	const { daemon } = await archivedChannel(1);
	const before = state();
	h.fake.intercept({
		path: /^\/users\/@me\/guilds$/,
		status: 429,
		body: { retry_after: 30 },
	});

	enqueue(h.db, "sync", { scope: { type: "all" } });
	await daemon.step();
	await daemon.step();

	// The 429 and its retry are both counted; the wait is over, so the marker is cleared.
	expect(state()).toMatchObject({
		requestCount: (before?.requestCount ?? 0) + 2,
		rateLimitCount: 1,
		rateLimitedUntil: null,
	});
});

test("the run loop picks up queued work while idle and stops when aborted", async () => {
	const { daemon, channel } = await archivedChannel(1);
	const running = daemon.run();
	const mark = h.fake.requests.length;

	const id = enqueue(h.db, "send_message", {
		channelId: channel.id,
		content: "while idle",
	});
	while (getOutboxItem(h.db, id)?.status !== "done") await Bun.sleep(1);
	daemon.stop();
	await running;

	expect(sentSince(mark)).toEqual([`POST /channels/${channel.id}/messages`]);
});
