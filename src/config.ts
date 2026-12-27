import { join } from "node:path";
import { z } from "zod";

/**
 * All configuration comes from environment variables. Each process loads only
 * the config it needs: the MCP server never sees the Discord token.
 */

const idList = z
	.string()
	.default("")
	.transform((value) =>
		value
			.split(",")
			.map((id) => id.trim())
			.filter(Boolean),
	)
	.pipe(z.array(z.string().regex(/^\d+$/, "expected a comma-separated list of Discord ids")));

const flag = z.enum(["true", "false"]).transform((value) => value === "true");

const seconds = (fallback: number, min: number) =>
	z.coerce
		.number()
		.int()
		.min(min)
		.default(fallback)
		.transform((value) => value * 1000);

/**
 * Default User-Agent: stable Chrome on Windows in the reduced format browsers send,
 * so requests look like the Discord web app. Bump the major version now and then.
 */
export const DEFAULT_USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36";

/**
 * Default model for image descriptions. In a comparison of cheap vision models it
 * gave the most specific answers, for about $0.03 per thousand images, and many
 * providers serve it.
 */
export const DEFAULT_VISION_MODEL = "qwen/qwen4-35b-a3b";

const baseSchema = z.object({
	DATA_DIR: z.string().min(1).default("./data"),
	LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

const syncSchema = baseSchema.extend({
	DISCORD_TOKEN: z.string().min(1, "DISCORD_TOKEN is required"),
	DISCORD_API_BASE: z.url().default("https://discord.com/api/v10"),
	DISCORD_USER_AGENT: z.string().min(1).default(DEFAULT_USER_AGENT),
	/** Minimum gap between two requests to Discord. Cannot go below 1 request per second. */
	DISCORD_REQUEST_INTERVAL_MS: z.coerce.number().int().min(1000).default(1000),
	SYNC_THREADS: flag.default(true),
	/** A full sync re-scans a channel for threads only when its last scan is older than this. */
	SYNC_THREAD_INTERVAL_SECONDS: seconds(21600, 300),
	SYNC_DMS: flag.default(true),
	/** When set, only these guilds are synced. */
	SYNC_INCLUDE_GUILDS: idList,
	SYNC_EXCLUDE_GUILDS: idList,
	SYNC_EXCLUDE_CHANNELS: idList,
	/** Read the text in every archived image, on this machine. */
	IMAGE_OCR: flag.default(true),
	/** When set, images are also sent to OpenRouter for a description. */
	OPENROUTER_API_KEY: z.string().min(1).optional(),
	OPENROUTER_MODEL: z.string().min(1).default(DEFAULT_VISION_MODEL),
	OPENROUTER_API_BASE: z.url().default("https://openrouter.ai/api/v1"),
});

const mcpSchema = baseSchema
	.extend({
		MCP_TRANSPORT: z.enum(["stdio", "http"]).default("stdio"),
		MCP_HOST: z.string().min(1).default("0.0.0.0"),
		MCP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
		/** Bearer token clients must send in HTTP mode. */
		MCP_AUTH_TOKEN: z.string().min(16).optional(),
	})
	// The HTTP transport exposes private messages, so it does not exist without a token.
	.transform((env, ctx) => {
		if (env.MCP_TRANSPORT === "stdio") return { ...env, transport: { type: "stdio" as const } };

		if (env.MCP_AUTH_TOKEN === undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["MCP_AUTH_TOKEN"],
				message: "MCP_AUTH_TOKEN (16+ characters) is required when MCP_TRANSPORT=http",
			});

			return z.NEVER;
		}

		return {
			...env,
			transport: {
				type: "http" as const,
				host: env.MCP_HOST,
				port: env.MCP_PORT,
				authToken: env.MCP_AUTH_TOKEN,
			},
		};
	});

/** Filesystem layout under DATA_DIR, shared by both processes. */
function paths(dataDir: string) {
	return {
		dataDir,
		dbPath: join(dataDir, "discord.db"),
		attachmentsDir: join(dataDir, "attachments"),
	};
}

/** Empty variables count as unset, so `FOO=` in an env file falls back to the default. */
function parse<Schema extends z.ZodType>(schema: Schema, env: NodeJS.ProcessEnv): z.output<Schema> {
	const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));

	const result = schema.safeParse(set);

	if (!result.success) {
		throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`);
	}

	return result.data;
}

export function loadSyncConfig(env: NodeJS.ProcessEnv = process.env) {
	const parsed = parse(syncSchema, env);

	return {
		...paths(parsed.DATA_DIR),
		logLevel: parsed.LOG_LEVEL,
		token: parsed.DISCORD_TOKEN,
		apiBase: parsed.DISCORD_API_BASE,
		userAgent: parsed.DISCORD_USER_AGENT,
		requestIntervalMs: parsed.DISCORD_REQUEST_INTERVAL_MS,
		syncThreads: parsed.SYNC_THREADS,
		threadIntervalMs: parsed.SYNC_THREAD_INTERVAL_SECONDS,
		syncDms: parsed.SYNC_DMS,
		includeGuilds: parsed.SYNC_INCLUDE_GUILDS,
		excludeGuilds: parsed.SYNC_EXCLUDE_GUILDS,
		excludeChannels: parsed.SYNC_EXCLUDE_CHANNELS,
		imageOcr: parsed.IMAGE_OCR,
		/** Undefined when images are not to be described. */
		openRouter:
			parsed.OPENROUTER_API_KEY === undefined
				? undefined
				: {
						apiKey: parsed.OPENROUTER_API_KEY,
						model: parsed.OPENROUTER_MODEL,
						apiBase: parsed.OPENROUTER_API_BASE,
					},
	};
}

export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env) {
	const parsed = parse(mcpSchema, env);

	return {
		...paths(parsed.DATA_DIR),
		logLevel: parsed.LOG_LEVEL,
		transport: parsed.transport,
	};
}

/** Where the data lives, for tools that need nothing else (the Docker healthcheck). */
export function loadPaths(env: NodeJS.ProcessEnv = process.env) {
	return paths(parse(baseSchema, env).DATA_DIR);
}

export type SyncConfig = ReturnType<typeof loadSyncConfig>;

export type McpConfig = ReturnType<typeof loadMcpConfig>;
