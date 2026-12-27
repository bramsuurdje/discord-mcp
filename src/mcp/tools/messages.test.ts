import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { channels } from "../../db/schema";
import { connect, createArchive, type ToolArgs } from "../test-fixture";

/** The message ids of a transcript or result list, in output order. */
const messageIds = (text: string) =>
	[...text.matchAll(/^\s*\[(\d+)\] /gm)].flatMap(([, id]) => id ?? []);

/** Two guilds and a DM, with messages about a deploy spread over six days. */
function seedSearchArchive() {
	const archive = createArchive();
	const alice = archive.user("alice_dev", { globalName: "Alice" });
	const bob = archive.user("bob");
	const guild = archive.guild("Babel HQ");
	const dev = archive.channel({ guildId: guild, name: "dev" });

	const random = archive.channel({
		guildId: archive.guild("Side Project"),
		name: "random",
	});

	const dm = archive.channel({ type: 1, recipients: [alice] });

	return {
		archive,
		alice,
		bob,
		guild,
		dev,
		random,
		dm,
		plan: archive.message({
			channelId: dev,
			authorId: alice,
			content: `we should deploy on friday, <@${archive.accountId}> agrees`,
			at: "2026-12-01T10:00:00Z",
			mentions: [archive.accountId],
		}),
		deployed: archive.message({
			channelId: dev,
			authorId: bob,
			content: "Deployed to staging, see https://example.com/build/42",
			at: "2026-12-02T09:30:00Z",
			pinned: true,
		}),
		report: archive.message({
			channelId: dev,
			authorId: bob,
			content: "",
			searchExtra: "deploy-report.pdf",
			at: "2026-12-03T08:00:00Z",
			files: [{ filename: "deploy-report.pdf", contentType: "application/pdf" }],
		}),
		offtopic: archive.message({
			channelId: random,
			authorId: alice,
			content: "the deploy café is closed on friday",
			at: "2026-12-04T12:00:00Z",
		}),
		dmDeploy: archive.message({
			channelId: dm,
			authorId: alice,
			content: "can you deploy the hotfix?",
			at: "2026-12-05T18:45:00Z",
		}),
		lunch: archive.message({
			channelId: dm,
			authorId: archive.accountId,
			content: "lunch tomorrow?",
			at: "2026-12-06T11:00:00Z",
		}),
	};
}

