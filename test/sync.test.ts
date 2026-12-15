import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { enqueue, getOutboxItem } from "../src/db/outbox";
import { channelRecipients, channels, guilds, messages, roles, syncState } from "../src/db/schema";
import { CHANNEL_TYPE } from "../src/discord/schemas";
import { createHarness, type Harness, HOUR_MS } from "./harness";

let h: Harness;

beforeEach(() => {
	h = createHarness();
});

afterEach(() => h.close());

const channelRow = (id: string) => h.db.select().from(channels).where(eq(channels.id, id)).get();

const storedIds = (channelId: string) =>
	h.db
		.select({ id: messages.id })
		.from(messages)
		.where(eq(messages.channelId, channelId))
		.orderBy(messages.id)
		.all()
		.map((row) => row.id);

/** `ids[index]`, counting from the end when negative. Fails instead of yielding undefined. */
function at(ids: string[], index: number) {
	const id = ids.at(index);

	if (id === undefined) throw new Error(`No id at index ${index}`);

	return id;
}

/** Requests sent since `mark`, as "METHOD /path". */
const sentSince = (mark: number) =>
	h.fake.requests.slice(mark).map((request) => `${request.method} ${request.path}`);

/** The positions asked of a channel's history: `{}` for the newest page. */
const historyRequests = (channelId: string, mark = 0) =>
	h.fake.requests
		.slice(mark)
		.filter((request) => request.path === `/channels/${channelId}/messages`)
		.map(({ query }) =>
			Object.fromEntries(Object.entries(query).filter(([name]) => name !== "limit")),
		);

/** Queues a sync, runs the daemon until idle and returns the finished outbox item. */
async function sync(
	daemon: { drain: () => Promise<void> },
	scope: Parameters<typeof enqueue<"sync">>[2]["scope"] = { type: "all" },
) {
	const id = enqueue(h.db, "sync", { scope });
	await daemon.drain();

	return getOutboxItem(h.db, id);
}

test("the first start archives a channel completely, and later syncs fetch only what is new", async () => {
	const guild = h.fake.addGuild({ name: "Lab" });
	const channel = h.fake.addChannel(guild.id, { name: "general" });
	const seeded = h.fake.addMessages(channel.id, 250).map((m) => m.id);

	const daemon = await h.start();
	await daemon.drain();

	// Newest page first, then backwards until a page comes back short.
	expect(historyRequests(channel.id)).toEqual([
		{},
		{ before: at(seeded, 150) },
		{ before: at(seeded, 50) },
	]);
	expect(storedIds(channel.id)).toEqual(seeded);
	expect(channelRow(channel.id)).toMatchObject({
		newestSyncedId: at(seeded, -1),
		oldestSyncedId: at(seeded, 0),
		backfillComplete: true,
	});
	expect(h.db.select().from(syncState).get()?.discoveredAt).not.toBeNull();

	// Nothing is polled: new messages stay unknown until a client asks.
	const fresh = h.fake.addMessages(channel.id, 3).map((m) => m.id);
	const mark = h.fake.requests.length;
	await daemon.drain();
	expect(sentSince(mark)).toEqual([]);

	const item = await sync(daemon);

	expect(historyRequests(channel.id, mark)).toEqual([{ after: at(seeded, -1) }]);
	expect(item).toMatchObject({
		status: "done",
		// Guild list, DM list, the guild's channels, and the one page of messages.
		result: { requests: 4, newMessages: 3, channelsUpdated: 1 },
	});
	expect(storedIds(channel.id)).toEqual([...seeded, ...fresh]);
	expect(channelRow(channel.id)?.newestSyncedId).toBe(at(fresh, -1));
});

test("catching up over more than one page walks forward without leaving a gap", async () => {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	const seeded = h.fake.addMessages(channel.id, 10).map((m) => m.id);
	const daemon = await h.start();
	await daemon.drain();

	const fresh = h.fake.addMessages(channel.id, 230).map((m) => m.id);
	const mark = h.fake.requests.length;
	const item = await sync(daemon);

	expect(historyRequests(channel.id, mark)).toEqual([
		{ after: at(seeded, -1) },
		{ after: at(fresh, 99) },
		{ after: at(fresh, 199) },
	]);
	expect(item?.result).toMatchObject({ newMessages: 230 });
	expect(storedIds(channel.id)).toEqual([...seeded, ...fresh]);
});

