import type { SyncConfig } from "../config";
import type { Db } from "../db";
import type { DiscordClient } from "../discord/client";
import type { Clock } from "../discord/limiter";
import type { Logger } from "../lib/logger";

/** What every piece of sync work needs. Built once by the daemon. */
export type SyncContext = {
	config: SyncConfig;
	db: Db;
	discord: DiscordClient;
	clock: Clock;
	log: Logger;
};
