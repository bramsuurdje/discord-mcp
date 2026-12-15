/**
 * Discord IDs ("snowflakes") are 64-bit integers that embed their creation time.
 * We pass them around as decimal strings in TypeScript (JS numbers lose precision
 * above 2^53) and store them as INTEGER in SQLite, so ordering by id is ordering by time.
 */

export const DISCORD_EPOCH_MS = 1420070400000;

/** Creation time of a snowflake, in Unix milliseconds. */
export function snowflakeToMs(id: string): number {
	return Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS;
}

/**
 * Smallest snowflake that could have been created at `ms`. Use it to turn a time
 * bound into an id bound: `id >= msToSnowflake(t)` means "sent at or after t".
 */
export function msToSnowflake(ms: number): string {
	const sinceEpoch = BigInt(Math.trunc(ms) - DISCORD_EPOCH_MS);

	return String(sinceEpoch <= 0n ? 0n : sinceEpoch << 22n);
}

/** True when `a` is a newer snowflake than `b`. */
export function isNewer(a: string, b: string): boolean {
	return BigInt(a) > BigInt(b);
}
