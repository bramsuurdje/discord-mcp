import { expect, test } from "bun:test";
import { loadMcpConfig, loadSyncConfig } from "./config";

test("empty variables fall back to defaults, as they do in a compose env file", () => {
	const config = loadSyncConfig({
		DISCORD_TOKEN: "token",
		DISCORD_USER_AGENT: "",
		SYNC_EXCLUDE_GUILDS: " 111111111111111111, 222222222222222222 ",
	});

	expect(config.userAgent).toBe("discord-mcp/0.1");
	expect(config.excludeGuilds).toEqual([
		"111111111111111111",
		"222222222222222222",
	]);
	expect(config.dbPath).toBe("data/discord.db");
});

test("the request interval cannot go below one request per second", () => {
	expect(() =>
		loadSyncConfig({
			DISCORD_TOKEN: "token",
			DISCORD_REQUEST_INTERVAL_MS: "500",
		}),
	).toThrow(/DISCORD_REQUEST_INTERVAL_MS/);
});

test("the HTTP transport refuses to start without an auth token", () => {
	expect(() => loadMcpConfig({ MCP_TRANSPORT: "http" })).toThrow(
		/MCP_AUTH_TOKEN/,
	);
	expect(loadMcpConfig({}).transport).toBe("stdio");
});
