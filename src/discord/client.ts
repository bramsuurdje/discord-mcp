import { z } from "zod";
import type { SyncConfig } from "../config";
import type { Logger } from "../lib/logger";
import { type Clock, createLimiter } from "./limiter";
import {
	channelSchema,
	guildSchema,
	messageSchema,
	roleSchema,
	threadSearchSchema,
	userSchema,
} from "./schemas";

export const MESSAGE_PAGE_SIZE = 100;
export const GUILD_PAGE_SIZE = 200;
export const THREAD_PAGE_SIZE = 25;

/** Attempts per request for 5xx responses and network errors. 429s do not count. */
const MAX_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 1000;
const RATE_LIMIT_PAD_MS = 250;

/** Used when a 429 carries neither `retry_after` nor a `Retry-After` header. */
const UNKNOWN_RETRY_AFTER_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** A non-2xx answer from the Discord API. `message` is safe to show to a user. */
export class DiscordApiError extends Error {
	constructor(
		readonly status: number,
		detail: string,
		readonly code?: number,
	) {
		super(`Discord API error ${status}: ${detail}`);
		this.name = "DiscordApiError";
	}

	/** True when Discord no longer accepts the token. Nothing may be sent after this. */
	get tokenRejected() {
		return this.status === 401;
	}

	/** How Discord says "you cannot read this": the channel access to record, if this is that. */
	get deniedAccess() {
		if (this.status === 403) return "forbidden" as const;

		if (this.status === 404) return "not_found" as const;

		return undefined;
	}
}

const errorBodySchema = z.object({
	message: z.string(),
	code: z.number().optional(),
});

const rateLimitBodySchema = z.object({ retry_after: z.number() });
const noContent = z.undefined();

type Query = Record<string, string | number | boolean | undefined>;

/**
 * The only code that talks to Discord. Every call resolves after exactly one
 * successful exchange; pacing, 429 waits and 5xx retries happen underneath, all
 * behind one serial limiter.
 *
 * `onResponse` fires for every response received and `onRateLimited` for every
 * 429, so the daemon can keep `sync_state` up to date.
 */