test("a channel the account cannot read is marked forbidden and never requested again", async () => {
	const guild = h.fake.addGuild();
	const hidden = h.fake.addChannel(guild.id, { readable: false });
	const open = h.fake.addChannel(guild.id);
	h.fake.addMessages(open.id, 5);

	const toHidden = () =>
		h.fake.requests.filter((request) => request.path.startsWith(`/channels/${hidden.id}/`));

	const daemon = await h.start();
	await daemon.drain();

	expect(channelRow(hidden.id)?.access).toBe("forbidden");
	expect(toHidden()).toHaveLength(1);
	expect(storedIds(open.id)).toHaveLength(5);

	h.clock.advance(48 * HOUR_MS);
	expect((await sync(daemon))?.status).toBe("done");
	expect(toHidden()).toHaveLength(1);
});

test("a text channel whose threads cannot be listed stays readable", async () => {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	h.fake.addMessages(channel.id, 3);
	h.fake.intercept({
		path: new RegExp(`^/channels/${channel.id}/threads/search`),
		status: 403,
		body: { message: "Missing Access", code: 50001 },
	});

	const searches = () =>
		h.fake.requests.filter((request) => request.path.endsWith("/threads/search"));

	const daemon = await h.start();
	await daemon.drain();

	expect(channelRow(channel.id)?.access).toBe("ok");
	expect(storedIds(channel.id)).toHaveLength(3);
	expect(searches()).toHaveLength(1);

	// The refusal is remembered like a completed scan: not repeated on the next sync.
	h.fake.addMessage(channel.id);
	expect((await sync(daemon))?.result).toMatchObject({ newMessages: 1 });
	expect(searches()).toHaveLength(1);
});

test("a channel whose last message was deleted is not fetched again on every sync", async () => {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	h.fake.addMessages(channel.id, 3);
	// Discord keeps reporting the deleted message as last_message_id.
	h.fake.messagesIn(channel.id).pop();

	const daemon = await h.start();
	await daemon.drain();
	const mark = h.fake.requests.length;
	await sync(daemon);

	expect(storedIds(channel.id)).toHaveLength(2);
	expect(historyRequests(channel.id, mark)).toEqual([]);
});

test("DMs are synced before guild channels, and backfill deepens channels evenly", async () => {
	const guild = h.fake.addGuild();
	const a = h.fake.addChannel(guild.id, { name: "a" });
	const b = h.fake.addChannel(guild.id, { name: "b" });
	const friend = h.fake.addUser("friend");
	const dm = h.fake.addDm(friend);

	for (let i = 0; i < 250; i++) {
		h.fake.addMessage(a.id);
		h.fake.addMessage(b.id);
	}

	h.fake.addMessages(dm.id, 150);

	await (await h.start()).drain();

	const names = { [dm.id]: "dm", [a.id]: "a", [b.id]: "b" };

	const order = h.fake.requests
		.filter((request) => request.path.endsWith("/messages"))
		.map((request) => {
			const id = request.path.split("/")[2] ?? "";

			return `${names[id]} ${request.query.before ? "backfill" : "head"}`;
		});

	expect(order).toEqual([
		"dm head",
		"b head",
		"a head",
		"dm backfill",
		"b backfill",
		"a backfill",
		"b backfill",
		"a backfill",
	]);
	expect(
		h.db.select().from(channelRecipients).where(eq(channelRecipients.channelId, dm.id)).all(),
	).toEqual([{ channelId: dm.id, userId: friend.id }]);
});

test("threads are discovered through their parent and archived like channels", async () => {
	const guild = h.fake.addGuild();
	const forum = h.fake.addChannel(guild.id, { type: CHANNEL_TYPE.forum });
	const active = h.fake.addThread(forum.id, { name: "open question" });
	const archived = h.fake.addThread(forum.id, { archived: true });
	h.fake.addMessages(active.id, 3);
	h.fake.addMessages(archived.id, 2);

	await (await h.start()).drain();

	expect(channelRow(active.id)).toMatchObject({
		parentId: forum.id,
		guildId: guild.id,
		name: "open question",
		archived: false,
		backfillComplete: true,
	});
	expect(channelRow(archived.id)?.archived).toBe(true);
	expect(storedIds(active.id)).toHaveLength(3);
	expect(storedIds(archived.id)).toHaveLength(2);
	// A forum holds no messages itself, so its history is never requested.
	expect(historyRequests(forum.id)).toEqual([]);
	expect(channelRow(forum.id)?.threadsScannedAt).not.toBeNull();
});