describe("search_messages", async () => {
	const ids = seedSearchArchive();
	const { call } = await connect(ids.archive.deps);

	const search = async (args: ToolArgs) => messageIds((await call("search_messages", args)).text);

	test("matches whole words across the archive, newest first on request", async () => {
		expect(await search({ query: "deploy", sort: "newest" })).toEqual([
			ids.dmDeploy,
			ids.offtopic,
			ids.report,
			ids.plan,
		]);
	});

	test("understands phrases, prefixes, OR and exclusions", async () => {
		expect(await search({ query: '"deploy on friday"' })).toEqual([ids.plan]);
		expect(await search({ query: "deploy*", sort: "oldest" })).toEqual([
			ids.plan,
			ids.deployed,
			ids.report,
			ids.offtopic,
			ids.dmDeploy,
		]);
		expect(await search({ query: "deploy -friday", sort: "oldest" })).toEqual([
			ids.report,
			ids.dmDeploy,
		]);
		expect(await search({ query: "staging OR hotfix", sort: "oldest" })).toEqual([
			ids.deployed,
			ids.dmDeploy,
		]);
		expect(await search({ query: "cafe" })).toEqual([ids.offtopic]);
	});

	test("narrows by guild, channel, author, DMs, mentions, content and time", async () => {
		const deploy = { query: "deploy*", sort: "oldest" };
		expect(await search({ ...deploy, guild_id: ids.guild })).toEqual([
			ids.plan,
			ids.deployed,
			ids.report,
		]);
		expect(await search({ ...deploy, channel_id: ids.random })).toEqual([ids.offtopic]);
		expect(await search({ ...deploy, author_id: ids.bob })).toEqual([ids.deployed, ids.report]);
		expect(await search({ ...deploy, dms_only: true })).toEqual([ids.dmDeploy]);
		expect(await search({ mentions_user_id: "me" })).toEqual([ids.plan]);
		expect(await search({ author_id: "me" })).toEqual([ids.lunch]);
		expect(await search({ has: "attachment" })).toEqual([ids.report]);
		expect(await search({ has: "link" })).toEqual([ids.deployed]);
		expect(await search({ pinned: true })).toEqual([ids.deployed]);
		expect(await search({ ...deploy, after: "2026-12-02", before: "2026-12-04" })).toEqual([
			ids.deployed,
			ids.report,
		]);
		expect(await search({ ...deploy, after: ids.offtopic })).toEqual([ids.dmDeploy]);
	});

	test("without a query it browses by filters, newest first", async () => {
		expect(await search({ after: "2026-12-04T12:00:00Z" })).toEqual([
			ids.lunch,
			ids.dmDeploy,
			ids.offtopic,
		]);
	});

	test("pages with offset until the results run out", async () => {
		const browse = { sort: "oldest", limit: 4 };
		const first = await call("search_messages", browse);
		expect(first.text).toContain("Messages 1-4 of 6");
		expect(first.text).toContain("Next page: offset=4");

		const second = await call("search_messages", { ...browse, offset: 4 });
		expect(second.text).toContain("Messages 5-6 of 6");
		expect(second.text).not.toContain("Next page");
		expect([...messageIds(first.text), ...messageIds(second.text)]).toEqual([
			ids.plan,
			ids.deployed,
			ids.report,
			ids.offtopic,
			ids.dmDeploy,
			ids.lunch,
		]);
	});

	test("shows where each hit is, who wrote it and the matching passage", async () => {
		const { text } = await call("search_messages", {
			query: "deploy",
			sort: "oldest",
		});

		expect(text).toContain(`Babel HQ #dev (channel ${ids.dev})`);
		expect(text).toContain(
			`[${ids.plan}] 2026-12-01 10:00 Alice: we should «deploy» on friday, @Owner agrees`,
		);
		expect(text).toContain(`[${ids.report}] 2026-12-03 08:00 bob: «deploy»-report.pdf [1 file]`);
		expect(text).toContain(`DM @Alice (channel ${ids.dm})`);
	});

	test("explains bad arguments instead of failing", async () => {
		const unknownChannel = await call("search_messages", {
			channel_id: "999999999999999999",
		});

		expect(unknownChannel.isError).toBe(true);
		expect(unknownChannel.text).toContain("Use list_channels to find it");

		const nothingToSearch = await call("search_messages", { query: "-deploy" });
		expect(nothingToSearch.isError).toBe(true);
		expect(nothingToSearch.text).toContain("needs at least one word");

		const badTime = await call("search_messages", { after: "yesterday" });
		expect(badTime.isError).toBe(true);
		expect(badTime.text).toContain('Cannot read "yesterday" as a time');
	});
});

