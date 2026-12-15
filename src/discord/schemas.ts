import { z } from "zod";

/**
 * Shapes of the Discord API responses we read, declaring only the fields we
 * use. Parsing happens once, in the client; everything downstream works with
 * the inferred types.
 *
 * Rich message parts (embeds, polls, ...) are loose objects: we name the text
 * fields we index for search and keep the rest untouched for `messages.extra`.
 */

export const CHANNEL_TYPE = {
	text: 0,
	dm: 1,
	voice: 2,
	groupDm: 3,
	category: 4,
	announcement: 5,
	announcementThread: 10,
	publicThread: 11,
	privateThread: 12,
	stage: 13,
	forum: 15,
	media: 16,
} as const;

export const THREAD_TYPES: number[] = [
	CHANNEL_TYPE.announcementThread,
	CHANNEL_TYPE.publicThread,
	CHANNEL_TYPE.privateThread,
];

/** Channels that hold messages. Forum and media channels only hold threads. */
export const MESSAGE_CHANNEL_TYPES: number[] = [
	CHANNEL_TYPE.text,
	CHANNEL_TYPE.dm,
	CHANNEL_TYPE.voice,
	CHANNEL_TYPE.groupDm,
	CHANNEL_TYPE.announcement,
	CHANNEL_TYPE.stage,
	...THREAD_TYPES,
];

/** Channels that can have threads under them. */
export const THREAD_PARENT_TYPES: number[] = [
	CHANNEL_TYPE.text,
	CHANNEL_TYPE.announcement,
	CHANNEL_TYPE.forum,
	CHANNEL_TYPE.media,
];

const id = z.string();

export const userSchema = z.object({
	id,
	username: z.string(),
	global_name: z.string().nullish(),
	avatar: z.string().nullish(),
	bot: z.boolean().default(false),
});

export const guildSchema = z.object({
	id,
	name: z.string(),
	icon: z.string().nullish(),
	owner: z.boolean().default(false),
});

export const roleSchema = z.object({
	id,
	name: z.string(),
	color: z.number(),
	position: z.number(),
});

/** Guild channels, DMs, group DMs and threads all share this object. */
export const channelSchema = z.object({
	id,
	type: z.number(),
	parent_id: id.nullish(),
	name: z.string().nullish(),
	topic: z.string().nullish(),
	position: z.number().nullish(),
	nsfw: z.boolean().default(false),
	owner_id: id.nullish(),
	last_message_id: id.nullish(),
	/** DMs and group DMs: everyone but the account itself. */
	recipients: z.array(userSchema).default([]),
	/** Threads only. */
	thread_metadata: z
		.object({ archived: z.boolean(), locked: z.boolean().default(false) })
		.optional(),
});

export const threadSearchSchema = z.object({
	threads: z.array(channelSchema),
	has_more: z.boolean(),
});

const attachmentSchema = z.object({
	id,
	filename: z.string(),
	content_type: z.string().nullish(),
	size: z.number(),
	url: z.string(),
	width: z.number().nullish(),
	height: z.number().nullish(),
	description: z.string().nullish(),
});

const embedSchema = z.looseObject({
	title: z.string().optional(),
	description: z.string().optional(),
	author: z.looseObject({ name: z.string().optional() }).optional(),
	footer: z.looseObject({ text: z.string().optional() }).optional(),
	fields: z
		.array(z.looseObject({ name: z.string(), value: z.string() }))
		.optional(),
});

const pollSchema = z.looseObject({
	question: z.looseObject({ text: z.string().optional() }),
	answers: z.array(
		z.looseObject({
			poll_media: z.looseObject({ text: z.string().optional() }),
		}),
	),
});

const reactionSchema = z.object({
	count: z.number(),
	me: z.boolean(),
	/** `id` is null for unicode emoji; `name` is null for a deleted custom emoji. */
	emoji: z.object({ id: id.nullable(), name: z.string().nullable() }),
});

export const messageSchema = z.object({
	id,
	channel_id: id,
	author: userSchema,
	type: z.number(),
	content: z.string(),
	edited_timestamp: z.string().nullish(),
	pinned: z.boolean().default(false),
	mention_everyone: z.boolean().default(false),
	flags: z.number().default(0),
	mentions: z.array(userSchema).default([]),
	attachments: z.array(attachmentSchema).default([]),
	embeds: z.array(embedSchema).default([]),
	reactions: z.array(reactionSchema).default([]),
	message_reference: z.object({ message_id: id.optional() }).nullish(),
	sticker_items: z.array(z.looseObject({ name: z.string() })).default([]),
	poll: pollSchema.optional(),
	components: z.array(z.unknown()).default([]),
	/** Forwarded messages. */
	message_snapshots: z
		.array(
			z.looseObject({
				message: z.looseObject({ content: z.string().optional() }),
			}),
		)
		.default([]),
});

export type DiscordUser = z.output<typeof userSchema>;
export type DiscordGuild = z.output<typeof guildSchema>;
export type DiscordRole = z.output<typeof roleSchema>;
export type DiscordChannel = z.output<typeof channelSchema>;
export type DiscordMessage = z.output<typeof messageSchema>;
