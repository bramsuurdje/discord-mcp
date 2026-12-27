import { expect, test } from "bun:test";
import { claimNext, completeOutbox, listOutbox } from "../db/outbox";
import { syncState } from "../db/schema";
import { connect, createArchive } from "./test-fixture";

function seed() {
	const archive = createArchive();
	const alice = archive.user("alice");
	const guild = archive.guild("Babel HQ");
	const general = archive.channel({ guildId: guild, name: "general" });

	const hello = archive.message({
		channelId: general,
		authorId: alice,
		content: "hello",
		at: "2026-12-01T10:00:00Z",
	});

	return { archive, guild, general, hello };
}

test("a client can discover the tools, read the archive and queue a message", async () => {
	const { archive, guild, general, hello } = seed();
	const { client, call } = await connect(archive.deps);

	expect(client.getInstructions()).toContain("Start with `status`");

	const { tools } = await client.listTools();
	expect(tools.map((tool) => tool.name).sort()).toEqual([
		"cancel_outbox",
		"delete_message",
		"describe_schema",
		"edit_message",
		"find_users",
		"get_attachment",
		"get_channel",
		"get_message",
		"get_user",
		"list_attachments",
		"list_channels",
		"list_guilds",
		"list_outbox",
		"query_sql",
		"react",
		"read_messages",
		"search_messages",
		"send_message",
		"status",
		"sync",
	]);

	for (const tool of tools) {
		expect(tool.description?.length).toBeGreaterThan(80);
		expect(tool.annotations?.readOnlyHint).toBeBoolean();

		const undescribed = Object.entries(tool.inputSchema.properties ?? {})
			.filter(([, schema]) => !("description" in schema))
			.map(([name]) => `${tool.name}.${name}`);

		expect(undescribed).toEqual([]);
	}

	const byName = new Map(tools.map((tool) => [tool.name, tool.annotations]));
	expect(byName.get("search_messages")).toMatchObject({
		readOnlyHint: true,
		openWorldHint: false,
	});
	expect(byName.get("delete_message")).toMatchObject({
		readOnlyHint: false,
		destructiveHint: true,
		openWorldHint: true,
	});

	const status = await call("status");
	expect(status.isError).toBe(false);
	expect(status.text).toContain("Account: Owner (@owner, user id ");
	expect(status.text).toContain("Daemon: running");
	expect(status.text).toContain("1 guild · 1 channel");

	// The daemon's side of the outbox: pick up the message and report it sent.
	const sending = call("send_message", {
		channel_id: general,
		content: "hi there",
		reply_to_message_id: hello,
	});

	let claimed = claimNext(archive.db, { syncScopes: [] });

	while (!claimed) {
		await Bun.sleep(10);
		claimed = claimNext(archive.db, { syncScopes: [] });
	}

	expect(claimed).toMatchObject({
		kind: "send_message",
		payload: {
			channelId: general,
			content: "hi there",
			replyToMessageId: hello,
		},
	});

	if (claimed.kind !== "send_message") throw new Error("unreachable");
	completeOutbox(archive.db, claimed, { messageId: "1600000000000000000" });

	const sent = await sending;
	expect(sent.isError).toBe(false);
	expect(sent.text).toBe(
		`Done: send to Babel HQ #general: "hi there" · message 1600000000000000000 · https://discord.com/channels/${guild}/${general}/1600000000000000000`,
	);
});

test("a write is validated before it is queued", async () => {
	const { archive, general, hello } = seed();
	const { call } = await connect(archive.deps);

	const notOurs = await call("delete_message", { message_id: hello });

	const unknownChannel = await call("send_message", {
		channel_id: "999999999999999999",
		content: "hi",
	});

	const tooLong = await call("send_message", {
		channel_id: general,
		content: "x".repeat(2001),
	});

	expect(notOurs.isError).toBe(true);
	expect(notOurs.text).toContain("was not written by the archived account");
	expect(unknownChannel.text).toBe(
		"Channel 999999999999999999 is not in the archive. Use list_channels to find it.",
	);
	expect(tooLong.text).toContain("2,001 characters; Discord allows 2,000");
	expect(listOutbox(archive.db, { limit: 10 })).toEqual([]);
});

test("a write does not wait for a daemon that is down, and says so", async () => {
	const { archive, general } = seed();
	const { call } = await connect(archive.deps);
	archive.db
		.update(syncState)
		.set({ heartbeatAt: Date.now() - 3_600_000 })
		.run();

	const status = await call("status");
	const queued = await call("sync", { channel_id: general });
	const again = await call("sync", { channel_id: general });

	expect(status.text).toContain("Daemon: DOWN · last heartbeat 1h ago");
	expect(queued.text).toStartWith(
		"Queued as outbox #1 (sync Babel HQ #general), not started yet. discord-sync looks down",
	);
	expect(queued.text).toContain("cancel_outbox outbox_id=1");
	// Asking again joins the queued sync instead of adding a second one.
	expect(again.text).toStartWith("Queued as outbox #1 ");
	expect(listOutbox(archive.db, { limit: 10 })).toHaveLength(1);
});

test("status counts the images that are read, waiting, unreadable and described", async () => {
	const { archive, general } = seed();
	const { call } = await connect(archive.deps);
	expect((await call("status")).text).not.toContain("Images:");

	const image = { contentType: "image/png", width: 800, height: 600 };
	archive.message({
		channelId: general,
		authorId: archive.accountId,
		content: "",
		at: "2026-12-02T10:00:00Z",
		files: [
			{ ...image, ocrText: "hello", aiDescription: "A greeting" },
			{ ...image, ocrText: "", aiDescription: "" },
			{ ...image, ocrText: "read before it was gone", imageError: "gone" },
			{ ...image, imageError: "gone" },
			image,
			image,
			{ contentType: "application/pdf" },
			{ contentType: "image/png" },
		],
	});

	expect((await call("status")).text).toContain(
		"Images: text read from 3 of 6 · 2 not read yet · 1 unreadable · 1 with an AI description",
	);
});
