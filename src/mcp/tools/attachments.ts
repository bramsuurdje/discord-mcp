import { resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, count, desc, eq, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { attachments, messages } from "../../db/schema";
import { channelsOfGuild, contains, startsWith } from "../filters";
import { fields, fmtBytes, fmtCount, lines, nextPage, pageRange } from "../format";
import { requireAttachment, requireChannel, requireGuild, requireUser } from "../lookup";
import { type Attachment, describeAttachment, describeImage } from "../message-view";
import { loadUsers, underChannelHeaders, userName } from "../names";
import { outcome, submit } from "../outbox";
import { idParam, limitParam, offsetParam, timeParam, userParam } from "../params";
import { parseTimePoint, sentAfter, sentAt, sentBefore } from "../time";
import { contentTool, type Deps, queues, READ_ONLY, text, tool } from "../tool";

/** How long get_attachment waits for the daemon to download a file. */
const DOWNLOAD_WAIT_MS = 30_000;

/** Larger images are not returned inline: they would flood the caller's context. */
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

/** Text files are returned up to this many bytes. */
const MAX_TEXT_BYTES = 20_000;

/** Image types an MCP client can show. */
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** Content types that are text without being `text/*`. */
const TEXT_TYPES = [
	"application/json",
	"application/xml",
	"application/javascript",
	"application/x-yaml",
	"application/toml",
	"application/x-sh",
];

/** `text/plain; charset=utf-8` → `text/plain` */
const mediaType = (attachment: Attachment) =>
	attachment.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";

export function registerAttachmentTools(server: McpServer, deps: Deps) {
	const { db, config } = deps;

	const localFile = (attachment: Attachment) =>
		attachment.localPath === null ? undefined : resolve(config.dataDir, attachment.localPath);

	server.registerTool(
		"list_attachments",
		{
			title: "List attachments",
			description:
				"Lists files attached to messages, newest first, grouped under their channel: `[file <attachment id>] name · type · size · when · who · message id`, marked `downloaded` when the file is already on disk. Images that have been read end with the start of their `AI description` (a vision model's words) and `text in image` (text read from the picture). Filter by place, author, content type, time, and filename or image text. Next: get_attachment attachment_id=… to open a file, get_message or read_messages around=<message id> for the message it belongs to.",
			inputSchema: z.strictObject({
				guild_id: idParam("Only files posted in this guild.").optional(),
				channel_id: idParam("Only files posted in this channel, DM or thread.").optional(),
				author_id: userParam("Only files posted by this user.").optional(),
				content_type: z
					.string()
					.min(1)
					.optional()
					.describe("Content type or its prefix: `image/`, `video/`, `application/pdf`."),
				query: z
					.string()
					.min(1)
					.optional()
					.describe(
						"Part of the filename, of the text in an image or of its AI description, case-insensitive and matched literally. To match separate words in any order, use search_messages.",
					),
				before: timeParam("Only files posted before this point.").optional(),
				after: timeParam("Only files posted after this point.").optional(),
				limit: limitParam(30, 100),
				offset: offsetParam,
			}),
			annotations: READ_ONLY,
		},
		tool(deps, ({ limit, offset, ...filter }) => {
			if (filter.guild_id) requireGuild(db, filter.guild_id);

			if (filter.channel_id) requireChannel(db, filter.channel_id);

			const where = and(
				filter.channel_id ? eq(attachments.channelId, filter.channel_id) : undefined,
				filter.guild_id
					? inArray(attachments.channelId, channelsOfGuild(db, filter.guild_id))
					: undefined,
				filter.author_id ? eq(messages.authorId, requireUser(db, filter.author_id).id) : undefined,
				filter.content_type ? startsWith(attachments.contentType, filter.content_type) : undefined,
				filter.query
					? or(
							contains(attachments.filename, filter.query),
							contains(attachments.ocrText, filter.query),
							contains(attachments.aiDescription, filter.query),
						)
					: undefined,
				filter.before
					? sentBefore(attachments.messageId, parseTimePoint("before", filter.before))
					: undefined,
				filter.after
					? sentAfter(attachments.messageId, parseTimePoint("after", filter.after))
					: undefined,
			);

			const ofMessage = eq(messages.id, attachments.messageId);

			const total =
				db
					.select({ n: count() })
					.from(attachments)
					.innerJoin(messages, ofMessage)
					.where(where)
					.get()?.n ?? 0;

			const page = db
				.select({ attachment: attachments, authorId: messages.authorId })
				.from(attachments)
				.innerJoin(messages, ofMessage)
				.where(where)
				.orderBy(desc(attachments.messageId), attachments.id)
				.limit(limit)
				.offset(offset)
				.all();

			const authors = loadUsers(db, [...new Set(page.map((row) => row.authorId))]);

			return lines(
				`Attachments ${pageRange(offset, page.length, total)}, newest first. Times are UTC.`,
				...underChannelHeaders(
					db,
					page,
					(row) => row.attachment.channelId,
					({ attachment, authorId }) =>
						`[file ${attachment.id}] ${fields(
							describeAttachment(attachment),
							`${sentAt(attachment.messageId)} ${userName(authors, authorId)}`,
							`message ${attachment.messageId}`,
							...describeImage(attachment, false),
						)}`,
				),
				nextPage(offset, page.length, total),
			);
		}),
	);

	server.registerTool(
		"get_attachment",
		{
			title: "Get attachment",
			description: `Opens an attached file. If it is not on disk yet it is downloaded from Discord first (queued, usually a few seconds). Images (PNG, JPEG, GIF, WebP up to ${fmtBytes(MAX_IMAGE_BYTES)}) are returned as an image, with all the text read from it (\`text in image\`) and what a vision model says it shows (\`AI description\`) when it has been read, text files as text (the first ${fmtCount(MAX_TEXT_BYTES)} bytes), and anything else as its metadata and the path of the downloaded file. Find attachment ids in read_messages and get_message (\`[file <id>]\`) or with list_attachments.`,
			inputSchema: z.strictObject({
				attachment_id: idParam("The attachment to open: the id after `file` in `[file <id>]`."),
			}),
			annotations: queues({ destructive: false, idempotent: true }),
		},
		contentTool(deps, async ({ attachment_id }) => {
			const known = requireAttachment(db, attachment_id);
			const knownPath = localFile(known);

			if (!knownPath || !(await Bun.file(knownPath).exists())) {
				const item = await submit(
					deps,
					"download_attachment",
					{ attachmentId: attachment_id },
					DOWNLOAD_WAIT_MS,
				);

				if (item.status !== "done") return text(outcome(deps, item));
			}

			const attachment = requireAttachment(db, attachment_id);
			const path = localFile(attachment);
			const file = path ? Bun.file(path) : undefined;

			if (!path || !file || !(await file.exists())) {
				throw new Error(
					`attachment ${attachment_id} was downloaded but its file is missing (${path ?? "no path recorded"})`,
				);
			}

			const summary = lines(
				`${describeAttachment(attachment)} · attachment ${attachment.id} · message ${attachment.messageId}`,
				attachment.description && `Alt text: ${attachment.description}`,
				`File: ${path}`,
				...describeImage(attachment, true),
			);

			const type = mediaType(attachment);

			if (IMAGE_TYPES.includes(type) && file.size <= MAX_IMAGE_BYTES) {
				return [
					{ type: "text", text: summary },
					{
						type: "image",
						data: Buffer.from(await file.arrayBuffer()).toString("base64"),
						mimeType: type,
					},
				];
			}

			if (type.startsWith("text/") || TEXT_TYPES.includes(type)) {
				return text(
					lines(
						summary,
						file.size > MAX_TEXT_BYTES &&
							`Showing the first ${fmtCount(MAX_TEXT_BYTES)} of ${fmtCount(file.size)} bytes.`,
						"",
						await file.slice(0, MAX_TEXT_BYTES).text(),
					),
				);
			}

			return text(
				lines(
					summary,
					IMAGE_TYPES.includes(type)
						? `The image is larger than ${fmtBytes(MAX_IMAGE_BYTES)} and is not shown inline. Open it from the path above.`
						: "This file type is not shown inline. Open it from the path above.",
				),
			);
		}),
	);
}
