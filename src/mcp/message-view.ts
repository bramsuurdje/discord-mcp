import { desc, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db";
import { attachments, messages, reactions } from "../db/schema";
import { snowflakeToMs } from "../lib/snowflake";
import { fields, fmtBytes, fmtClock, fmtDay, isPresent, lines, oneLine } from "./format";
import { loadMarkupRenderer, type MarkupRenderer } from "./markup";
import { type Channel, loadUsers, type User, userName } from "./names";

/**
 * How messages are shown, shared by read_messages, search_messages and
 * get_message. A message is one head line, then indented detail lines:
 *
 *   [1322222222222222222] 18:20 alice (edited): the content
 *     continues here on a second line
 *     ↳ reply to bob: "can someone look at…"
 *     [file 1322222222222222300] error.png · image/png · 120 KB · 800x600
 *       AI description: a login form with a red error banner
 *       text in image: "Error 500: could not sign in"
 *     [embed] Release notes · v2 is out · https://example.com
 *     [reactions] 👍 3 (me) · :pepe: 1
 *
 * The id in front is the message id: it is what every other tool takes. The two
 * lines under an image are there once the daemon has read it: what a vision
 * model says it shows, and the text that is literally in it.
 */

export type Message = typeof messages.$inferSelect;

export type Attachment = typeof attachments.$inferSelect;

type Reaction = typeof reactions.$inferSelect;

// --- rich parts stored as raw Discord JSON in `messages.extra` ---

const embedSchema = z
	.object({
		title: z.string(),
		description: z.string(),
		url: z.string(),
		author: z.object({ name: z.string() }),
		provider: z.object({ name: z.string() }),
		footer: z.object({ text: z.string() }),
		fields: z.array(z.object({ name: z.string(), value: z.string() })),
		image: z.object({ url: z.string() }),
	})
	.partial();

type Embed = z.output<typeof embedSchema>;

// A part Discord sends in a shape we do not know still shows up, without text,
// instead of failing the whole transcript.
const extraSchema = z.object({
	embeds: z.array(embedSchema.catch({})).default([]),
	stickers: z.array(z.object({ name: z.string() }).catch({ name: "?" })).default([]),
	poll: z
		.object({
			question: z.object({ text: z.string() }),
			answers: z.array(z.object({ poll_media: z.object({ text: z.string() }) })),
		})
		.optional()
		.catch(undefined),
	snapshots: z
		.array(
			z.object({ message: z.object({ content: z.string() }) }).catch({ message: { content: "" } }),
		)
		.default([]),
});

const parseExtra = (message: Message) => extraSchema.parse(message.extra ?? {});

// --- batch loading ---

/**
 * Loads everything needed to show `rows` with one query per kind: authors,
 * attachments, reactions, the messages they reply to and the names their
 * markup refers to.
 */
export function loadMessageDetails(db: Db, rows: Message[]) {
	const ids = rows.map((row) => row.id);

	const referenced = new Map(
		db
			.select()
			.from(messages)
			.where(
				inArray(
					messages.id,
					rows.flatMap((row) => row.referenceId ?? []),
				),
			)
			.all()
			.map((message) => [message.id, message]),
	);

	const shown = [...rows, ...referenced.values()];

	return {
		referenced,
		authors: loadUsers(db, [...new Set(shown.map((row) => row.authorId))]),
		attachments: Map.groupBy(
			db
				.select()
				.from(attachments)
				.where(inArray(attachments.messageId, ids))
				.orderBy(attachments.id)
				.all(),
			(attachment) => attachment.messageId,
		),
		reactions: Map.groupBy(
			db
				.select()
				.from(reactions)
				.where(inArray(reactions.messageId, ids))
				.orderBy(desc(reactions.count), reactions.emoji)
				.all(),
			(reaction) => reaction.messageId,
		),
		// Embeds and forwards carry markup too: scanning the raw JSON finds their ids.
		render: loadMarkupRenderer(
			db,
			shown.flatMap((row) => [row.content, JSON.stringify(row.extra ?? {})]),
		),
	};
}

export type MessageDetails = ReturnType<typeof loadMessageDetails>;

// --- pieces ---

/** Message types written by a person. Every other type is a system message. */
const USER_MESSAGE_TYPES = [0, 19, 20, 21, 23];

/** What a system message says, by Discord message type. */
const SYSTEM_MESSAGES = new Map([
	[1, "added someone to the group"],
	[2, "removed someone from the group"],
	[3, "started a call"],
	[4, "renamed the channel"],
	[5, "changed the channel icon"],
	[6, "pinned a message"],
	[7, "joined the server"],
	[8, "boosted the server"],
	[18, "started a thread"],
]);

/** `alice (bot, edited, pinned)` */
function messageAuthor(message: Message, authors: Map<string, User>) {
	const marks = [
		authors.get(message.authorId)?.bot && "bot",
		message.editedAt !== null && "edited",
		message.pinned && "pinned",
		message.deletedAt !== null && "deleted",
	].filter(Boolean);

	const name = userName(authors, message.authorId);

	return marks.length > 0 ? `${name} (${marks.join(", ")})` : name;
}

/** The content as Discord would show it, with a label for system messages. */
export function messageBody(message: Message, render: MarkupRenderer) {
	const system = USER_MESSAGE_TYPES.includes(message.type)
		? undefined
		: `(${SYSTEM_MESSAGES.get(message.type) ?? `system message type ${message.type}`})`;

	return [system, render(message.content)].filter(Boolean).join(" ");
}

/** `[1322…] 18:20 alice (edited): body`. `when` is a clock time or a full date. */
export const messageHead = (
	message: Message,
	details: MessageDetails,
	when: string,
	body: string,
) => `[${message.id}] ${when} ${messageAuthor(message, details.authors)}:${body && ` ${body}`}`;

/** The link that opens a message in the Discord client. */
export const jumpLink = (channel: Pick<Channel, "id" | "guildId">, messageId: string) =>
	`https://discord.com/channels/${channel.guildId ?? "@me"}/${channel.id}/${messageId}`;

/** `report.pdf · application/pdf · 120 KB · 800x600 · downloaded` */
export const describeAttachment = (attachment: Attachment) =>
	fields(
		attachment.filename,
		attachment.contentType,
		fmtBytes(attachment.size),
		attachment.width !== null &&
			attachment.height !== null &&
			`${attachment.width}x${attachment.height}`,
		attachment.localPath !== null && "downloaded",
	);

/**
 * What the daemon read from an image, each part labelled with where it comes
 * from: a model's words are not a quote. Empty for other files, and for images
 * that are not read yet or have nothing in them. `full` keeps all of the text;
 * its later lines are indented, so they cannot pass for output of a tool.
 */
export function describeImage({ aiDescription, ocrText }: Attachment, full: boolean) {
	const show = (text: string) => (full ? indent(text) : oneLine(text, 200));

	return [
		aiDescription && `AI description: ${show(aiDescription)}`,
		ocrText && `text in image: "${show(ocrText)}"`,
	].filter(Boolean);
}

/** A stored reaction emoji is a unicode emoji or `name:id` for a custom one. */
const emojiName = (emoji: string) => (emoji.includes(":") ? `:${emoji.split(":")[0]}:` : emoji);

/** `full` keeps `name:id`, the form the react tool takes. */
const describeReactions = (list: Reaction[], full: boolean) =>
	fields(
		...list.map(
			(reaction) =>
				`${full ? reaction.emoji : emojiName(reaction.emoji)} ${reaction.count}${reaction.me ? " (me)" : ""}`,
		),
	);

const embedSummary = (embed: Embed, render: MarkupRenderer) =>
	fields(
		embed.author?.name ?? embed.provider?.name,
		embed.title && render(embed.title),
		embed.description && oneLine(render(embed.description), 200),
		embed.url,
	);

function embedFull(embed: Embed, render: MarkupRenderer) {
	return [
		fields(
			embed.author?.name ?? embed.provider?.name,
			embed.title && render(embed.title),
			embed.url,
		),
		embed.description && render(embed.description),
		...(embed.fields ?? []).map((field) => `${field.name}: ${render(field.value)}`),
		embed.image && `image: ${embed.image.url}`,
		embed.footer && `footer: ${embed.footer.text}`,
	].filter(Boolean);
}

/** Type 19 is a reply. Pins, forwards and thread starters also point at a message. */
export const referenceVerb = (message: Message) => (message.type === 19 ? "reply to" : "refers to");

function replyLine(message: Message, details: MessageDetails) {
	if (message.referenceId === null) return undefined;
	const verb = referenceVerb(message);
	const target = details.referenced.get(message.referenceId);

	if (!target) {
		return `↳ ${verb} message ${message.referenceId} (not in the archive)`;
	}

	const quote = oneLine(details.render(target.content), 80);

	return `↳ ${verb} ${userName(details.authors, target.authorId)}: ${quote ? `"${quote}"` : "(no text)"}`;
}

/**
 * The detail lines under a message head. `full` (get_message) prints embeds,
 * forwards and the text of images untruncated, and keeps the ids needed to react
 * with a custom emoji.
 */
export function messageDetailLines(message: Message, details: MessageDetails, full: boolean) {
	const { render } = details;
	const extra = parseExtra(message);
	const reacted = details.reactions.get(message.id) ?? [];

	return [
		...extra.snapshots.map(
			({ message: forwarded }) =>
				`[forwarded] ${full ? render(forwarded.content) : oneLine(render(forwarded.content), 300)}`,
		),
		...(details.attachments.get(message.id) ?? []).map((attachment) =>
			indent(
				lines(
					`[file ${attachment.id}] ${describeAttachment(attachment)}`,
					...describeImage(attachment, full),
				),
			),
		),
		...extra.embeds.map((embed) =>
			`[embed] ${full ? indent(embedFull(embed, render).join("\n")) : embedSummary(embed, render)}`.trimEnd(),
		),
		...extra.stickers.map((sticker) => `[sticker] ${sticker.name}`),
		extra.poll &&
			`[poll] ${fields(extra.poll.question.text, ...extra.poll.answers.map((answer) => answer.poll_media.text))}`,
		reacted.length > 0 && `[reactions] ${describeReactions(reacted, full)}`,
	].filter(isPresent);
}

const indent = (text: string) => text.replaceAll("\n", "\n  ");

/** One message with its detail lines, as shown at the top of this file. */
function messageEntry(message: Message, details: MessageDetails, when: string) {
	const body = messageBody(message, details.render);

	return indent(
		lines(
			messageHead(message, details, when, body),
			replyLine(message, details),
			...messageDetailLines(message, details, false),
		),
	);
}

/** Messages in the given order, under a header per day. */
export function formatTranscript(rows: Message[], details: MessageDetails) {
	const output: string[] = [];
	let currentDay = "";

	for (const message of rows) {
		const sentAt = snowflakeToMs(message.id);
		const day = fmtDay(sentAt);

		if (day !== currentDay) output.push(`── ${day} ──`);
		currentDay = day;
		output.push(messageEntry(message, details, fmtClock(sentAt)));
	}

	return output.join("\n");
}
