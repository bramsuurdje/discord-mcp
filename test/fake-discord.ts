import { z } from "zod";
import {
	CHANNEL_TYPE,
	type channelSchema,
	type guildSchema,
	type messageSchema,
	type roleSchema,
	THREAD_TYPES,
	type userSchema,
} from "../src/discord/schemas";
import { msToSnowflake } from "../src/lib/snowflake";

/**
 * An in-memory Discord for tests: a real HTTP server that speaks the slice of
 * the API (and CDN) discord-sync uses, close enough to the real thing in the
 * ways the daemon depends on (pagination order, `after` semantics, nonces,
 * signed attachment URLs that expire).
 *
 *   const fake = startFakeDiscord();
 *   const guild = fake.addGuild({ name: "Lab" });
 *   const channel = fake.addChannel(guild.id, { name: "general" });
 *   fake.addMessages(channel.id, 250);
 *   // point the daemon at fake.apiBase with fake.token
 *   fake.stop();
 *
 * Every request is recorded in `fake.requests`. `fake.intercept` makes the
 * next matching request(s) answer with a canned response (429, 5xx, ...).
 *
 * Seeded objects are typed as the input of the client's own schemas, so the
 * fake cannot drift from what the client parses.
 */

type WireUser = z.input<typeof userSchema>;

type WireGuild = z.input<typeof guildSchema>;

type WireRole = z.input<typeof roleSchema>;

type WireChannel = z.input<typeof channelSchema> & { guild_id?: string };

type WireMessage = z.input<typeof messageSchema> & { nonce?: string };

type WireAttachment = NonNullable<WireMessage["attachments"]>[number];

export type RecordedRequest = {
	/** From the injected clock, so tests on virtual time can assert spacing. */
	at: number;
	method: string;
	/** Relative to the API base, or `/cdn/...` for downloads. */
	path: string;
	query: Record<string, string>;
	authorization: string | null;
	userAgent: string | null;
	body: unknown;
};

/** At most one matching request per `windowMs`, across all channels, like a per-user route limit. */
type RouteLimit = {
	method: string;
	path: RegExp;
	windowMs: number;
	/** When the last request that was let through arrived. */
	acceptedAt?: number;
};

type Intercept = {
	method?: string;
	path: RegExp;
	status: number;
	body?: unknown;
	headers?: Record<string, string>;
	/** How many requests to answer this way. Default 1. */
	times?: number;
};

const API_PREFIX = "/api/v10";
const CDN_PREFIX = "/cdn/attachments";
const SIGNED_URL_TTL_MS = 24 * 60 * 60_000;
const TOKEN = "fake-token";

const sendBody = z.object({
	content: z.string(),
	nonce: z.string().optional(),
	enforce_nonce: z.boolean().optional(),
	message_reference: z.object({ message_id: z.string() }).optional(),
});

const editBody = z.object({ content: z.string() });

const error = (status: number, message: string, code: number) =>
	Response.json({ message, code }, { status });

const unknownChannel = () => error(404, "Unknown Channel", 10003);
const unknownMessage = () => error(404, "Unknown Message", 10008);
const missingAccess = () => error(403, "Missing Access", 50001);
const noContent = () => new Response(null, { status: 204 });