test("a repeated thread scan waits for the interval and stops at the first unchanged thread", async () => {
	const guild = h.fake.addGuild();
	const forum = h.fake.addChannel(guild.id, { type: CHANNEL_TYPE.forum });
	const threads = Array.from({ length: 60 }, () => h.fake.addThread(forum.id));

	for (const thread of threads) h.fake.addMessage(thread.id);

	const scans = (mark: number) =>
		h.fake.requests
			.slice(mark)
			.filter((request) => request.path.endsWith("/threads/search"))
			.map(({ query }) => `archived=${query.archived} offset=${query.offset}`);

	const daemon = await h.start();
	await daemon.drain();
	expect(scans(0)).toEqual([
		"archived=false offset=0",
		"archived=false offset=25",
		"archived=false offset=50",
		"archived=true offset=0",
	]);

	// Within the interval the channel is not scanned at all.
	let mark = h.fake.requests.length;
	await sync(daemon);
	expect(scans(mark)).toEqual([]);

	// After it, one page per list is enough: the rest is known to be unchanged.
	h.clock.advance(7 * HOUR_MS);
	const created = h.fake.addThread(forum.id);
	h.fake.addMessage(created.id);
	mark = h.fake.requests.length;
	const item = await sync(daemon);

	expect(scans(mark)).toEqual(["archived=false offset=0", "archived=true offset=0"]);
	expect(item?.result).toMatchObject({ newMessages: 1, channelsUpdated: 1 });
	expect(storedIds(created.id)).toHaveLength(1);
});

test("a thread scan that Discord limits more tightly than the base pace costs one 429, not one per request", async () => {
	const guild = h.fake.addGuild();

	const forums = Array.from({ length: 4 }, () =>
		h.fake.addChannel(guild.id, { type: CHANNEL_TYPE.forum }),
	);

	const threads = forums.map((forum) => h.fake.addThread(forum.id));

	for (const thread of threads) h.fake.addMessage(thread.id);
	h.fake.limitRoute({ method: "GET", path: /\/threads\/search$/, windowMs: 5000 });

	await (await h.start()).drain();

	const searches = h.fake.requests.filter((request) => request.path.endsWith("/threads/search"));

	// Two lists per forum, plus the one request that came too early.
	expect(searches).toHaveLength(9);
	expect(h.db.select().from(syncState).get()?.rateLimitCount).toBe(1);

	for (const thread of threads) expect(storedIds(thread.id)).toHaveLength(1);
});

test("excluded guilds, channels, categories and DMs are listed but never fetched", async () => {
	const skippedGuild = h.fake.addGuild();
	const inSkippedGuild = h.fake.addChannel(skippedGuild.id);
	const guild = h.fake.addGuild();

	const category = h.fake.addChannel(guild.id, {
		type: CHANNEL_TYPE.category,
	});

	const inCategory = h.fake.addChannel(guild.id, { parentId: category.id });
	const excluded = h.fake.addChannel(guild.id);
	const included = h.fake.addChannel(guild.id);
	const dm = h.fake.addDm(h.fake.addUser("friend"));
	const all = [inSkippedGuild, inCategory, excluded, included, dm];

	for (const channel of all) h.fake.addMessages(channel.id, 2);

	const daemon = await h.start({
		SYNC_EXCLUDE_GUILDS: skippedGuild.id,
		SYNC_EXCLUDE_CHANNELS: `${category.id}, ${excluded.id}`,
		SYNC_DMS: "false",
	});

	await daemon.drain();

	const enabled = Object.fromEntries(
		all.map((channel) => [channel.id, channelRow(channel.id)?.syncEnabled]),
	);

	expect(enabled).toEqual({
		[inSkippedGuild.id]: undefined,
		[inCategory.id]: false,
		[excluded.id]: false,
		[included.id]: true,
		[dm.id]: false,
	});
	expect(
		h.fake.requests
			.filter((request) => request.path.endsWith("/messages"))
			.map((request) => request.path),
	).toEqual([`/channels/${included.id}/messages`]);

	// An excluded channel cannot be forced either.
	const forced = await sync(daemon, {
		type: "channel",
		channelId: excluded.id,
	});

	expect(forced).toMatchObject({
		status: "failed",
		error: expect.stringContaining("excluded from sync"),
	});
});

