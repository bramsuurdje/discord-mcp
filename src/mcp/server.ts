import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { version } from "../../package.json";
import type { Deps } from "./tool";
import { registerActionTools } from "./tools/actions";
import { registerAttachmentTools } from "./tools/attachments";
import { registerChannelTools } from "./tools/channels";
import { registerMessageTools } from "./tools/messages";
import { registerSqlTools } from "./tools/sql";
import { registerStatusTools } from "./tools/status";
import { registerUserTools } from "./tools/users";

const INSTRUCTIONS = `A local archive of one Discord account (guilds, channels, DMs, threads, messages, attachments) that you can read, search and act through. This server never talks to Discord itself: it reads a SQLite database that the discord-sync daemon fills, and queues actions for that daemon.

Start with \`status\`: it shows whose account this is, how much is archived, how fresh it is and whether the daemon is running.

Finding things
- Places: list_guilds → list_channels → get_channel. People: find_users → get_user.
- Reading: read_messages gives a channel transcript and the cursors to page through it.
- Searching: search_messages searches all messages, including the text in their images, or filters them (by guild, channel, author, mention, time). Jump from a hit to its conversation with read_messages around=<message id>.
- Files: list_attachments, get_attachment. One message in full: get_message.
- Anything else (counts, rankings, activity over time): describe_schema, then query_sql.

Freshness
- The archive is only as fresh as the last sync and nothing syncs automatically. Before answering about recent activity, call sync (one channel takes seconds, everything can take minutes).
- Old history is backfilled in the background. Tools say when a channel's history is incomplete or when Discord has newer messages than stored.

Writing
- send_message, edit_message, delete_message, react and sync are queued and executed by the daemon at about one request per second. They wait briefly and report the real outcome. If one is still pending, follow it with list_outbox and do not repeat it.
- Messages are sent as the account owner, to real people. Only send, edit, delete or react when the user asked for it.

Conventions
- Ids are strings. Output shows names with the id to pass next: (guild …), (channel …), (user …), [message id], [file attachment id].
- Times are UTC. Time parameters take a message id, an ISO 8601 date or datetime, or an age such as 30m, 12h, 7d.
- Lists are paged: pass the offset from the "Next page" line.`;

/**
 * Builds an MCP server over an archive. It holds no state of its own, so the
 * HTTP transport creates one per request and tests connect one in memory.
 */
export function createServer(deps: Deps) {
	const server = new McpServer({ name: "discord-mcp", version }, { instructions: INSTRUCTIONS });

	registerStatusTools(server, deps);
	registerChannelTools(server, deps);
	registerMessageTools(server, deps);
	registerAttachmentTools(server, deps);
	registerUserTools(server, deps);
	registerSqlTools(server, deps);
	registerActionTools(server, deps);

	return server;
}
