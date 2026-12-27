import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { eq, sql } from "drizzle-orm";
import { attachments, messages, syncState } from "../src/db/schema";
import { createHarness, type Harness, HOUR_MS } from "./harness";

// Every image is read by a real OCR process, which is slow on a busy machine.
setDefaultTimeout(60_000);

let h: Harness;
let openRouter: ReturnType<typeof startFakeOpenRouter>;

beforeEach(() => {
	h = createHarness();
	openRouter = startFakeOpenRouter();
});

afterEach(() => {
	h.close();
	openRouter.stop();
});

/** Answers every request with `answer`, and records what it was sent. */
function startFakeOpenRouter() {
	const requests: { authorization: string | null; body: string }[] = [];

	const fake = {
		requests,
		answer: () =>
			Response.json({ choices: [{ message: { content: "A receipt from a bakery." } }] }),
	};

	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			requests.push({
				authorization: request.headers.get("authorization"),
				body: await request.text(),
			});

			return fake.answer();
		},
	});

	return Object.assign(fake, {
		env: {
			OPENROUTER_API_KEY: "test-key",
			OPENROUTER_API_BASE: `http://localhost:${server.port}`,
		},
		stop: () => server.stop(true),
	});
}

/** A PNG with `text` on it, as the fake Discord stores attachments. */
function picture(text: string) {
	const canvas = createCanvas(640, 120);
	const context = canvas.getContext("2d");
	context.fillStyle = "white";
	context.fillRect(0, 0, canvas.width, canvas.height);
	context.fillStyle = "black";
	context.font = "40px sans-serif";
	context.fillText(text, 30, 75);

	return h.fake.addAttachment({
		filename: "photo.png",
		data: Buffer.from(canvas.toBuffer("image/png")),
		image: { contentType: "image/png", width: canvas.width, height: canvas.height },
	});
}

function post(...pictures: ReturnType<typeof picture>[]) {
	const channel = h.fake.addChannel(h.fake.addGuild().id);

	return pictures.map((file) =>
		h.fake.addMessage(channel.id, { content: "", attachments: [file] }),
	);
}

const stored = (id: string) => h.db.select().from(attachments).where(eq(attachments.id, id)).get();

const found = (query: string) =>
	h.db
		.all<{ id: bigint }>(
			sql`SELECT rowid AS id FROM messages_fts WHERE messages_fts MATCH ${query}`,
		)
		.map((row) => String(row.id));

const downloads = () =>
	h.fake.requests.filter((request) => request.path.startsWith("/cdn/")).length;

test("an image is read once, becomes searchable by its text, and is not kept", async () => {
	const image = picture("Invoice 4711");
	const [message] = post(image);
	let daemon = await h.start();
	await daemon.drain();

	expect(stored(image.id)).toMatchObject({
		localPath: null,
		aiDescription: null,
		imageError: null,
	});
	expect(stored(image.id)?.ocrText).toContain("4711");
	expect(found("4711")).toEqual([message?.id ?? ""]);
	expect(readdirSync(join(h.dataDir, "tmp-images"))).toEqual([]);

	daemon = await h.start();
	await daemon.drain();
	expect(downloads()).toBe(1);
	expect(openRouter.requests).toEqual([]);

	// Storing the message again, as a sync or an edit does, keeps what was read.
	h.db.update(messages).set({ content: "edited" }).run();
	expect(found("4711")).toHaveLength(1);
});

test("history comes first, and one request renews the expired URLs of a whole page of images", async () => {
	const images = [picture("first"), picture("second")];
	post(...images);
	const off = await h.start({ IMAGE_OCR: "false" });
	await off.drain();
	expect(downloads()).toBe(0);

	h.clock.advance(25 * HOUR_MS);
	const mark = h.fake.requests.length;
	const daemon = await h.start();
	await daemon.drain();

	expect(images.map((image) => stored(image.id)?.ocrText)).toEqual(["first", "second"]);
	expect(h.fake.requests.slice(mark).filter((request) => request.query.around)).toHaveLength(1);
	expect(downloads()).toBe(2);
});

