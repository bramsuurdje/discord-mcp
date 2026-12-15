import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadMcpConfig, type McpConfig } from "../config";
import { openDb } from "../db";
import { createLogger } from "../lib/logger";
import { createHttpHandler } from "./http";
import { createServer } from "./server";
import type { Deps } from "./tool";

/**
 * Entrypoint of discord-mcp (`bun run mcp`). MCP_TRANSPORT picks how clients
 * connect: `stdio` for a client that spawns this process, `http` for clients
 * on other machines. Logs go to stderr: stdout belongs to the stdio transport.
 */

/** A tool call may wait up to 120 seconds for the daemon before it answers. */
const HTTP_IDLE_TIMEOUT_SECONDS = 180;

async function start(config: McpConfig, deps: Deps) {
	if (config.transport === "stdio") {
		await createServer(deps).connect(new StdioServerTransport());
		deps.log.info("listening on stdio");

		return;
	}

	if (!config.authToken) {
		throw new Error("MCP_AUTH_TOKEN is required when MCP_TRANSPORT=http");
	}

	const server = Bun.serve({
		hostname: config.host,
		port: config.port,
		idleTimeout: HTTP_IDLE_TIMEOUT_SECONDS,
		fetch: createHttpHandler(deps, config.authToken),
	});

	deps.log.info("listening on http", { url: `${server.url}mcp` });
}

const config = loadMcpConfig();
const log = createLogger("mcp", config.logLevel);

try {
	// discord-sync owns the schema: this fails with a clear message when the
	// database does not exist yet or is older than this code.
	const db = openDb(config.dbPath, { migrate: false });
	await start(config, { db, config, log });
} catch (error) {
	log.error("failed to start", {
		error: error instanceof Error ? error.message : String(error),
	});
	process.exit(1);
}
