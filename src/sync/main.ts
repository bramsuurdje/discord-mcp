import { loadSyncConfig } from "../config";
import { openDb } from "../db";
import { createLogger } from "../lib/logger";
import { startDaemon } from "./daemon";

/**
 * Entrypoint of the discord-sync daemon: `bun run sync`.
 * Runs until SIGTERM or SIGINT, then abandons the in-flight request and closes
 * the database. Anything left mid-flight is requeued on the next start.
 */

const config = loadSyncConfig();
const log = createLogger("sync", config.logLevel);

const shutdown = new AbortController();

for (const name of ["SIGTERM", "SIGINT"] as const) {
	process.once(name, () => {
		log.info("shutting down", { signal: name });
		shutdown.abort();
	});
}

const db = openDb(config.dbPath, { migrate: true });

try {
	const daemon = await startDaemon({
		config,
		db,
		log,
		signal: shutdown.signal,
	});

	await daemon.run();
} catch (error) {
	if (!shutdown.signal.aborted) throw error;
} finally {
	db.$client.close();
}
