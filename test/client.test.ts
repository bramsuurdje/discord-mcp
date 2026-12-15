import { afterEach, beforeEach, expect, test } from "bun:test";
import { createDiscordClient, DiscordApiError, type RateLimitHit } from "../src/discord/client";
import { type FakeDiscord, startFakeDiscord } from "./fake-discord";
import { fakeClock, silentLog } from "./harness";

let clock: ReturnType<typeof fakeClock>;
let fake: FakeDiscord;
let rateLimits: RateLimitHit[];

beforeEach(() => {
	clock = fakeClock();
	fake = startFakeDiscord({ now: clock.now, latencyMs: 2 });
	rateLimits = [];
});

afterEach(() => fake.stop());

const createClient = () =>
	createDiscordClient({
		config: {
			apiBase: fake.apiBase,
			token: fake.token,
			userAgent: "discord-mcp/test",
			requestIntervalMs: 1000,
		},
		clock,
		log: silentLog,
		signal: new AbortController().signal,
		onResponse: () => {},
		onRateLimited: (hit) => rateLimits.push(hit),
	});

const sent = () => fake.requests.map((request) => request.path);

const gaps = () =>
	fake.requests.slice(1).map((request, index) => request.at - (fake.requests[index]?.at ?? 0));

test("authenticates as a user, without a Bot prefix", async () => {
	const me = await createClient().getMe();

	expect(me.id).toBe(fake.me.id);
	expect(fake.requests[0]).toMatchObject({
		authorization: fake.token,
		userAgent: "discord-mcp/test",
	});
});

test("concurrent calls reach Discord one at a time, one interval apart", async () => {
	const client = createClient();

	await Promise.all(Array.from({ length: 6 }, () => client.getMe()));

	expect(fake.maxInFlight()).toBe(1);
	expect(gaps()).toEqual([1000, 1000, 1000, 1000, 1000]);
});

test("a 429 waits retry_after and retries the same request before anything else", async () => {
	fake.intercept({
		path: /^\/users\/@me$/,
		status: 429,
		body: { message: "You are being rate limited.", retry_after: 2.5 },
	});
	const client = createClient();
	const started = clock.now();

	const [me] = await Promise.all([client.getMe(), client.listDmChannels()]);

	expect(me.id).toBe(fake.me.id);
	expect(sent()).toEqual(["/users/@me", "/users/@me", "/users/@me/channels"]);
	// retry_after plus a small pad, then the normal interval.
	expect(gaps()).toEqual([2750, 1000]);
	expect(rateLimits).toMatchObject([{ route: "GET /users/@me", until: started + 2750 }]);
});

test("a 429 without a JSON retry_after falls back to the Retry-After header", async () => {
	fake.intercept({
		path: /^\/users\/@me$/,
		status: 429,
		headers: { "Retry-After": "7" },
	});

	await createClient().getMe();

	expect(gaps()).toEqual([7250]);
});

test("a route with a stricter limit of its own is slowed down after one 429, and only that route", async () => {
	const guild = fake.addGuild();
	const forums = Array.from({ length: 4 }, () => fake.addChannel(guild.id));
	fake.limitRoute({ method: "GET", path: /\/threads\/search$/, windowMs: 5000 });
	const client = createClient();

	for (const forum of forums) await client.searchThreads(forum.id, { archived: false, offset: 0 });
	await client.getMe();
	await client.getMe();

	// The second search came 4 s too early. From then on searches are 5.25 s
	// apart (the base second, the 4 s and the pad), in whichever channel.
	expect(rateLimits).toMatchObject([
		{
			route: "GET /channels/:id/threads/search",
			scope: "user",
			bucket: expect.stringContaining("fake"),
			routeSpacingMs: 5250,
		},
	]);
	expect(gaps()).toEqual([1000, 4250, 5250, 5250, 1000, 1000]);
});

test("a global 429 does not slow its route down", async () => {
	fake.intercept({
		path: /^\/users\/@me$/,
		status: 429,
		body: { message: "You are being rate limited.", retry_after: 2, global: true },
		headers: { "X-RateLimit-Scope": "global" },
	});
	const client = createClient();

	await client.getMe();
	await client.getMe();

	expect(rateLimits).toMatchObject([{ scope: "global", routeSpacingMs: undefined }]);
	expect(gaps()).toEqual([2250, 1000]);
});

test("an exhausted rate limit bucket holds back the next request", async () => {
	fake.intercept({
		path: /^\/users\/@me$/,
		status: 200,
		body: fake.me,
		headers: {
			"X-RateLimit-Remaining": "0",
			"X-RateLimit-Reset-After": "4.2",
		},
	});
	const client = createClient();

	await client.getMe();
	await client.getMe();

	expect(gaps()).toEqual([4200]);
	expect(rateLimits).toEqual([]);
});

test("server errors are retried with exponential backoff", async () => {
	fake.intercept({ path: /^\/users\/@me$/, status: 503, times: 2 });

	const me = await createClient().getMe();

	expect(me.id).toBe(fake.me.id);
	expect(gaps()).toEqual([1000, 2000]);
});

test("a persistent server error is surfaced after a handful of attempts", async () => {
	fake.intercept({ path: /^\/users\/@me$/, status: 503, times: 99 });

	const failure = createClient().getMe();

	await expect(failure).rejects.toBeInstanceOf(DiscordApiError);
	await expect(failure).rejects.toMatchObject({ status: 503 });
	expect(gaps()).toEqual([1000, 2000, 4000, 8000]);
});

test("a 4xx is not retried and carries Discord's message", async () => {
	const guild = fake.addGuild();
	const channel = fake.addChannel(guild.id, { readable: false });

	await expect(createClient().listMessages(channel.id)).rejects.toMatchObject({
		status: 403,
		code: 50001,
		message: "Discord API error 403: Missing Access",
	});
	expect(fake.requests).toHaveLength(1);
});