test("a changed configuration applies on restart, before any request", async () => {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	const forum = h.fake.addChannel(guild.id, { type: CHANNEL_TYPE.forum });
	const thread = h.fake.addThread(forum.id);
	h.fake.addMessages(channel.id, 350);
	h.fake.addMessages(thread.id, 350);
	const daemon = await h.start();

	// Stop right after the initial sync, with history left to backfill.
	while (h.db.select().from(syncState).get()?.discoveredAt === null) {
		await daemon.step();
	}

	const mark = h.fake.requests.length;

	const restarted = await h.start({
		SYNC_EXCLUDE_CHANNELS: `${channel.id},${forum.id}`,
	});

	await restarted.drain();

	expect(sentSince(mark)).toEqual(["GET /users/@me"]);
	expect(channelRow(channel.id)?.syncEnabled).toBe(false);
	// Threads follow their parent channel.
	expect(channelRow(thread.id)?.syncEnabled).toBe(false);
});

test("a restart resumes backfill but does not catch up on its own", async () => {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	const seeded = h.fake.addMessages(channel.id, 250).map((m) => m.id);
	const daemon = await h.start();

	while (historyRequests(channel.id).length < 2) await daemon.step();

	h.fake.addMessages(channel.id, 5);
	const mark = h.fake.requests.length;
	await (await h.start()).drain();

	expect(sentSince(mark)).toEqual(["GET /users/@me", `GET /channels/${channel.id}/messages`]);
	expect(historyRequests(channel.id, mark)).toEqual([{ before: at(seeded, 50) }]);
	expect(storedIds(channel.id)).toEqual(seeded);
});

test("guilds that were left and channels that were deleted are flagged, and their data kept", async () => {
	const left = h.fake.addGuild();
	const inLeft = h.fake.addChannel(left.id);
	const guild = h.fake.addGuild();
	const deleted = h.fake.addChannel(guild.id);
	const kept = h.fake.addChannel(guild.id);
	const threadOfDeleted = h.fake.addThread(deleted.id);

	for (const channel of [inLeft, deleted, kept]) {
		h.fake.addMessages(channel.id, 2);
	}

	const daemon = await h.start();
	await daemon.drain();

	h.fake.removeGuild(left.id);
	h.fake.removeChannel(deleted.id);
	await sync(daemon);

	const leftRow = h.db.select().from(guilds).where(eq(guilds.id, left.id)).get();

	expect(leftRow?.leftAt).not.toBeNull();
	expect(channelRow(inLeft.id)?.deletedAt).not.toBeNull();
	expect(channelRow(deleted.id)?.deletedAt).not.toBeNull();
	// Threads are not listed by Discord, so they follow their parent.
	expect(channelRow(threadOfDeleted.id)?.deletedAt).not.toBeNull();
	expect(channelRow(kept.id)?.deletedAt).toBeNull();
	expect(storedIds(inLeft.id)).toHaveLength(2);
	expect(storedIds(deleted.id)).toHaveLength(2);
});

test("a channel sync forces a fetch and re-checks a channel that was inaccessible", async () => {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	h.fake.addMessages(channel.id, 2);
	h.fake.intercept({
		path: new RegExp(`^/channels/${channel.id}/`),
		status: 403,
		body: { message: "Missing Access", code: 50001 },
	});
	const daemon = await h.start();
	await daemon.drain();
	expect(channelRow(channel.id)?.access).toBe("forbidden");

	const item = await sync(daemon, { type: "channel", channelId: channel.id });

	expect(item).toMatchObject({
		status: "done",
		result: { requests: 3, newMessages: 2, channelsUpdated: 1 },
	});
	expect(channelRow(channel.id)?.access).toBe("ok");

	const unknown = await sync(daemon, {
		type: "channel",
		channelId: "111111111111111111",
	});

	expect(unknown).toMatchObject({
		status: "failed",
		error: expect.stringContaining("not in the archive"),
	});
});

