import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { eq } from "drizzle-orm";
import { openDb } from "../db";
import {
	attachments,
	channelRecipients,
	channels,
	guilds,
	messageMentions,
	messages,
	reactions,
	syncState,
	users,
} from "../db/schema";
import { createLogger } from "../lib/logger";
import { isNewer, msToSnowflake } from "../lib/snowflake";
import { createServer } from "./server";
import type { Deps } from "./tool";

/**
 * Test support: builds a small archive the way discord-sync would have left it,
 * and connects a real MCP client to a server over it.
 *
 *   const archive = createArchive();
 *   const guild = archive.guild("Babel HQ");
 *   const general = archive.channel({ guildId: guild, name: "general" });
 *   const alice = archive.user("alice");
 *   archive.message({ channelId: general, authorId: alice, content: "hi", at: "2026-12-01T10:00Z" });
 *   const { call } = await connect(archive.deps);
 *   const { text } = await call("read_messages", { channel_id: general });
 */
export function createArchive({ dbPath = ":memory:", dataDir = "/nonexistent" } = {}) {
	const db = openDb(dbPath, { migrate: true });

	const deps: Deps = {
		db,
		config: { dbPath, dataDir },
		log: createLogger("test", "error"),
	};

	let sequence = 0;

	/** A unique snowflake created at the given time. */
	const idAt = (at: string) => String(BigInt(msToSnowflake(Date.parse(at))) + BigInt(++sequence));

	const newId = () => idAt("2020-01-01T00:00:00Z");

	function user(username: string, values: Partial<typeof users.$inferInsert> = {}) {
		const id = newId();
		db.insert(users)
			.values({ id, username, updatedAt: 0, ...values })
			.run();

		return id;
	}

	const accountId = user("owner", { globalName: "Owner" });
	db.insert(syncState)
		.values({
			id: 1,
			accountId,
			username: "owner",
			globalName: "Owner",
			createdAt: Date.parse("2026-01-01T00:00:00Z"),
			heartbeatAt: Date.now(),
			discoveredAt: Date.parse("2026-12-10T12:00:00Z"),
		})
		.run();

	return {
		db,
		deps,
		/** The archived account's user id. */
		accountId,
		user,

		guild(name: string) {
			const id = newId();
			db.insert(guilds).values({ id, name, isOwner: false, syncEnabled: true }).run();

			return id;
		},

		/** A fully backfilled text channel unless `values` says otherwise. */
		channel(values: Partial<typeof channels.$inferInsert> & { recipients?: string[] }) {
			const { recipients = [], ...channel } = values;
			const id = newId();
			db.insert(channels)
				.values({
					id,
					type: 0,
					syncEnabled: true,
					backfillComplete: true,
					headSyncedAt: Date.parse("2026-12-10T12:00:00Z"),
					...channel,
				})
				.run();

			for (const userId of recipients) {
				db.insert(channelRecipients).values({ channelId: id, userId }).run();
			}

			return id;
		},

		/**
		 * A message sent at `at`. Keeps the channel's sync bounds in step, as the
		 * daemon does.
		 */
		message(
			values: Pick<typeof messages.$inferInsert, "channelId" | "authorId" | "content"> &
				Partial<typeof messages.$inferInsert> & {
					at: string;
					mentions?: string[];
					files?: Partial<typeof attachments.$inferInsert>[];
				},
		) {
			const { at, mentions = [], files = [], ...message } = values;
			const id = idAt(at);
			db.insert(messages)
				.values({
					id,
					type: 0,
					pinned: false,
					mentionEveryone: false,
					flags: 0,
					attachmentCount: files.length,
					embedCount: message.extra?.embeds?.length ?? 0,
					...message,
				})
				.run();

			for (const userId of mentions) {
				db.insert(messageMentions).values({ messageId: id, userId }).run();
			}

			for (const file of files) {
				db.insert(attachments)
					.values({
						id: newId(),
						messageId: id,
						channelId: message.channelId,
						filename: "file.bin",
						size: 1024,
						url: "https://cdn.discordapp.com/attachments/file.bin",
						...file,
					})
					.run();
			}

			const inChannel = eq(channels.id, message.channelId);
			const bounds = db.select().from(channels).where(inChannel).get();

			const isNewest = !bounds?.newestSyncedId || isNewer(id, bounds.newestSyncedId);

			const isOldest = !bounds?.oldestSyncedId || isNewer(bounds.oldestSyncedId, id);

			db.update(channels)
				.set({
					...(isNewest && { newestSyncedId: id, lastMessageId: id }),
					...(isOldest && { oldestSyncedId: id }),
				})
				.where(inChannel)
				.run();

			return id;
		},

		reaction(messageId: string, emoji: string, count: number, me = false) {
			db.insert(reactions).values({ messageId, emoji, count, me }).run();
		},
	};
}

export type Archive = ReturnType<typeof createArchive>;

/** Tool arguments as tests pass them. */
export type ToolArgs = Record<string, string | number | boolean>;

/** Connects an MCP client to a server over `deps`, through the SDK's in-memory transport. */
export async function connect(deps: Deps) {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

	const client = new Client({ name: "test", version: "0.0.0" });
	await createServer(deps).connect(serverTransport);
	await client.connect(clientTransport);

	return {
		client,
		/** Calls a tool and returns its text and whether it was an error. */
		async call(name: string, args: ToolArgs = {}) {
			const result = await client.callTool({ name, arguments: args });

			const text = Array.isArray(result.content)
				? result.content
						.map((part) => (part.type === "text" ? part.text : `<${part.type}>`))
						.join("\n")
				: "";

			return { text, isError: result.isError === true };
		},
	};
}
