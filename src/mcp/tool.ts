import type {
	CallToolResult,
	ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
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

/** Tools return plain text, or content blocks when they return a file. */
export type ToolOutput = string | Content;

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

const text = (value: string): Content => [{ type: "text", text: value }];

/**
 * Wraps the body of a tool for `server.registerTool`. Every tool goes through
 * here so they all fail the same way: a ToolError becomes an `isError` result
 * with its message, anything else is a bug that is logged and reported without
 * a stack trace.
 */
export function tool<Args>(
	deps: Deps,
	run: (args: Args) => ToolOutput | Promise<ToolOutput>,
) {
	return async (args: Args): Promise<CallToolResult> => {
		try {
			const output = await run(args);
			return { content: typeof output === "string" ? text(output) : output };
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