test("a channel sync cuts in front of a running full sync, which resumes and skips what was done", async () => {
	const guild = h.fake.addGuild();
	const [first, second, third] = [1, 2, 3].map(() => h.fake.addChannel(guild.id));

	if (!first || !second || !third) throw new Error("unreachable");

	for (const channel of [first, second, third]) h.fake.addMessage(channel.id);
	const daemon = await h.start();

	// The initial sync is under way: it has fetched the most recent channel and
	// has the other two lined up.
	while (storedIds(third.id).length === 0) await daemon.step();
	const mark = h.fake.requests.length;
	const full = enqueue(h.db, "sync", { scope: { type: "all" } });
	const scoped = enqueue(h.db, "sync", { scope: { type: "channel", channelId: first.id } });

	while (getOutboxItem(h.db, scoped)?.status !== "done") await daemon.step();

	// Queued last and done first, before the initial sync sends anything else.
	expect(getOutboxItem(h.db, scoped)?.result).toMatchObject({ requests: 3, newMessages: 1 });
	expect(sentSince(mark)).toEqual([
		`GET /channels/${first.id}/messages`,
		`GET /channels/${first.id}/threads/search`,
		`GET /channels/${first.id}/threads/search`,
	]);
	expect(getOutboxItem(h.db, full)?.status).toBe("pending");

	await daemon.drain();

	const requestsFor = (channelId: string) =>
		sentSince(mark).filter((request) => request.includes(channelId));

	// The initial sync carried on with the other channels and left this one alone.
	expect(requestsFor(first.id)).toHaveLength(3);
	expect(requestsFor(second.id)).toHaveLength(3);
	expect(storedIds(third.id)).toHaveLength(1);
	expect(h.db.select().from(syncState).get()?.discoveredAt).not.toBeNull();
	// A full sync is no narrower than the one that was running, so it waited its turn.
	expect(getOutboxItem(h.db, full)).toMatchObject({ status: "done", result: { newMessages: 0 } });
	expect(sentSince(mark).slice(-3)).toEqual([
		"GET /users/@me/guilds",
		"GET /users/@me/channels",
		`GET /guilds/${guild.id}/channels`,
	]);
});

test("a guild sync refreshes only that guild", async () => {
	const guild = h.fake.addGuild();
	const other = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);
	const otherChannel = h.fake.addChannel(other.id);
	h.fake.addRole(guild.id, "moderator");
	const daemon = await h.start();
	await daemon.drain();

	const added = h.fake.addChannel(guild.id, { name: "new" });
	h.fake.addMessage(channel.id);
	h.fake.addMessage(added.id);
	h.fake.addMessage(otherChannel.id);
	const mark = h.fake.requests.length;
	const item = await sync(daemon, { type: "guild", guildId: guild.id });

	expect(item?.result).toMatchObject({ newMessages: 2, channelsUpdated: 2 });
	// Messages first, then the new channel is scanned for threads; roles are
	// fresh and left alone.
	expect(sentSince(mark)).toEqual([
		`GET /guilds/${guild.id}/channels`,
		`GET /channels/${added.id}/messages`,
		`GET /channels/${channel.id}/messages`,
		`GET /channels/${added.id}/threads/search`,
		`GET /channels/${added.id}/threads/search`,
	]);
	expect(
		h.db
			.select({ name: roles.name })
			.from(roles)
			.where(eq(roles.guildId, guild.id))
			.all()
			.map((role) => role.name),
	).toEqual(["@everyone", "moderator"]);
});

test("embed text, attachment names and forwarded content are searchable", async () => {
	const guild = h.fake.addGuild();
	const channel = h.fake.addChannel(guild.id);

	const message = h.fake.addMessage(channel.id, {
		content: "look at this",
		embeds: [
			{
				title: "Quarterly zebra report",
				url: "https://example.com",
				fields: [{ name: "Status", value: "wombat approved" }],
			},
		],
		attachments: [h.fake.addAttachment({ filename: "ledger.csv", data: "a,b" })],
		message_snapshots: [{ message: { content: "forwarded platypus" } }],
	});

	await (await h.start()).drain();

	const stored = h.db.select().from(messages).where(eq(messages.id, message.id)).get();

	expect(stored).toMatchObject({ attachmentCount: 1, embedCount: 1 });
	// Raw parts keep the fields we do not model.
	expect(stored?.extra?.embeds).toEqual([expect.objectContaining({ url: "https://example.com" })]);

	for (const term of ["zebra", "wombat", "ledger", "platypus"]) {
		const hits = h.db.all(sql`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${term}`);

		expect(hits).toHaveLength(1);
	}
});
