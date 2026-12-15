import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSyncConfig } from "../src/config";
import { openDb } from "../src/db";
import { connect, type ToolArgs } from "../src/mcp/test-fixture";
import { startDaemon } from "../src/sync/daemon";
import { startFakeDiscord } from "./fake-discord";
import { silentLog } from "./harness";

/**
 * The whole pipeline in one process: a fake Discord, the real daemon running
 * its loop on the real clock, and a real MCP client talking to the MCP server
 * over the same database. Only the request interval is shortened.
 *
 *   fake Discord  ◄──  discord-sync  ──►  SQLite  ◄──  discord-mcp  ◄──  MCP client
 */

const fake = startFakeDiscord();
const dataDir = mkdtempSync(join(tmpdir(), "discord-mcp-e2e-"));
const db = openDb(":memory:", { migrate: true });
const shutdown = new AbortController();

const guild = fake.addGuild({ name: "Babel HQ" });
const general = fake.addChannel(guild.id, { name: "general" });
const alice = fake.addUser("alice");

const notes = fake.addAttachment({
	filename: "notes.txt",
	data: "remember the milk",
});

fake.addMessages(general.id, 120);

fake.addMessage(general.id, {
	author: alice,
	content: "the quarterly report is ready",
});

fake.addMessage(general.id, {
	author: alice,
	content: "notes attached",
	attachments: [notes],
});

let call: Awaited<ReturnType<typeof connect>>["call"];
let stopped: Promise<void>;

beforeAll(async () => {
	const config = {
		...loadSyncConfig({
			DISCORD_TOKEN: fake.token,
			DISCORD_API_BASE: fake.apiBase,
			DATA_DIR: dataDir,
		}),
		requestIntervalMs: 5,
	};

	const daemon = await startDaemon({
		config,
		db,
		log: silentLog,
		signal: shutdown.signal,
	});

	stopped = daemon.run();
	({ call } = await connect({
		db,
		config: { dbPath: ":memory:", dataDir },
		log: silentLog,
	}));
});

afterAll(async () => {
	shutdown.abort();
	await stopped;
	fake.stop();
	db.$client.close();
	rmSync(dataDir, { recursive: true, force: true });
});

/** Polls a tool until its output matches: the initial sync runs in the background. */
async function eventually(tool: string, args: ToolArgs, pattern: RegExp) {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const result = await call(tool, args);

		if (pattern.test(result.text)) return result.text;
		await Bun.sleep(50);
	}

	throw new Error(`${tool} never matched ${pattern}`);
}

test("the first start archives the account in the background, and the archive is searchable", async () => {
	const status = await eventually(
		"status",
		{},
		/History backfill: 1 of 1 readable message channel complete/,
	);

	const hits = await call("search_messages", { query: "quarterly report" });

	expect(status).toContain(fake.me.username);
	expect(status).toContain("122 messages");
	expect(hits.text).toContain("the «quarterly» «report» is ready");
	expect(hits.text).toContain("Babel HQ #general");
});

test("new messages only arrive when the agent syncs", async () => {
	const settled = fake.requests.length;
	fake.addMessage(general.id, {
		author: alice,
		content: "breaking: lunch is served",
	});
	await Bun.sleep(700);

	const before = await call("search_messages", { query: "lunch" });
	expect(fake.requests).toHaveLength(settled);
	expect(before.text).not.toContain("lunch is served");

	const synced = await call("sync", { channel_id: general.id });
	const after = await call("search_messages", { query: "lunch" });

	expect(synced.isError).toBe(false);
	expect(synced.text).toContain("1 new message");
	expect(after.text).toContain("«lunch» is served");
});

test("a message sent through the MCP is delivered by the daemon and readable afterwards", async () => {
	const sent = await call("send_message", {
		channel_id: general.id,
		content: "thanks, on my way",
	});

	expect(sent.isError).toBe(false);
	expect(fake.messagesIn(general.id).at(-1)?.content).toBe("thanks, on my way");

	const transcript = await call("read_messages", {
		channel_id: general.id,
		limit: 2,
	});

	expect(transcript.text).toContain("thanks, on my way");
});

test("an attachment is downloaded on demand and returned", async () => {
	const files = await call("list_attachments", { channel_id: general.id });
	expect(files.text).toContain("notes.txt");

	const file = await call("get_attachment", { attachment_id: notes.id });

	expect(file.isError).toBe(false);
	expect(file.text).toContain("remember the milk");
});
