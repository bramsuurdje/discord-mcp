import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import * as schema from "./schema";

const MIGRATIONS_FOLDER = join(import.meta.dir, "../../drizzle");

/**
 * Opens the shared SQLite database in WAL mode so discord-sync can write while
 * discord-mcp reads.
 *
 * discord-sync owns the schema and passes `migrate: true`. discord-mcp passes
 * `migrate: false` and gets a clear error when the schema is missing or older
 * than the code, instead of racing the daemon to migrate.
 *
 * Pass ":memory:" as the path in tests.
 */
export function openDb(path: string, options: { migrate: boolean }) {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });

	// safeIntegers is what keeps snowflakes lossless, see ./columns.ts.
	const client = new Database(path, { create: true, safeIntegers: true });
	client.run("PRAGMA journal_mode = WAL");
	client.run("PRAGMA synchronous = NORMAL");
	client.run("PRAGMA busy_timeout = 5000");

	const db = drizzle(client, { schema });
	if (options.migrate) {
		migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
	} else {
		assertSchemaIsCurrent(client);
	}
	return db;
}

export type Db = ReturnType<typeof openDb>;

/**
 * Opens a second, read-only connection to the same database file, for running
 * untrusted SQL. Returns the raw bun:sqlite handle: integers come back as bigints.
 */
export function openReadonlyClient(path: string): Database {
	const client = new Database(path, { readonly: true, safeIntegers: true });
	client.run("PRAGMA busy_timeout = 5000");
	return client;
}

function assertSchemaIsCurrent(client: Database) {
	const expected = readMigrationFiles({
		migrationsFolder: MIGRATIONS_FOLDER,
	}).at(-1)?.folderMillis;
	const hasMigrationsTable = client
		.query(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
		)
		.get();
	const applied = hasMigrationsTable
		? client
				.query<{ latest: bigint | null }, []>(
					"SELECT max(created_at) AS latest FROM __drizzle_migrations",
				)
				.get()?.latest
		: null;

	if (
		expected === undefined ||
		applied == null ||
		Number(applied) !== expected
	) {
		throw new Error(
			"The database schema is missing or out of date. Start discord-sync first: it creates and migrates the database.",
		);
	}
}
