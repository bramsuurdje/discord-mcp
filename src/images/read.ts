import { join } from "node:path";
import { z } from "zod";

/** An image that takes longer than this is given up on. Most take about a second. */
const READ_TIMEOUT_MS = 60_000;

const READER = join(import.meta.dir, "reader.ts");

/** What ./reader.ts prints: the result, or why the file can never be read. */
const outputSchema = z.union([
	z.object({ unreadable: z.string() }),
	z.object({ text: z.string().optional(), preview: z.string().optional() }),
]);

export type ReaderOutput = z.infer<typeof outputSchema>;

/** The file itself is the problem (corrupt, too large), so trying again is pointless. */
export class UnreadableImageError extends Error {
	override name = "UnreadableImageError";
}

/**
 * Reads the text in an image and makes a small JPEG (base64) of it, in a child
 * process (./reader.ts). The files come from strangers and are decoded by
 * native code: a crash or a hang stays in the child, and its memory is given
 * back after every image.
 *
 * Throws UnreadableImageError when the file can never be read, and a plain
 * Error when this attempt failed.
 */
export async function readImage(
	path: string,
	options: { ocr: boolean; preview: boolean; signal: AbortSignal },
): Promise<{ text: string | undefined; preview: string | undefined }> {
	options.signal.throwIfAborted();
	const startedAt = performance.now();

	const child = Bun.spawn(
		// Without the flag, Bun would load the secrets in .env into the child.
		[process.execPath, "--no-env-file", READER, path, String(options.ocr), String(options.preview)],
		{
			// No secrets, and onnxruntime reports usage to Microsoft unless told not to.
			env: { ORT_DISABLE_TELEMETRY: "1" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			signal: options.signal,
			timeout: READ_TIMEOUT_MS,
			killSignal: "SIGKILL",
		},
	);

	const [stdout, stderr, exitCode] = await Promise.all([
		child.stdout.text(),
		child.stderr.text(),
		child.exited,
	]);

	options.signal.throwIfAborted();

	if (child.signalCode !== null) {
		const seconds = Math.round((performance.now() - startedAt) / 1000);

		throw new Error(
			`The image reader was stopped by ${child.signalCode} after ${seconds} s (the limit is ${READ_TIMEOUT_MS / 1000} s)`,
		);
	}

	if (exitCode !== 0) {
		throw new Error(
			`The image reader failed (exit code ${exitCode}): ${stderr.trim().slice(-500)}`,
		);
	}

	// The result is the last line: anything above it was logged by a library.
	const output = outputSchema.parse(JSON.parse(stdout.slice(stdout.lastIndexOf("\n") + 1)));

	if ("unreadable" in output) throw new UnreadableImageError(output.unreadable);

	return { text: output.text, preview: output.preview };
}
