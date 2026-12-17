import { expect, test } from "bun:test";
import { DEFAULT_USER_AGENT, loadMcpConfig, loadSyncConfig } from "./config";

test("empty variables fall back to defaults, as they do in a compose env file", () => {
	const config = loadSyncConfig({
		DISCORD_TOKEN: "token",
		DISCORD_USER_AGENT: "",
		SYNC_EXCLUDE_GUILDS: " 111111111111111111, 222222222222222222 ",
	});

	expect(config.userAgent).toBe(DEFAULT_USER_AGENT);
	expect(config.excludeGuilds).toEqual(["111111111111111111", "222222222222222222"]);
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
	expect(() => loadMcpConfig({ MCP_TRANSPORT: "http" })).toThrow(/MCP_AUTH_TOKEN/);
	expect(loadMcpConfig({}).transport).toEqual({ type: "stdio" });
	expect(
		loadMcpConfig({ MCP_TRANSPORT: "http", MCP_AUTH_TOKEN: "0123456789abcdef" }).transport,
	).toEqual({ type: "http", host: "0.0.0.0", port: 3000, authToken: "0123456789abcdef" });
});
