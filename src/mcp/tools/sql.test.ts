import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArchive } from "../test-fixture";
import { ToolError } from "../tool";
import { runReadonlyQuery } from "./sql";

// query_sql opens its own connection in another process, so the database has
// to be a file: an in-memory one exists per connection.
const directory = mkdtempSync(join(tmpdir(), "discord-mcp-sql-"));
const dbPath = join(directory, "discord.db");
const archive = createArchive({ dbPath });
const channelId = archive.channel({ name: "general" });
const messageId = archive.message({
	channelId,
	authorId: archive.accountId,
	content: "hello\tworld",
	at: "2026-12-01T10:00:00Z",
});

afterAll(() => rmSync(directory, { recursive: true }));

const run = (query: string, timeoutMs = 10_000) =>
	runReadonlyQuery({ dbPath, query, maxRows: 2, timeoutMs });

test("returns rows as text with ids printed in full", async () => {
	expect(await run("SELECT id, content, NULL AS missing FROM messages;")).toBe(
		`id\tcontent\tmissing\n${messageId}\thello world\tNULL\n(1 row.)`,
	);
});

test("caps the rows and says that more exist", async () => {
	const output = await run(
		"WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 5) SELECT x FROM n",
	);
	expect(output).toBe(
		"x\n1\n2\n(First 2 rows shown, more exist. Add LIMIT and OFFSET to page, aggregate, or raise max_rows.)",
	);
});

test.each([
	"DELETE FROM messages",
	"PRAGMA journal_mode = DELETE",
	"SELECT 1; DELETE FROM messages",
	"WITH gone AS (SELECT 1) DELETE FROM messages",
	"SELECT 1) ; DROP TABLE messages; SELECT * FROM (SELECT 1",
	"INSERT INTO messages (id) VALUES (1) RETURNING id",
])("rejects %p and leaves the data alone", async (query) => {
	await expect(run(query)).rejects.toThrow(ToolError);
	expect(await run("SELECT count(*) AS n FROM messages")).toBe(
		"n\n1\n(1 row.)",
	);
});

test("stops a query that would run forever", async () => {
	const started = performance.now();
	const runaway = run(
		"WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n",
		300,
	);
	await expect(runaway).rejects.toThrow(
		"The query was stopped after 0.3 seconds",
	);
	// The call returns once the child process is gone, not merely abandoned.
	expect(performance.now() - started).toBeLessThan(3000);
});