describe("read_messages", async () => {
	const archive = createArchive();
	const alice = archive.user("alice");

	const channelId = archive.channel({
		guildId: archive.guild("Babel HQ"),
		name: "general",
	});

	// 25 messages, one per hour, crossing midnight.
	const sent = Array.from({ length: 25 }, (_, hour) =>
		archive.message({
			channelId,
			authorId: alice,
			content: `message ${hour + 1}`,
			at: new Date(Date.UTC(2026, 11, 1, hour)).toISOString(),
		}),
	);

	const { call } = await connect(archive.deps);

	/** The id of the nth message sent, counting from zero. */
	function nth(index: number) {
		const id = sent[index];

		if (id === undefined) throw new Error(`No message at index ${index}`);

		return id;
	}

	const read = (args: ToolArgs = {}) =>
		call("read_messages", { channel_id: channelId, limit: 10, ...args });

	const cursor = (text: string, name: "before" | "after") =>
		text.match(new RegExp(`${name}=(\\d+)`))?.[1];

	test("starts at the newest messages, in chronological order", async () => {
		const { text } = await read();
		expect(messageIds(text)).toEqual(sent.slice(15));
		expect(text).toContain("── 2026-12-01 Tue ──");
		expect(text).toContain("── 2026-12-02 Wed ──");
		expect(text).toContain(`[${sent[24]}] 00:00 alice: message 25`);
	});

	test("pages backwards to the start without gaps or duplicates", async () => {
		const seen: string[] = [];
		let before: string | undefined;
		let last = "";

		for (let page = 0; page < 3; page++) {
			last = (await read(before ? { before } : {})).text;
			seen.unshift(...messageIds(last));
			before = cursor(last, "before");
		}

		expect(seen).toEqual(sent);
		expect(before).toBeUndefined();
		expect(last).toContain(
			"Oldest stored message reached. History: complete, stored back to the first message of the channel.",
		);
	});

	test("pages forwards from the start to the head without gaps or duplicates", async () => {
		const seen: string[] = [];
		let after: string | undefined = "2026-12-01";
		let last = "";

		while (after) {
			last = (await read({ after })).text;
			seen.push(...messageIds(last));
			after = cursor(last, "after");
		}

		expect(seen).toEqual(sent);
		expect(last).toContain("Newest stored message reached. Freshness: last synced");
		expect(last).toContain(`call sync channel_id=${channelId}`);
	});

	test("shows the context around a message and both cursors", async () => {
		const { text } = await read({ around: nth(12), limit: 5 });
		expect(messageIds(text)).toEqual(sent.slice(10, 15));
		expect(cursor(text, "before")).toBe(sent[10]);
		expect(cursor(text, "after")).toBe(sent[14]);
	});

	test("bounds a range with after and before", async () => {
		const { text } = await read({
			after: "2026-12-01T05:00",
			before: "2026-12-01T08:00",
		});

		expect(messageIds(text)).toEqual(sent.slice(5, 8));
	});

	test("says when older history is still being fetched", async () => {
		archive.db
			.update(channels)
			.set({ backfillComplete: false })
			.where(eq(channels.id, channelId))
			.run();
		const { text } = await read({ before: nth(5) });
		expect(text).toContain(
			"Oldest stored message reached. History: incomplete, older messages exist on Discord and are still being fetched",
		);
	});

	test("says when Discord has newer messages than stored", async () => {
		archive.db
			.update(channels)
			.set({ lastMessageId: "1700000000000000000" })
			.where(eq(channels.id, channelId))
			.run();
		const { text } = await read();
		expect(text).toContain(
			`Newest stored message reached. Freshness: Discord has newer messages than stored, call sync channel_id=${channelId} to fetch them.`,
		);
	});

	test("explains an empty range instead of returning nothing", async () => {
		const { text } = await read({ before: "2020-01-01" });
		expect(text).toContain("no stored messages in that range");
		expect(text).toContain("Stored: 25 messages, 2026-12-01 00:00 → 2026-12-02 00:00 UTC.");
	});

	test("rejects around combined with another position", async () => {
		const result = await read({ around: nth(3), before: nth(9) });
		expect(result.isError).toBe(true);
		expect(result.text).toContain("`around` cannot be combined");
	});
});

