import { type AnyColumn, sql } from "drizzle-orm";
import { customType } from "drizzle-orm/sqlite-core";
import { DISCORD_EPOCH_MS } from "../lib/snowflake";

/**
 * Column types for a database opened with `safeIntegers: true`.
 *
 * In that mode bun:sqlite returns every INTEGER as a bigint, which is what lets
 * us store Discord snowflakes losslessly. These types convert at the driver
 * boundary so the rest of the code sees strings, numbers and booleans.
 *
 * Raw `sql` fragments bypass these types and yield bigints: map them with
 * `.mapWith(Number)` or `.mapWith(table.column)`.
 */

/** A Discord snowflake: INTEGER in SQLite, decimal string in TypeScript. */
export const snowflake = customType<{ data: string; driverData: bigint }>({
	dataType: () => "integer",
	toDriver: (value) => BigInt(value),
	fromDriver: (value) => String(value),
});

/** A regular integer that fits in a JS number (counts, flags, Unix milliseconds). */
export const int = customType<{ data: number; driverData: bigint }>({
	dataType: () => "integer",
	toDriver: (value) => BigInt(value),
	fromDriver: (value) => Number(value),
});

export const bool = customType<{ data: boolean; driverData: bigint }>({
	dataType: () => "integer",
	toDriver: (value) => (value ? 1n : 0n),
	fromDriver: (value) => value !== 0n,
});

/** Creation time (Unix ms) of a snowflake column, computed in SQL. */
export const snowflakeMs = (column: AnyColumn) =>
	sql<number>`((${column} >> 22) + ${sql.raw(String(DISCORD_EPOCH_MS))})`.mapWith(
		Number,
	);
