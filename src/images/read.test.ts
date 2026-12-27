import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { readImage, UnreadableImageError } from "./read";

/** Every read starts a process that loads two models. */
const TIMEOUT_MS = 30_000;

const dir = mkdtempSync(join(tmpdir(), "read-image-"));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const signal = new AbortController().signal;

/** Letters as line segments on a 2x4 grid: a CI runner may have no fonts at all. */
const LETTERS = {
	H: ["0,0 0,4", "2,0 2,4", "0,2 2,2"],
	E: ["2,0 0,0 0,4 2,4", "0,2 2,2"],
	L: ["0,0 0,4 2,4"],
	F: ["2,0 0,0 0,4", "0,2 2,2"],
	T: ["0,0 2,0", "1,0 1,4"],
};

async function writeImage(
	name: string,
	options: { width: number; height: number; word?: (keyof typeof LETTERS)[] },
) {
	const canvas = createCanvas(options.width, options.height);
	const context = canvas.getContext("2d");
	context.fillStyle = "white";
	context.fillRect(0, 0, options.width, options.height);
	context.lineWidth = 7;
	context.lineCap = "square";

	for (const [index, letter] of (options.word ?? []).entries()) {
		for (const stroke of LETTERS[letter]) {
			context.beginPath();

			for (const point of stroke.split(" ")) {
				const [x = 0, y = 0] = point.split(",").map(Number);
				context.lineTo(100 + index * 46 + x * 14, 100 + y * 13);
			}

			context.stroke();
		}
	}

	const path = join(dir, name);
	await Bun.write(path, canvas.toBuffer("image/png"));

	return path;
}

test(
	"reads the text in an image and makes a small JPEG of it",
	async () => {
		const path = await writeImage("text.png", {
			width: 1600,
			height: 400,
			word: ["T", "H", "E", "L", "E", "F", "T"],
		});

		const { text, preview } = await readImage(path, { ocr: true, preview: true, signal });

		expect(text).toBe("THELEFT");

		const jpeg = Buffer.from(preview ?? "", "base64");

		expect(jpeg.subarray(0, 3).toString("hex")).toBe("ffd8ff");

		const { width, height } = await loadImage(jpeg);

		expect({ width, height }).toEqual({ width: 1024, height: 256 });
	},
	TIMEOUT_MS,
);

test(
	"an image without text gives an empty text, and only what was asked for",
	async () => {
		const path = await writeImage("blank.png", { width: 300, height: 200 });

		expect(await readImage(path, { ocr: true, preview: false, signal })).toEqual({
			text: "",
			preview: undefined,
		});
	},
	TIMEOUT_MS,
);

test(
	"a file that can never be read is told apart from a read that failed",
	async () => {
		const corrupt = join(dir, "corrupt.png");

		const intact = await Bun.file(
			await writeImage("intact.png", { width: 64, height: 64 }),
		).bytes();

		await Bun.write(corrupt, intact.slice(0, 20));
		const options = { ocr: true, preview: true, signal };

		await expect(readImage(corrupt, options)).rejects.toBeInstanceOf(UnreadableImageError);

		const missing = readImage(join(dir, "missing.png"), options);
		await expect(missing).rejects.toThrow("The image reader failed");
		await expect(missing).rejects.not.toBeInstanceOf(UnreadableImageError);
	},
	TIMEOUT_MS,
);
