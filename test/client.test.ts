import { afterEach, beforeEach, expect, test } from "bun:test";
import { createDiscordClient, DiscordApiError } from "../src/discord/client";
import { type FakeDiscord, startFakeDiscord } from "./fake-discord";
import { fakeClock, silentLog } from "./harness";

let clock: ReturnType<typeof fakeClock>;
let fake: FakeDiscord;
let rateLimits: number[];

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
		onRateLimited: (until) => rateLimits.push(until),
	});

const sent = () => fake.requests.map((request) => request.path);
const gaps = () =>
	fake.requests
		.slice(1)
		.map((request, index) => request.at - (fake.requests[index]?.at ?? 0));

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
	expect(rateLimits).toEqual([started + 2750]);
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

	const failure = await createClient()
		.getMe()
		.catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(DiscordApiError);
	expect(failure).toMatchObject({ status: 503 });
	expect(gaps()).toEqual([1000, 2000, 4000, 8000]);
});

test("a 4xx is not retried and carries Discord's message", async () => {
	const guild = fake.addGuild();
	const channel = fake.addChannel(guild.id, { readable: false });

	const failure = await createClient()
		.listMessages(channel.id)
		.catch((error: unknown) => error);

	expect(failure).toMatchObject({
		status: 403,
		code: 50001,
		message: "Discord API error 403: Missing Access",
	});
	expect(fake.requests).toHaveLength(1);
});
