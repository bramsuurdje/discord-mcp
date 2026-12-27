import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { and, desc, eq, inArray, isNotNull, isNull, notInArray, or } from "drizzle-orm";
import { attachments, channels, messages, READABLE_IMAGE_TYPES } from "../db/schema";
import { DownloadError, MESSAGE_PAGE_SIZE } from "../discord/client";
import { createDescriber, DescriberUnavailableError } from "../images/describe";
import { readImage, UnreadableImageError } from "../images/read";
import {
	type Attachment,
	AttachmentGoneError,
	ChannelUnreadableError,
	downloadAttachment,
} from "./attachments";
import type { SyncContext } from "./context";
import { readable } from "./history";

/**
 * Reads the archived images in the background, newest first: the text in them,
 * and with an OpenRouter key a description of what they show. Both end up on
 * the attachment and, through `messages.image_text`, in the full-text index.
 *
 * Downloading goes through Discord's one-request queue, so the daemon does it
 * one image at a time when nothing else is left to do. Reading a downloaded
 * image needs no request to Discord and happens beside the daemon loop.
 *
 * Files are deleted once they are read: an archive holds gigabytes of images
 * nobody asked to keep. One that get_attachment already saved is read in place.
 */

/** Images larger than this are not downloaded. */
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

/**
 * Images being read at the same time. No new one is downloaded until one is done.
 * Reading a large photo takes over 600 MB, so more than one is a lot to ask of a small server.
 */
const MAX_ACTIVE = 1;

const BATCH_SIZE = 100;

/** How long to wait before looking again when every image has been read. */
const LOOK_INTERVAL_MS = 30_000;

/**
 * After an unexpected failure everything pauses briefly, in case it is not
 * about the image, and the image itself waits a day so it cannot hold up the rest.
 */
const PAUSE_MS = 10 * 60_000;
const RETRY_IMAGE_MS = 24 * 60 * 60_000;

/** Statuses with which the CDN says that a file does not exist. */
const GONE_STATUSES = [404, 410];

type Findings = Partial<Pick<Attachment, "ocrText" | "aiDescription" | "imageError">>;

