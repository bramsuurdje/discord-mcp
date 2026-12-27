import { join } from "node:path";
import { createCanvas, Image } from "@napi-rs/canvas";
import type { ReaderOutput } from "./read";

/**
 * Child process behind readImage (see ./read.ts). It reads one image and prints
 * one line of JSON, a ReaderOutput.
 *
 *   bun reader.ts <path> <ocr: true|false> <preview: true|false>
 *
 * Exit code 0: the last line of stdout is the result, which can be that the
 * file is unreadable. Otherwise stderr says what went wrong this time.
 */

const MODELS = join(import.meta.dir, "../../models/ppocrv6-tiny");

/** Decoded, an image takes 4 bytes per pixel: 200 MB at this size. */
const MAX_PIXELS = 50_000_000;

/** The size the OCR library cuts lines of text from, so more pixels only cost time. */
const OCR_MAX_SIDE = 2000;

/** An image longer and thinner than this has no room for text once it is scaled down. */
const OCR_MAX_ASPECT_RATIO = 200;

const PREVIEW_MAX_SIDE = 1024;

const PREVIEW_QUALITY = 80;

/** OCR runs next to the sync, so it does not get every core. */
const OCR_THREADS = 2;

/**
 * First bytes of the formats that are read, as Latin-1. The canvas library
 * accepts more, SVG among them, which has no place in a decoder for untrusted files.
 */
const SIGNATURES = [
	/^\u0089PNG/,
	/^\xff\xd8\xff/,
	/^GIF8[79]a/,
	/^RIFF[^]{4}WEBP/,
	/^[^]{4}ftyp[^]{0,64}avi[fs]/,
];

/** Decodes the image (the first frame of an animation), or says why it never can be. */
async function decode(bytes: Uint8Array): Promise<Image | { unreadable: string }> {
	const start = Buffer.from(bytes.subarray(0, 80)).toString("latin1");

	if (!SIGNATURES.some((signature) => signature.test(start))) {
		return { unreadable: "Not a PNG, JPEG, WebP, GIF or AVIF image" };
	}

	const image = new Image();

	try {
		// This reads the header only. The pixels are decoded by decode().
		image.src = bytes;

		if (image.width * image.height > MAX_PIXELS) {
			return {
				unreadable: `Too large to read: ${image.width}x${image.height} is over ${MAX_PIXELS / 1e6} megapixels`,
			};
		}

		await image.decode();
	} catch (error) {
		return {
			unreadable: `Cannot be decoded: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	return image;
}

/** Draws the image on white, scaled down to fit `maxSide`. */
function draw(image: Image, maxSide: number) {
	const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
	const width = Math.max(1, Math.round(image.width * scale));
	const height = Math.max(1, Math.round(image.height * scale));
	const canvas = createCanvas(width, height);
	const context = canvas.getContext("2d");
	context.fillStyle = "white";
	context.fillRect(0, 0, width, height);
	context.imageSmoothingQuality = "high";
	context.drawImage(image, 0, 0, width, height);

	return canvas;
}

function preview(image: Image) {
	return draw(image, PREVIEW_MAX_SIDE).toBuffer("image/jpeg", PREVIEW_QUALITY).toString("base64");
}

async function recognize(image: Image) {
	const longest = Math.max(image.width, image.height);

	if (longest / Math.min(image.width, image.height) > OCR_MAX_ASPECT_RATIO) return "";

	// ppu-paddle-ocr always imports OpenCV, which costs half a second and 100 MB
	// per image. The canvas-native engine never calls it, so it gets an empty one.
	Bun.plugin({
		name: "no-opencv",
		setup(build) {
			build.module("@techstark/opencv-js", () => ({ exports: { default: {} }, loader: "object" }));
		},
	});

	// The library logs a failed inference and returns no text, which would be
	// stored as "this image has none". Throwing from the log call surfaces it.
	console.error = (...details) => {
		throw new Error(details.join(" "));
	};

	const { PaddleOcrService } = await import("ppu-paddle-ocr");

	const service = new PaddleOcrService({
		model: {
			detection: join(MODELS, "PP-OCRv6_tiny_det.ort"),
			recognition: join(MODELS, "PP-OCRv6_tiny_rec.ort"),
			charactersDictionary: join(MODELS, "ppocrv6_tiny_dict.txt"),
		},
		// The library's own default, computed before the image is scaled down.
		detection: { maxSideLength: Math.min(1920, Math.max(960, longest * 0.75)) },
		processing: { engine: "canvas-native" },
		// The arena saves work across many runs. Here it only adds up to 100 MB.
		session: { intraOpNumThreads: OCR_THREADS, enableCpuMemArena: false },
	});

	await service.initialize();

	const { text } = await service.recognize(draw(image, OCR_MAX_SIDE));

	return text.trim();
}

async function read(
	path: string,
	options: { ocr: boolean; preview: boolean },
): Promise<ReaderOutput> {
	const image = await decode(await Bun.file(path).bytes());

	if ("unreadable" in image) return image;

	return {
		text: options.ocr ? await recognize(image) : undefined,
		preview: options.preview ? preview(image) : undefined,
	};
}

const [path = "", ocr, withPreview] = Bun.argv.slice(2);

const output = await read(path, { ocr: ocr === "true", preview: withPreview === "true" });

// The line break ends whatever a library may have printed before it.
await Bun.write(Bun.stdout, `\n${JSON.stringify(output)}`);