test("with an OpenRouter key, images are described too, and only the image is sent", async () => {
	const image = picture("Total 12.50");
	const [message] = post(image);
	const daemon = await h.start(openRouter.env);
	await daemon.drain();

	expect(stored(image.id)?.aiDescription).toBe("A receipt from a bakery.");
	expect(found("bakery")).toEqual([message?.id ?? ""]);
	expect(openRouter.requests).toHaveLength(1);
	expect(openRouter.requests[0]?.authorization).toBe("Bearer test-key");
	expect(openRouter.requests[0]?.body).toContain("data:image/jpeg;base64,");
	expect(openRouter.requests[0]?.body).toContain('"data_collection":"deny"');
	expect(openRouter.requests[0]?.body).not.toContain("photo.png");
	expect(openRouter.requests[0]?.body).not.toContain(h.fake.token);
});

test("a problem with OpenRouter does not stop text from being read, and descriptions resume later", async () => {
	const images = [picture("first"), picture("second"), picture("third")];
	post(...images);
	const { answer } = openRouter;
	openRouter.answer = () =>
		Response.json({ error: { code: 400, message: "not a valid model ID" } }, { status: 400 });

	const daemon = await h.start(openRouter.env);
	await daemon.drain();

	expect(images.map((image) => stored(image.id)?.ocrText)).toEqual(["first", "second", "third"]);
	expect(images.map((image) => stored(image.id)?.aiDescription)).toEqual([null, null, null]);
	expect(h.db.select().from(syncState).get()?.lastError).toContain("not a valid model ID");
	// After the first failure the others are not offered to a service known to be broken.
	expect(openRouter.requests).toHaveLength(1);

	openRouter.answer = answer;
	h.clock.advance(25 * HOUR_MS);
	await daemon.drain();
	expect(
		images.every((image) => stored(image.id)?.aiDescription === "A receipt from a bakery."),
	).toBe(true);
});

test("an image that is gone or broken is recorded and never requested again", async () => {
	const gone = picture("gone");

	const broken = h.fake.addAttachment({
		filename: "broken.png",
		data: "not an image",
		image: { contentType: "image/png", width: 10, height: 10 },
	});

	const [message] = post(gone, broken);
	const off = await h.start({ IMAGE_OCR: "false" });
	await off.drain();
	h.fake.messagesIn(stored(gone.id)?.channelId ?? "").splice(0, 1);
	h.clock.advance(25 * HOUR_MS);

	const daemon = await h.start();
	await daemon.drain();
	expect(stored(gone.id)?.imageError).toContain("no longer exists on Discord");
	expect(stored(broken.id)?.imageError).toBeString();
	expect(
		h.db
			.select()
			.from(messages)
			.where(eq(messages.id, message?.id ?? ""))
			.get(),
	).toBeDefined();

	const mark = h.fake.requests.length;
	h.clock.advance(48 * HOUR_MS);
	await daemon.drain();
	expect(h.fake.requests).toHaveLength(mark);
	expect(existsSync(join(h.dataDir, "attachments"))).toBe(false);
});

test("losing access to a channel costs one request, not one per image", async () => {
	const images = [picture("first"), picture("second"), picture("third")];
	post(...images);
	const off = await h.start({ IMAGE_OCR: "false" });
	await off.drain();
	h.clock.advance(25 * HOUR_MS);

	const daemon = await h.start();
	const mark = h.fake.requests.length;
	h.fake.intercept({
		path: /^\/channels\//,
		status: 403,
		body: { message: "Missing Access", code: 50001 },
	});
	await daemon.drain();

	expect(h.fake.requests).toHaveLength(mark + 1);
	expect(images.map((image) => stored(image.id)?.imageError)).toEqual([null, null, null]);
});
