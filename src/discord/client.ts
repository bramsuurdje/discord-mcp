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

/** The CDN refused to serve a file. */
export class DownloadError extends Error {
	constructor(readonly status: number) {
		super(`Download failed with HTTP ${status}`);
	}
}

const errorBodySchema = z.object({
	message: z.string(),
	code: z.number().optional(),
});

const rateLimitBodySchema = z.object({
	retry_after: z.number(),
	global: z.boolean().optional(),
});

const noContent = z.undefined();

type Query = Record<string, string | number | boolean | undefined>;

/** One 429, as reported to `onRateLimited`. */
export type RateLimitHit = {
	/** Method and path template, e.g. `GET /channels/:id/messages`. */
	route: string;
	/** When the request is retried. */
	until: number;
	/** `X-RateLimit-Scope` and `X-RateLimit-Bucket`, when Discord sent them. */
	scope: string | null;
	bucket: string | null;
	/** The spacing the route is held to from now on. Absent when the 429 was not about the route. */
	routeSpacingMs?: number;
};

/**
 * A request path with its template: the same path with every id replaced by
 * `:id`. The template names the route in logs and is what pacing is keyed on,
 * so a limit learned in one channel holds for the same call in every channel.
 */
function route(strings: TemplateStringsArray, ...ids: string[]) {
	return { path: String.raw(strings, ...ids), template: strings.join(":id") };
}

/**
 * The only code that talks to Discord. Every call resolves after exactly one
 * successful exchange; pacing, 429 waits and 5xx retries happen underneath, all
 * behind one serial limiter.
 *
 * A route that answers 429 is slowed down from then on: each 429 adds the wait
 * Discord asked for to the spacing between requests to that route, so the
 * steady state is no 429s instead of one for every request that came too soon.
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
	onRateLimited: (hit: RateLimitHit) => void;
}) {
	const { config, clock, signal, log } = options;

	const limiter = createLimiter({
		intervalMs: config.requestIntervalMs,
		clock,
		signal,
	});

	/**
	 * What a 429 asks for: how long to wait, and whether it is about the route.
	 * Only Discord's own JSON body says so. A global limit, or a 429 from a proxy
	 * in front of Discord (which only has a `Retry-After` header), is not.
	 */
	async function readRateLimit(response: Response) {
		const body = rateLimitBodySchema.safeParse(await response.json().catch(() => undefined));

		if (body.success) {
			return { waitMs: body.data.retry_after * 1000, aboutRoute: !body.data.global };
		}

		const seconds = Number.parseFloat(response.headers.get("retry-after") ?? "");

		return {
			waitMs: Number.isFinite(seconds) ? seconds * 1000 : UNKNOWN_RETRY_AFTER_MS,
			aboutRoute: false,
		};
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
	 * consumes the body before the next request may start. `routeName` is the
	 * method and path template the exchange is paced and logged under.
	 */
	function send<T>(
		routeName: string,
		url: string,
		init: RequestInit,
		read: (response: Response) => Promise<T>,
	): Promise<T> {
		return limiter.run(routeName, async (slot) => {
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
					const limit = await readRateLimit(response);
					const waitMs = limit.waitMs + RATE_LIMIT_PAD_MS;
					const until = clock.now() + waitMs;

					limiter.pauseUntil(until);
					options.onRateLimited({
						route: routeName,
						until,
						scope: response.headers.get("x-ratelimit-scope"),
						bucket: response.headers.get("x-ratelimit-bucket"),
						routeSpacingMs: limit.aboutRoute ? limiter.widen(routeName, waitMs) : undefined,
					});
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
		{ path, template }: ReturnType<typeof route>,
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

		return send(`${method} ${template}`, url.href, init, async (response) => {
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

	const messageRoute = (channelId: string, messageId: string) =>
		route`/channels/${channelId}/messages/${messageId}`;

	const reactionRoute = (channelId: string, messageId: string, emoji: string) =>
		route`/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`;

	return {
		getMe: () => request("GET", route`/users/@me`, userSchema),

		/** One page of at most GUILD_PAGE_SIZE guilds, after the given guild id. */
		listGuilds: (after?: string) =>
			request("GET", route`/users/@me/guilds`, z.array(guildSchema), {
				query: { limit: GUILD_PAGE_SIZE, after },
			}),

		listDmChannels: () => request("GET", route`/users/@me/channels`, z.array(channelSchema)),

		/** Includes channels the account cannot read; threads are not listed. */
		listGuildChannels: (guildId: string) =>
			request("GET", route`/guilds/${guildId}/channels`, z.array(channelSchema)),

		listGuildRoles: (guildId: string) =>
			request("GET", route`/guilds/${guildId}/roles`, z.array(roleSchema)),

		/**
		 * Newest first. Without a position: the newest messages. `after` returns
		 * the messages immediately after that id, not the newest ones.
		 */
		listMessages: (
			channelId: string,
			position: { before?: string; after?: string; around?: string } = {},
			limit = MESSAGE_PAGE_SIZE,
		) =>
			request("GET", route`/channels/${channelId}/messages`, z.array(messageSchema), {
				query: { limit, ...position },
			}),

		/** The only way a user account can list threads. Most recently active first. */
		searchThreads: (channelId: string, page: { archived: boolean; offset: number }) =>
			request("GET", route`/channels/${channelId}/threads/search`, threadSearchSchema, {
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
			request("POST", route`/channels/${channelId}/messages`, messageSchema, {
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
			request("PATCH", messageRoute(channelId, messageId), messageSchema, {
				body: { content },
			}),

		deleteMessage: (channelId: string, messageId: string) =>
			request("DELETE", messageRoute(channelId, messageId), noContent),

		/** `emoji` is a unicode emoji, or `name:id` for a custom one. */
		addReaction: (channelId: string, messageId: string, emoji: string) =>
			request("PUT", reactionRoute(channelId, messageId, emoji), noContent),

		removeReaction: (channelId: string, messageId: string, emoji: string) =>
			request("DELETE", reactionRoute(channelId, messageId, emoji), noContent),

		/** Streams a CDN file to `destination`. Signed URLs need no token, so none is sent. */
		download: (url: string, destination: string) =>
			send(
				"GET attachment file",
				url,
				{ headers: { "User-Agent": config.userAgent } },
				async (response) => {
					if (!response.ok) {
						throw new DownloadError(response.status);
					}

					await Bun.write(destination, response);
				},
			),
	};
}

export type DiscordClient = ReturnType<typeof createDiscordClient>;
