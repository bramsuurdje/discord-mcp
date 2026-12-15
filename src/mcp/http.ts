import { createHash, timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer } from "./server";
import type { Deps } from "./tool";

/**
 * The Streamable HTTP transport, as a fetch handler for Bun.serve.
 *
 *   GET  /health   200, no authentication, no data
 *   POST /mcp      MCP, requires `Authorization: Bearer <token>`
 *
 * It is stateless: every request gets its own server and transport, so there
 * are no sessions to track and any request can go to any process.
 */

const digest = (value: string) => createHash("sha256").update(value).digest();

export function createHttpHandler(deps: Deps, authToken: string) {
	const expected = digest(`Bearer ${authToken}`);
	// Hashing first gives both sides the same length, which timingSafeEqual needs.
	const isAuthorized = (request: Request) =>
		timingSafeEqual(
			digest(request.headers.get("authorization") ?? ""),
			expected,
		);

	return async (request: Request): Promise<Response> => {
		const { pathname } = new URL(request.url);
		if (pathname === "/health" && request.method === "GET") {
			return new Response("ok");
		}
		if (pathname !== "/mcp") {
			return new Response("Not found", { status: 404 });
		}
		if (!isAuthorized(request)) {
			return new Response("Unauthorized", {
				status: 401,
				headers: { "WWW-Authenticate": "Bearer" },
			});
		}
		if (request.method !== "POST") {
			return new Response("Method not allowed", {
				status: 405,
				headers: { Allow: "POST" },
			});
		}

		const transport = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
		});
		await createServer(deps).connect(transport);
		return transport.handleRequest(request);
	};
}