export function startFakeDiscord(options: { now?: () => number; latencyMs?: number } = {}) {
	const now = options.now ?? Date.now;
	let tokenValid = true;
	let sequence = 0;
	let inFlight = 0;
	let maxInFlight = 0;

	/** Snowflakes one second apart, in creation order. */
	const nextId = () => {
		sequence += 1;

		return msToSnowflake(Date.UTC(2025, 0, 1) + sequence * 1000);
	};

	const me: WireUser = {
		id: nextId(),
		username: "archivist",
		global_name: "The Archivist",
	};

	const guilds = new Map<string, WireGuild>();
	const roles = new Map<string, WireRole[]>();
	const channels = new Map<string, WireChannel & { readable: boolean }>();
	/** Per channel, oldest first. */
	const messages = new Map<string, WireMessage[]>();
	const files = new Map<string, string | Buffer<ArrayBuffer>>();
	const requests: RecordedRequest[] = [];
	const intercepts: Intercept[] = [];
	const routeLimits: RouteLimit[] = [];

	const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handle });
	const origin = `http://127.0.0.1:${server.port}`;

	// --- seeding ---

	function addUser(username: string): WireUser {
		return { id: nextId(), username, global_name: null };
	}

	function addGuild(guild: { name?: string } = {}): WireGuild {
		const id = nextId();
		const created = { id, name: guild.name ?? `guild-${id}`, owner: false };
		guilds.set(id, created);
		roles.set(id, [{ id, name: "@everyone", color: 0, position: 0 }]);

		return created;
	}

	function addRole(guildId: string, name: string): WireRole {
		const list = roles.get(guildId) ?? [];
		const role = { id: nextId(), name, color: 0, position: list.length };
		roles.set(guildId, [...list, role]);

		return role;
	}

	function register(channel: WireChannel, readable = true) {
		channels.set(channel.id, { ...channel, readable });
		messages.set(channel.id, []);

		return channel;
	}

	/** `readable: false` lists the channel but answers 403 when it is read, like a channel the account cannot view. */
	function addChannel(
		guildId: string,
		channel: {
			name?: string;
			type?: number;
			parentId?: string;
			readable?: boolean;
		} = {},
	): WireChannel {
		const id = nextId();

		return register(
			{
				id,
				guild_id: guildId,
				type: channel.type ?? CHANNEL_TYPE.text,
				name: channel.name ?? `channel-${id}`,
				parent_id: channel.parentId ?? null,
				position: channels.size,
				last_message_id: null,
			},
			channel.readable,
		);
	}

	/** A DM for one recipient, a group DM for several. */
	function addDm(...recipients: WireUser[]): WireChannel {
		return register({
			id: nextId(),
			type: recipients.length === 1 ? CHANNEL_TYPE.dm : CHANNEL_TYPE.groupDm,
			recipients,
			last_message_id: null,
		});
	}

	function addThread(
		parentId: string,
		thread: { name?: string; archived?: boolean } = {},
	): WireChannel {
		const id = nextId();

		return register({
			id,
			guild_id: channels.get(parentId)?.guild_id,
			parent_id: parentId,
			type: CHANNEL_TYPE.publicThread,
			name: thread.name ?? `thread-${id}`,
			owner_id: me.id,
			last_message_id: null,
			thread_metadata: { archived: thread.archived ?? false, locked: false },
		});
	}

	function addMessage(channelId: string, message: Partial<WireMessage> = {}): WireMessage {
		const channel = channels.get(channelId);
		const list = messages.get(channelId);

		if (!channel || !list) throw new Error(`No fake channel ${channelId}`);
		const id = nextId();

		const created: WireMessage = {
			id,
			channel_id: channelId,
			author: me,
			type: 0,
			content: `message ${id}`,
			edited_timestamp: null,
			pinned: false,
			mention_everyone: false,
			flags: 0,
			mentions: [],
			attachments: [],
			embeds: [],
			...message,
		};

		list.push(created);
		channel.last_message_id = id;

		return created;
	}

	const addMessages = (channelId: string, count: number) =>
		Array.from({ length: count }, () => addMessage(channelId));

	/** An attachment to pass to `addMessage`. Its URL is signed whenever the message is served. */
	function addAttachment(file: {
		filename: string;
		data: string | Buffer<ArrayBuffer>;
		image?: { contentType: string; width: number; height: number };
	}): WireAttachment {
		const id = nextId();
		files.set(id, file.data);

		return {
			id,
			filename: file.filename,
			size: file.data.length,
			content_type: file.image?.contentType ?? "text/plain",
			width: file.image?.width,
			height: file.image?.height,
			url: `${origin}${CDN_PREFIX}/${id}/${encodeURIComponent(file.filename)}`,
		};
	}

	// --- serving ---

	/** Like Discord, hands out attachment URLs that stop working after a day. */
	function served(message: WireMessage): WireMessage {
		const expires = Math.floor((now() + SIGNED_URL_TTL_MS) / 1000);

		return {
			...message,
			attachments: message.attachments?.map((attachment) => ({
				...attachment,
				url: `${attachment.url.split("?")[0]}?ex=${expires.toString(16)}`,
			})),
		};
	}

	/** Newest first. `after` returns the messages right after the id, as Discord does. */
	function page(list: WireMessage[], query: Record<string, string>) {
		const limit = Number(query.limit ?? 50);
		const { before, after, around } = query;

		const olderThan = (id: string) => list.filter((message) => BigInt(message.id) < BigInt(id));

		const from = (id: string) => list.filter((message) => BigInt(message.id) >= BigInt(id));

		let selected = list.slice(-limit);

		if (before) selected = olderThan(before).slice(-limit);

		if (after)
			selected = from(after)
				.filter((m) => m.id !== after)
				.slice(0, limit);

		if (around) {
			const start = Math.max(0, olderThan(around).length - Math.floor(limit / 2));

			selected = list.slice(start, start + limit);
		}

		return selected.toReversed().map(served);
	}

	type Route = [
		method: string,
		pattern: RegExp,
		respond: (params: string[], request: RecordedRequest) => Response | Promise<Response>,
	];

	/** Looks up a channel for a read or write, answering like Discord when that is not allowed. */
	function withChannel(
		channelId: string | undefined,
		respond: (channel: WireChannel, list: WireMessage[]) => Response,
	) {
		const channel = channels.get(channelId ?? "");
		const list = messages.get(channelId ?? "");

		if (!channel || !list) return unknownChannel();

		if (!channel.readable) return missingAccess();

		return respond(channel, list);
	}

	const routes: Route[] = [
		["GET", /^\/users\/@me$/, () => Response.json(me)],
		[
			"GET",
			/^\/users\/@me\/guilds$/,
			(_, { query }) =>
				Response.json(
					[...guilds.values()]
						.filter((guild) => BigInt(guild.id) > BigInt(query.after ?? 0))
						.slice(0, Number(query.limit ?? 200)),
				),
		],
		[
			"GET",
			/^\/users\/@me\/channels$/,
			() => Response.json([...channels.values()].filter((channel) => !channel.guild_id)),
		],
		[
			"GET",
			/^\/guilds\/(\d+)\/channels$/,
			([guildId]) =>
				guilds.has(guildId ?? "")
					? Response.json(
							[...channels.values()].filter(
								(channel) => channel.guild_id === guildId && !THREAD_TYPES.includes(channel.type),
							),
						)
					: error(404, "Unknown Guild", 10004),
		],
		[
			"GET",
			/^\/guilds\/(\d+)\/roles$/,
			([guildId]) => Response.json(roles.get(guildId ?? "") ?? []),
		],
		[
			"GET",
			/^\/channels\/(\d+)\/messages$/,
			([channelId], { query }) =>
				withChannel(channelId, (_, list) => Response.json(page(list, query))),
		],
		[
			"GET",
			/^\/channels\/(\d+)\/threads\/search$/,
			([channelId], { query }) =>
				withChannel(channelId, (parent) => {
					const offset = Number(query.offset ?? 0);
					const limit = Number(query.limit ?? 25);

					const matching = [...channels.values()]
						.filter(
							(channel) =>
								channel.parent_id === parent.id &&
								String(channel.thread_metadata?.archived) === query.archived,
						)
						.sort((a, b) =>
							Number(BigInt(b.last_message_id ?? 0) - BigInt(a.last_message_id ?? 0)),
						);

					return Response.json({
						threads: matching.slice(offset, offset + limit),
						has_more: matching.length > offset + limit,
					});
				}),
		],
		[
			"POST",
			/^\/channels\/(\d+)\/messages$/,
			([channelId], { body }) =>
				withChannel(channelId, (channel, list) => {
					const input = sendBody.parse(body);

					const duplicate = input.enforce_nonce
						? list.find((message) => message.nonce === input.nonce)
						: undefined;

					return Response.json(
						served(
							duplicate ??
								addMessage(channel.id, {
									content: input.content,
									nonce: input.nonce,
									message_reference: input.message_reference,
								}),
						),
					);
				}),
		],
		[
			"PATCH",
			/^\/channels\/(\d+)\/messages\/(\d+)$/,
			([channelId, messageId], { body }) =>
				withChannel(channelId, (_, list) => {
					const message = list.find((m) => m.id === messageId);

					if (!message) return unknownMessage();
					message.content = editBody.parse(body).content;
					message.edited_timestamp = new Date(now()).toISOString();

					return Response.json(served(message));
				}),
		],
		[
			"DELETE",
			/^\/channels\/(\d+)\/messages\/(\d+)$/,
			([channelId, messageId]) =>
				withChannel(channelId, (_, list) => {
					const index = list.findIndex((m) => m.id === messageId);

					if (index < 0) return unknownMessage();
					list.splice(index, 1);

					return noContent();
				}),
		],
		[
			"PUT",
			/^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/,
			([channelId, messageId, emoji]) =>
				withChannel(channelId, (_, list) => {
					const message = list.find((m) => m.id === messageId);

					if (!message) return unknownMessage();
					const name = decodeURIComponent(emoji ?? "");
					message.reactions = [
						...(message.reactions ?? []).filter((r) => r.emoji.name !== name),
						{ count: 1, me: true, emoji: { id: null, name } },
					];

					return noContent();
				}),
		],
		[
			"DELETE",
			/^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/,
			([channelId, messageId, emoji]) =>
				withChannel(channelId, (_, list) => {
					const message = list.find((m) => m.id === messageId);

					if (!message) return unknownMessage();
					const name = decodeURIComponent(emoji ?? "");
					message.reactions = message.reactions?.filter((r) => r.emoji.name !== name);

					return noContent();
				}),
		],
	];

	function serveFile(request: RecordedRequest) {
		const [attachmentId] = request.path.slice(CDN_PREFIX.length + 1).split("/");
		const data = files.get(attachmentId ?? "");

		const expired = Number.parseInt(request.query.ex ?? "0", 16) * 1000 <= now();

		return data === undefined || expired
			? new Response("This content is no longer available.", { status: 404 })
			: new Response(data);
	}

	/**
	 * A 429 the way Discord sends one for a route limit, when the request comes
	 * too soon. Nothing announces the limit beforehand: there are no
	 * `X-RateLimit-Remaining` headers on the responses before it.
	 */
	function rateLimited(request: RecordedRequest) {
		const limit = routeLimits.find(
			(candidate) => candidate.method === request.method && candidate.path.test(request.path),
		);

		if (!limit) return undefined;
		const retryAfterMs = (limit.acceptedAt ?? Number.NEGATIVE_INFINITY) + limit.windowMs - now();

		if (retryAfterMs <= 0) {
			limit.acceptedAt = now();

			return undefined;
		}

		return Response.json(
			{
				message: "You are being rate limited.",
				retry_after: retryAfterMs / 1000,
				global: false,
			},
			{
				status: 429,
				headers: {
					"X-RateLimit-Scope": "user",
					"X-RateLimit-Bucket": `fake-${limit.path.source}`,
				},
			},
		);
	}

	function respond(request: RecordedRequest, isApi: boolean) {
		const intercept = intercepts.find(
			(candidate) =>
				(candidate.method ?? request.method) === request.method &&
				candidate.path.test(request.path),
		);

		if (intercept) {
			intercept.times = (intercept.times ?? 1) - 1;

			if (intercept.times <= 0) intercepts.splice(intercepts.indexOf(intercept), 1);

			return Response.json(intercept.body ?? {}, {
				status: intercept.status,
				headers: intercept.headers,
			});
		}

		if (!isApi) return serveFile(request);

		if (!tokenValid || request.authorization !== TOKEN) {
			return error(401, "401: Unauthorized", 0);
		}

		const refusal = rateLimited(request);

		if (refusal) return refusal;

		for (const [method, pattern, handler] of routes) {
			const match = method === request.method && pattern.exec(request.path);

			if (match) return handler(match.slice(1), request);
		}

		return error(404, "404: Not Found", 0);
	}

	async function handle(incoming: Request): Promise<Response> {
		const url = new URL(incoming.url);
		const isApi = url.pathname.startsWith(API_PREFIX);

		const request: RecordedRequest = {
			at: now(),
			method: incoming.method,
			path: isApi ? url.pathname.slice(API_PREFIX.length) : url.pathname,
			query: Object.fromEntries(url.searchParams),
			authorization: incoming.headers.get("authorization"),
			userAgent: incoming.headers.get("user-agent"),
			body: incoming.body ? await incoming.json().catch(() => undefined) : undefined,
		};

		requests.push(request);

		inFlight += 1;
		maxInFlight = Math.max(maxInFlight, inFlight);

		try {
			if (options.latencyMs) await Bun.sleep(options.latencyMs);

			return await respond(request, isApi);
		} finally {
			inFlight -= 1;
		}
	}

	return {
		/** Use as DISCORD_API_BASE. */
		apiBase: `${origin}${API_PREFIX}`,
		/** The only token the API accepts. */
		token: TOKEN,
		me,
		requests,
		/** The highest number of requests that were ever being handled at once. */
		maxInFlight: () => maxInFlight,
		/** What the fake currently holds for a channel, oldest first. */
		messagesIn: (channelId: string) => messages.get(channelId) ?? [],

		addUser,
		addGuild,
		addRole,
		addChannel,
		addDm,
		addThread,
		addMessage,
		addMessages,
		addAttachment,
		/** The account leaves the guild: it is no longer listed. */
		removeGuild: (guildId: string) => guilds.delete(guildId),
		removeChannel: (channelId: string) => channels.delete(channelId),

		/** Answers the next matching request(s) with a canned response instead of the real one. */
		intercept: (intercept: Intercept) => {
			intercepts.push(intercept);
		},
		/** From now on, lets through one request matching `path` per `windowMs` and answers the rest with a 429. */
		limitRoute: (limit: Pick<RouteLimit, "method" | "path" | "windowMs">) => {
			routeLimits.push({ ...limit });
		},
		/** Every API request answers 401 until `restoreToken()`. */
		revokeToken: () => {
			tokenValid = false;
		},
		restoreToken: () => {
			tokenValid = true;
		},
		stop: () => server.stop(true),
	};
}

export type FakeDiscord = ReturnType<typeof startFakeDiscord>;
