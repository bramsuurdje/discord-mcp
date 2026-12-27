import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { limitParam } from "../params";
import { type Deps, READ_ONLY, ToolError, tool } from "../tool";

/** A query that runs longer than this is killed. */
const QUERY_TIMEOUT_MS = 10_000;

const RUNNER = join(import.meta.dir, "../sql-runner.ts");

const SCHEMA_NOTES = `SQLite schema of the archive. Query it with query_sql (one read-only SELECT or WITH statement).

Notes
- Ids are Discord snowflakes stored as INTEGER and printed in full by query_sql. Compare them as numbers: WHERE channel_id = 1322222222222222222.
- A message's send time is not a column, it is in its id: ((id >> 22) + 1420070400000) is Unix milliseconds. The view messages_view adds sent_at (ISO 8601, UTC) and the author, channel and guild names: prefer it for ad-hoc questions. It has image_text too.
- Time ranges on messages are fastest as id ranges: id >= ((unixepoch('2026-12-01') * 1000 - 1420070400000) << 22). Indexes: messages(channel_id, id), messages(author_id, id).
- Other timestamps (edited_at, deleted_at, *_at) are Unix milliseconds: datetime(edited_at / 1000, 'unixepoch'). Booleans are 0 and 1.
- channels.type: 0 text, 1 DM, 2 voice, 3 group DM, 4 category, 5 announcement, 10-12 thread, 13 stage, 15 forum, 16 media. DMs have guild_id NULL and their members in channel_recipients.
- messages.extra is raw Discord JSON (embeds, stickers, poll, components, snapshots): json_extract(extra, '$.embeds[0].title').
- Images: attachments.ocr_text is the text in the image (NULL = not read yet, '' = no text), attachments.ai_description is what a vision model says it shows (NULL = not described, '' = no answer), attachments.image_error is why it can never be read. messages.image_text joins both texts for all images of the message (NULL = none).
- Full-text search: SELECT m.id, m.content FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid WHERE messages_fts MATCH '"deploy" AND "friday"' ORDER BY bm25(messages_fts) LIMIT 20. snippet(messages_fts, -1, '«', '»', '…', 16) and highlight() work. The index covers messages.content, messages.search_extra (embed text, attachment filenames) and messages.image_text, in that column order: MATCH 'image_text : "deploy"' searches images only.
- outbox is the queue of actions for Discord. It is written through the tools only.`;

/**
 * Runs one SELECT in a child process (../sql-runner.ts) on a read-only
 * connection and returns its output as text. The child is killed when the query
 * is still running after `timeoutMs`, which is the only way to stop SQLite.
 */
export async function runReadonlyQuery(options: {
	dbPath: string;
	query: string;
	maxRows: number;
	timeoutMs: number;
}) {
	if (!/^\s*(select|with)\b/i.test(options.query)) {
		throw new ToolError(
			"query_sql runs a single SELECT or WITH statement, and the query has to start with one of those words. The archive is read-only here: use the write tools (send_message, sync, …) to change anything.",
		);
	}

	const child = Bun.spawn([process.execPath, RUNNER, options.dbPath, String(options.maxRows)], {
		stdin: new Blob([options.query]),
		stdout: "pipe",
		stderr: "pipe",
		timeout: options.timeoutMs,
		killSignal: "SIGKILL",
	});

	const [stdout, stderr, exitCode] = await Promise.all([
		child.stdout.text(),
		child.stderr.text(),
		child.exited,
	]);

	if (child.signalCode !== null) {
		throw new ToolError(
			`The query was stopped after ${options.timeoutMs / 1000} seconds. Narrow it: filter on an indexed column (messages.channel_id, messages.author_id, an id range for time), or aggregate less. describe_schema lists the indexes.`,
		);
	}

	if (exitCode !== 0) {
		throw new ToolError(
			`SQLite rejected the query: ${stderr.trim().replace(/\.$/, "")}. query_sql takes one SELECT or WITH statement; describe_schema shows the tables and columns.`,
		);
	}

	return stdout.trimEnd();
}

export function registerSqlTools(server: McpServer, deps: Deps) {
	const { db, config } = deps;

	server.registerTool(
		"describe_schema",
		{
			title: "Describe database schema",
			description:
				"Returns the SQLite table and view definitions of the archive, with the notes needed to query it: how timestamps are derived from ids, the messages_view convenience view, and how to use the full-text index. Call it once before query_sql.",
			inputSchema: z.strictObject({}),
			annotations: READ_ONLY,
		},
		tool(deps, () => {
			const definitions = db.all<{ sql: string }>(sql`
				select sql from sqlite_master
				where type in ('table', 'view')
					and name not like 'sqlite\\_%' escape '\\'
					and name not like '\\_\\_drizzle%' escape '\\'
					and name not like 'messages\\_fts\\_%' escape '\\'
				order by type, name
			`);

			return [
				SCHEMA_NOTES,
				// The migrations quote every identifier; none of them needs it.
				...definitions.map((definition) => `${definition.sql.replaceAll("`", "")};`),
			].join("\n\n");
		}),
	);

	server.registerTool(
		"query_sql",
		{
			title: "Query the archive with SQL",
			description: `Runs one read-only SELECT (or WITH … SELECT) statement on the archive, for what the other tools do not answer: counts, rankings, activity over time, joins. Call describe_schema first. Returns tab-separated rows under a header line, with ids printed in full. Rows are capped by \`max_rows\`, long values are cut, and a query that runs longer than ${QUERY_TIMEOUT_MS / 1000} seconds is stopped, so aggregate in SQL rather than fetching rows to count them. To read or search messages, read_messages and search_messages give far more readable output.`,
			inputSchema: z.strictObject({
				sql: z
					.string()
					.min(1)
					.describe(
						"One SELECT or WITH statement in SQLite syntax. No parameters, no second statement.",
					),
				max_rows: limitParam(100, 1000),
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ sql: query, max_rows }) =>
			runReadonlyQuery({
				dbPath: config.dbPath,
				query,
				maxRows: max_rows,
				timeoutMs: QUERY_TIMEOUT_MS,
			}),
		),
	);
}