export function createDiscordClient(options: {
	config: Pick<SyncConfig, "apiBase" | "token" | "userAgent" | "requestIntervalMs">;
	clock: Clock;
	/** Aborts the in-flight request and any wait: used for shutdown. */
	signal: AbortSignal;
	log: Logger;
	onResponse: () => void;
	onRateLimited: (until: number) => void;
}) {
	const { config, clock, signal, log } = options;

	const limiter = createLimiter({
		intervalMs: config.requestIntervalMs,
		clock,
		signal,
	});

	/** How long a 429 asks us to wait: the body's `retry_after`, else the `Retry-After` header. */
	async function retryAfterMs(response: Response) {
		const body = rateLimitBodySchema.safeParse(await response.json().catch(() => undefined));

		const seconds = body.success
			? body.data.retry_after
			: Number.parseFloat(response.headers.get("retry-after") ?? "");

		return Number.isFinite(seconds) ? seconds * 1000 : UNKNOWN_RETRY_AFTER_MS;
	}

	/** Applies an exhausted bucket to all traffic: simpler and gentler than per-bucket bookkeeping. */
	function respectRateLimitHeaders(headers: Headers) {
		if (headers.get("x-ratelimit-remaining") !== "0") return;

		const resetAfter = Number.parseFloat(headers.get("x-ratelimit-reset-after") ?? "");

		if (Number.isFinite(resetAfter)) {
			limiter.pauseUntil(clock.now() + resetAfter * 1000);
		}
	}

	/**
	 * One paced exchange with Discord or its CDN. Retries 429s (after the wait
	 * Discord asks for) and 5xx/network errors (with exponential backoff) while
	 * holding the limiter, then hands the final response to `read`, which
	 * consumes the body before the next request may start.
	 */
	function send<T>(
		url: string,
		init: RequestInit,
		read: (response: Response) => Promise<T>,
	): Promise<T> {
		return limiter.run(async (slot) => {
			const backOff = (failures: number) =>
				limiter.pauseUntil(clock.now() + BACKOFF_BASE_MS * 2 ** (failures - 1));

			let failures = 0;

			for (;;) {
				await slot();
				let response: Response;

				try {
					response = await fetch(url, {
						...init,
						signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
					});
				} catch (error) {
					failures += 1;

					if (signal.aborted || failures >= MAX_ATTEMPTS) throw error;
					log.warn("request failed, retrying", { error: String(error) });
					backOff(failures);
					continue;
				}

				options.onResponse();
				respectRateLimitHeaders(response.headers);

				if (response.status === 429) {
					const until = clock.now() + (await retryAfterMs(response)) + RATE_LIMIT_PAD_MS;

					limiter.pauseUntil(until);
					options.onRateLimited(until);
					continue;
				}

				if (response.status >= 500) {
					failures += 1;

					if (failures < MAX_ATTEMPTS) {
						await response.body?.cancel();
						log.warn("server error, retrying", { status: response.status });
						backOff(failures);
						continue;
					}
				}

				return read(response);
			}
		});
	}

	/** Calls the API and validates the answer. Use `noContent` for 204 endpoints. */
	function request<Schema extends z.ZodType>(
		method: string,
		path: string,
		schema: Schema,
		input: { query?: Query; body?: unknown } = {},
	): Promise<z.output<Schema>> {
		const url = new URL(`${config.apiBase}${path}`);

		for (const [key, value] of Object.entries(input.query ?? {})) {
			if (value !== undefined) url.searchParams.set(key, String(value));
		}

		const init = {
			method,
			headers: {
				Authorization: config.token,
				"User-Agent": config.userAgent,
				...(input.body !== undefined && {
					"Content-Type": "application/json",
				}),
			},
			body: input.body === undefined ? undefined : JSON.stringify(input.body),
		};

		return send(url.href, init, async (response) => {
			const data: unknown =
				response.status === 204 ? undefined : await response.json().catch(() => undefined);

			if (!response.ok) {
				const error = errorBodySchema.safeParse(data);
				throw new DiscordApiError(
					response.status,
					error.data?.message ?? response.statusText,
					error.data?.code,
				);
			}

			const parsed = schema.safeParse(data);

			if (!parsed.success) {
				throw new Error(
					`Unexpected response from ${method} ${path}:\n${z.prettifyError(parsed.error)}`,
				);
			}

			return parsed.data;
		});
	}

	const messagePath = (channelId: string, messageId: string) =>
		`/channels/${channelId}/messages/${messageId}`;

	const reactionPath = (channelId: string, messageId: string, emoji: string) =>
		`${messagePath(channelId, messageId)}/reactions/${encodeURIComponent(emoji)}/@me`;

	return {
		getMe: () => request("GET", "/users/@me", userSchema),

		/** One page of at most GUILD_PAGE_SIZE guilds, after the given guild id. */
		listGuilds: (after?: string) =>
			request("GET", "/users/@me/guilds", z.array(guildSchema), {
				query: { limit: GUILD_PAGE_SIZE, after },
			}),

		listDmChannels: () => request("GET", "/users/@me/channels", z.array(channelSchema)),

		/** Includes channels the account cannot read; threads are not listed. */
		listGuildChannels: (guildId: string) =>
			request("GET", `/guilds/${guildId}/channels`, z.array(channelSchema)),

		listGuildRoles: (guildId: string) =>
			request("GET", `/guilds/${guildId}/roles`, z.array(roleSchema)),

		/**
		 * Newest first. Without a position: the newest messages. `after` returns
		 * the messages immediately after that id, not the newest ones.
		 */
		listMessages: (
			channelId: string,
			position: { before?: string; after?: string; around?: string } = {},
			limit = MESSAGE_PAGE_SIZE,
		) =>
			request("GET", `/channels/${channelId}/messages`, z.array(messageSchema), {
				query: { limit, ...position },
			}),

		/** The only way a user account can list threads. Most recently active first. */
		searchThreads: (channelId: string, page: { archived: boolean; offset: number }) =>
			request("GET", `/channels/${channelId}/threads/search`, threadSearchSchema, {
				query: {
					archived: page.archived,
					sort_by: "last_message_time",
					sort_order: "desc",
					limit: THREAD_PAGE_SIZE,
					offset: page.offset,
				},
			}),

		/** `nonce` makes a repeated send return the first message instead of posting twice. */
		createMessage: (
			channelId: string,
			message: { content: string; nonce: string; replyToMessageId?: string },
		) =>
			request("POST", `/channels/${channelId}/messages`, messageSchema, {
				body: {
					content: message.content,
					nonce: message.nonce,
					enforce_nonce: true,
					...(message.replyToMessageId && {
						message_reference: { message_id: message.replyToMessageId },
					}),
				},
			}),

		editMessage: (channelId: string, messageId: string, content: string) =>
			request("PATCH", messagePath(channelId, messageId), messageSchema, {
				body: { content },
			}),

		deleteMessage: (channelId: string, messageId: string) =>
			request("DELETE", messagePath(channelId, messageId), noContent),

		/** `emoji` is a unicode emoji, or `name:id` for a custom one. */
		addReaction: (channelId: string, messageId: string, emoji: string) =>
			request("PUT", reactionPath(channelId, messageId, emoji), noContent),

		removeReaction: (channelId: string, messageId: string, emoji: string) =>
			request("DELETE", reactionPath(channelId, messageId, emoji), noContent),

		/** Streams a CDN file to `destination`. Signed URLs need no token, so none is sent. */
		download: (url: string, destination: string) =>
			send(url, { headers: { "User-Agent": config.userAgent } }, async (response) => {
				if (!response.ok) {
					throw new Error(`Download failed with HTTP ${response.status}`);
				}

				await Bun.write(destination, response);
			}),
	};
}

export type DiscordClient = ReturnType<typeof createDiscordClient>;
