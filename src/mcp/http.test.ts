import { expect, test } from "bun:test";
import { createHttpHandler } from "./http";
import { createArchive } from "./test-fixture";

const TOKEN = "correct-horse-battery-staple";
const handle = createHttpHandler(createArchive().deps, TOKEN);

const listTools = (headers: Record<string, string>) =>
	handle(
		new Request("http://discord-mcp.test/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				...headers,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		}),
	);

test("health is open and says nothing about the archive", async () => {
	const response = await handle(new Request("http://discord-mcp.test/health"));
	expect(response.status).toBe(200);
	expect(await response.text()).toBe("ok");
});

test.each([
	["no header", {}],
	["a wrong token", { Authorization: "Bearer wrong-horse-battery-staple" }],
	["a prefix of the token", { Authorization: `Bearer ${TOKEN.slice(0, -1)}` }],
	["the token without the scheme", { Authorization: TOKEN }],
])("rejects %s", async (_, headers) => {
	const response = await listTools(headers);
	expect(response.status).toBe(401);
	expect(await response.text()).toBe("Unauthorized");
});

test("serves MCP to a client with the token, without a session", async () => {
	const response = await listTools({ Authorization: `Bearer ${TOKEN}` });
	expect(response.status).toBe(200);
	expect(response.headers.get("mcp-session-id")).toBeNull();
	expect(await response.text()).toContain('"name":"search_messages"');
});