describe("message rendering", () => {
	test("shows replies, files, embeds, reactions and markers in a transcript", async () => {
		const archive = createArchive();
		const alice = archive.user("alice");
		const bot = archive.user("deploybot", { bot: true });
		const guild = archive.guild("Babel HQ");
		const channelId = archive.channel({ guildId: guild, name: "dev" });

		const question = archive.message({
			channelId,
			authorId: alice,
			content: `can someone look at the login bug?\nit breaks on <#${channelId}>`,
			at: "2026-12-01T10:00:00Z",
			editedAt: Date.parse("2026-12-01T10:05:00Z"),
			pinned: true,
		});

		const answer = archive.message({
			channelId,
			authorId: bot,
			type: 19,
			referenceId: question,
			content: "fixed in <t:1796119200:R>",
			at: "2026-12-01T10:10:00Z",
			files: [
				{
					filename: "trace.png",
					contentType: "image/png",
					size: 204_800,
					width: 800,
					height: 600,
				},
			],
			extra: {
				embeds: [
					{
						title: "Release v2",
						description: "Login works again",
						url: "https://example.com/v2",
					},
				],
			},
		});

		archive.reaction(answer, "👍", 3, true);
		archive.reaction(answer, "pepe:1322222222222222222", 1);
		archive.message({
			channelId,
			authorId: alice,
			type: 7,
			content: "",
			at: "2026-12-01T10:20:00Z",
		});
		const { call } = await connect(archive.deps);

		const { text } = await call("read_messages", { channel_id: channelId });
		const [, fileId] = text.match(/\[file (\d+)\]/) ?? [];
		expect(text).toContain(
			[
				"── 2026-12-01 Tue ──",
				`[${question}] 10:00 alice (edited, pinned): can someone look at the login bug?`,
				"  it breaks on #dev",
				`[${answer}] 10:10 deploybot (bot): fixed in 2026-12-01T10:00:00Z`,
				'  ↳ reply to alice: "can someone look at the login bug? it breaks on #dev"',
				`  [file ${fileId}] trace.png · image/png · 200 KB · 800x600`,
				"  [embed] Release v2 · Login works again · https://example.com/v2",
				"  [reactions] 👍 3 (me) · :pepe: 1",
			].join("\n"),
		);
		expect(text).toContain("10:20 alice: (joined the server)");

		const full = await call("get_message", { message_id: answer });
		expect(full.text).toContain(
			`Link: https://discord.com/channels/${guild}/${channelId}/${answer}`,
		);
		expect(full.text).toContain("[reactions] 👍 3 (me) · pepe:1322222222222222222 1");
	});

	test("shows and finds what was read from an image, apart from what the author wrote", async () => {
		const archive = createArchive();
		const channelId = archive.channel({ name: "dev" });
		const ocrText = `Error 500\n${"stack frame ".repeat(30)}\ncaused by: expired certificate`;
		const aiDescription = "A terminal window with a stack trace";

		const screenshot = archive.message({
			channelId,
			authorId: archive.accountId,
			content: "any idea?",
			imageText: `${ocrText}\n${aiDescription}`,
			at: "2026-12-01T10:00:00Z",
			files: [
				{ filename: "shot.png", contentType: "image/png", ocrText, aiDescription },
				{ filename: "blank.png", contentType: "image/png", ocrText: "", aiDescription: "" },
				{ filename: "unread.png", contentType: "image/png" },
			],
		});

		const written = archive.message({
			channelId,
			authorId: archive.accountId,
			content: "the certificate is renewed",
			at: "2026-12-01T11:00:00Z",
		});

		const { call } = await connect(archive.deps);

		const transcript = await call("read_messages", { channel_id: channelId });
		expect(transcript.text).toMatch(
			/shot\.png .*\n {4}AI description: A terminal window with a stack trace\n {4}text in image: "Error 500 stack frame [^\n]*…"\n {2}\[file \d+\] blank\.png .*\n {2}\[file \d+\] unread\.png .*\n\[/,
		);
		expect(transcript.text).not.toContain("expired certificate");

		const full = await call("get_message", { message_id: screenshot });
		expect(full.text).toContain('  text in image: "Error 500\n    stack frame');
		expect(full.text).toContain('\n    caused by: expired certificate"');

		const hits = await call("search_messages", { query: "certificate", sort: "oldest" });
		expect(messageIds(hits.text)).toEqual([screenshot, written]);
		expect(hits.text).toMatch(/10:00 Owner: \(in image\) .*expired «certificate»/);
		expect(hits.text).toContain("11:00 Owner: the «certificate» is renewed");
	});
});