export function createImageReader(
	ctx: SyncContext,
	options: {
		signal: AbortSignal;
		/** Records a failure that happened outside a step of the daemon. */
		onError: (what: string, message: string) => void;
	},
) {
	const { config, db, clock, log } = ctx;
	const { signal, onError } = options;

	const describe =
		config.openRouter && createDescriber({ config: config.openRouter, clock, signal });

	const downloadsDir = join(config.dataDir, "tmp-images");
	// Left behind when the daemon was stopped halfway.
	rmSync(downloadsDir, { recursive: true, force: true });

	let batch: string[] = [];
	const active = new Map<string, Promise<void>>();
	/** Attachment id to the time it may be tried again. */
	const parked = new Map<string, number>();
	let nextLookAt = 0;
	let pausedUntil = 0;
	let describerPausedUntil = 0;

	const canDescribe = () => describe !== undefined && describerPausedUntil <= clock.now();

	const wantsText = (image: Attachment) => config.imageOcr && image.ocrText === null;

	const wantsDescription = (image: Attachment) => canDescribe() && image.aiDescription === null;

	/** Ids of the newest images that still miss something we can find out. */
	function findUnread() {
		return db
			.select({ id: attachments.id })
			.from(attachments)
			.innerJoin(channels, eq(channels.id, attachments.channelId))
			.where(
				and(
					readable,
					inArray(attachments.contentType, READABLE_IMAGE_TYPES),
					isNotNull(attachments.width),
					isNotNull(attachments.height),
					isNull(attachments.imageError),
					or(
						config.imageOcr ? isNull(attachments.ocrText) : undefined,
						canDescribe() ? isNull(attachments.aiDescription) : undefined,
					),
					notInArray(attachments.id, [...parked.keys(), ...active.keys()]),
				),
			)
			.orderBy(desc(attachments.messageId), attachments.id)
			.limit(BATCH_SIZE)
			.all()
			.map((row) => row.id);
	}

	/** The image to work on now. Undefined when there is none, or enough are being read. */
	function next(): Attachment | undefined {
		const now = clock.now();

		if (!config.imageOcr && !canDescribe()) return undefined;

		if (active.size >= MAX_ACTIVE || pausedUntil > now) return undefined;

		if (batch.length === 0 && nextLookAt <= now) {
			for (const [id, until] of parked) {
				if (until <= now) parked.delete(id);
			}

			batch = findUnread();

			if (batch.length === 0) nextLookAt = now + LOOK_INTERVAL_MS;
		}

		for (let id = batch.shift(); id !== undefined; id = batch.shift()) {
			// Read again: its URL may be newer, and descriptions may have been paused since.
			const image = db.select().from(attachments).where(eq(attachments.id, id)).get();

			if (image && (wantsText(image) || wantsDescription(image))) return image;
		}

		return undefined;
	}

	/** Stores what was found and rebuilds the message's searchable image text from all its images. */
	function save(image: Attachment, findings: Findings) {
		db.transaction((tx) => {
			tx.update(attachments).set(findings).where(eq(attachments.id, image.id)).run();

			const imageText = tx
				.select({ ocrText: attachments.ocrText, aiDescription: attachments.aiDescription })
				.from(attachments)
				.where(eq(attachments.messageId, image.messageId))
				.orderBy(attachments.id)
				.all()
				.flatMap((row) => [row.aiDescription, row.ocrText])
				.filter(Boolean)
				.join("\n");

			tx.update(messages)
				.set({ imageText: imageText || null })
				.where(eq(messages.id, image.messageId))
				.run();
		});
	}

	const park = (id: string) => parked.set(id, clock.now() + RETRY_IMAGE_MS);

	/** Sets an image that failed unexpectedly aside, and gives whatever is wrong time to pass. */
	function hold(id: string) {
		park(id);
		pausedUntil = clock.now() + PAUSE_MS;
	}

	/** Reads a file that is on disk. Failures are recorded, never thrown. */
	async function read(image: Attachment, path: string) {
		const what = `reading of image ${image.id}`;

		try {
			const { text, preview } = await readImage(path, {
				ocr: wantsText(image),
				preview: wantsDescription(image),
				signal,
			});

			signal.throwIfAborted();

			if (text !== undefined) save(image, { ocrText: text });

			if (describe && preview !== undefined) {
				const aiDescription = await describe(preview);

				signal.throwIfAborted();
				save(image, { aiDescription });
			}

			log.debug("image read", { id: image.id });
		} catch (error) {
			// The database may be closed by now.
			if (signal.aborted) return;
			const message = error instanceof Error ? error.message : String(error);

			if (error instanceof UnreadableImageError) {
				save(image, { imageError: message });
				log.info("image cannot be read", { id: image.id, reason: message });

				return;
			}

			onError(what, message);

			// Text is still read while OpenRouter is unavailable.
			if (error instanceof DescriberUnavailableError) {
				park(image.id);
				describerPausedUntil = clock.now() + PAUSE_MS;
			} else {
				hold(image.id);
			}
		}
	}

	/**
	 * Gets the image from disk or Discord and starts reading it. Resolves once
	 * the file is there; what follows is awaited by `settled`.
	 */
	async function start(image: Attachment) {
		if (image.size > MAX_IMAGE_BYTES) {
			save(image, { imageError: `The file is larger than ${MAX_IMAGE_BYTES / 1024 ** 2} MB.` });

			return;
		}

		const saved = image.localPath === null ? undefined : join(config.dataDir, image.localPath);
		const kept = saved !== undefined && (await Bun.file(saved).exists());
		const path = kept ? saved : join(downloadsDir, image.id);

		if (!kept) {
			mkdirSync(downloadsDir, { recursive: true });

			try {
				// The other images on the page get a fresh URL too, which saves their request.
				await downloadAttachment(ctx, image, path, { refreshPageSize: MESSAGE_PAGE_SIZE });
			} catch (error) {
				if (error instanceof ChannelUnreadableError) {
					// Look again: that leaves out the channel's other images.
					batch = [];

					return;
				}

				const gone =
					error instanceof AttachmentGoneError ||
					(error instanceof DownloadError && GONE_STATUSES.includes(error.status));

				if (!gone) throw error;
				save(image, { imageError: error.message });

				return;
			}
		}

		const reading = read(image, path).finally(() => {
			active.delete(image.id);

			if (!kept) rmSync(path, { force: true });
		});

		active.set(image.id, reading);
	}

	return {
		next,
		start,
		hold,
		/** Resolves when no image is being read. */
		async settled() {
			await Promise.all(active.values());
		},
	};
}
