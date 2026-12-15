import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { McpConfig } from "../config";
import type { Db } from "../db";
import type { Logger } from "../lib/logger";

/** Everything a tool needs. Tests pass an in-memory database. */
export type Deps = {
	db: Db;
	config: Pick<McpConfig, "dbPath" | "dataDir">;
	log: Logger;
};

/**
 * A problem the caller can act on: a wrong id, a rejected argument, an action
 * Discord refused. The message is returned as the tool's error text, so it
 * should say what to do next.
 */
export class ToolError extends Error {}

type Content = CallToolResult["content"];

/** Reads the archive only. */
export const READ_ONLY = {
	readOnlyHint: true,
	openWorldHint: false,
} satisfies ToolAnnotations;

/** Queues a request to Discord through the outbox. */
export const queues = (hints: { destructive: boolean; idempotent: boolean }) =>
	({
		readOnlyHint: false,
		destructiveHint: hints.destructive,
		idempotentHint: hints.idempotent,
		openWorldHint: true,
	}) satisfies ToolAnnotations;

/** A single text block, which is what nearly every tool returns. */
export const text = (value: string): Content => [{ type: "text", text: value }];

/**
 * Wraps the body of a tool that returns content blocks (a file) for
 * `server.registerTool`. Every tool goes through here so they all fail the
 * same way: a ToolError becomes an `isError` result with its message, anything
 * else is a bug that is logged and reported without a stack trace.
 */
export function contentTool<Args>(deps: Deps, run: (args: Args) => Content | Promise<Content>) {
	return async (args: Args): Promise<CallToolResult> => {
		try {
			return { content: await run(args) };
		} catch (error) {
			if (error instanceof ToolError) {
				return { isError: true, content: text(error.message) };
			}

			const message = error instanceof Error ? error.message : String(error);
			deps.log.error("tool failed", {
				error: error instanceof Error ? error.stack : message,
			});

			return {
				isError: true,
				content: text(
					`Unexpected server error: ${message}. This is not a problem with your arguments.`,
				),
			};
		}
	};
}

/** Wraps the body of a tool that returns plain text. See contentTool for how it fails. */
export const tool = <Args>(deps: Deps, run: (args: Args) => string | Promise<string>) =>
	contentTool(deps, async (args: Args) => text(await run(args)));
