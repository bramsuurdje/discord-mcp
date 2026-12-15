import { loadSyncConfig } from "../config";
import { openReadonlyClient } from "../db";

/**
 * Docker HEALTHCHECK for discord-sync: `bun run src/sync/healthcheck.ts`.
 * Exits 0 when the daemon wrote a heartbeat in the last minute and is not in a
 * fatal state, 1 otherwise (including when the database does not exist yet).
 * Read-only: it never creates or migrates the database.
 */

const MAX_HEARTBEAT_AGE_MS = 60_000;

function isHealthy() {
	const client = openReadonlyClient(loadSyncConfig().dbPath);

	try {
		const state = client
			.query<{ heartbeat_at: bigint; fatal_error: string | null }, []>(
				"SELECT heartbeat_at, fatal_error FROM sync_state WHERE id = 1",
			)
			.get();

		return (
			state != null &&
			state.fatal_error === null &&
			Date.now() - Number(state.heartbeat_at) < MAX_HEARTBEAT_AGE_MS
		);
	} finally {
		client.close();
	}
}

let healthy = false;

try {
	healthy = isHealthy();
} catch (error) {
	console.error(String(error));
}

process.exit(healthy ? 0 : 1);
