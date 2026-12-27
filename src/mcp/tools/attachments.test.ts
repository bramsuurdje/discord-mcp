import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { claimNext, completeOutbox } from "../../db/outbox";
import { attachments } from "../../db/schema";
import { connect, createArchive } from "../test-fixture";

const dataDir = mkdtempSync(join(tmpdir(), "discord-mcp-files-"));

afterAll(() => rmSync(dataDir, { recursive: true }));

// A 1x1 transparent PNG.
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

test("get_attachment downloads a file through the outbox and returns it by type", async () => {
	const archive = createArchive({ dataDir });
	const channelId = archive.channel({ name: "general" });
	archive.message({
		channelId,
		authorId: archive.accountId,
		content: "",
		at: "2026-12-01T10:00:00Z",
		files: [
			{
				filename: "pixel.png",
				contentType: "image/png",
				ocrText: "Total\n42",
				aiDescription: "A receipt",
			},
			{ filename: "notes.txt", contentType: "text/plain; charset=utf-8" },
		],
	});

	const [image, notes] = archive.db.select().from(attachments).orderBy(attachments.id).all();

	if (!image || !notes) throw new Error("the fixture has two attachments");
	const { client, call } = await connect(archive.deps);

	// Already on disk: returned straight away, as text.
	await Bun.write(join(dataDir, "attachments/notes.txt"), "remember the milk");
	archive.db
		.update(attachments)
		.set({ localPath: "attachments/notes.txt" })
		.where(eq(attachments.id, notes.id))
		.run();
	const text = await call("get_attachment", { attachment_id: notes.id });
	expect(text.text).toContain("notes.txt · text/plain; charset=utf-8");
	expect(text.text).toEndWith("\n\nremember the milk");

	// Not on disk yet: queued for the daemon, which saves it and records the path.
	const pending = client.callTool({
		name: "get_attachment",
		arguments: { attachment_id: image.id },
	});

	let download = claimNext(archive.db, { syncScopes: [] });

	while (!download) {
		await Bun.sleep(10);
		download = claimNext(archive.db, { syncScopes: [] });
	}

	if (download.kind !== "download_attachment") throw new Error("unreachable");
	expect(download.payload).toEqual({ attachmentId: image.id });
	await Bun.write(join(dataDir, "attachments/pixel.png"), Buffer.from(PNG, "base64"));
	archive.db
		.update(attachments)
		.set({ localPath: "attachments/pixel.png" })
		.where(eq(attachments.id, image.id))
		.run();
	completeOutbox(archive.db, download, { localPath: "attachments/pixel.png" });

	expect((await pending).content).toEqual([
		{
			type: "text",
			text: `pixel.png · image/png · 1 KB · downloaded · attachment ${image.id} · message ${image.messageId}\nFile: ${join(dataDir, "attachments/pixel.png")}\nAI description: A receipt\ntext in image: "Total\n  42"`,
		},
		{ type: "image", data: PNG, mimeType: "image/png" },
	]);
});

test("list_attachments finds a file by its name, the text in it or its description", async () => {
	const archive = createArchive();
	archive.message({
		channelId: archive.channel({ name: "general" }),
		authorId: archive.accountId,
		content: "",
		at: "2026-12-01T10:00:00Z",
		files: [
			{ filename: "invoice.pdf" },
			{ filename: "scan.png", ocrText: "INVOICE 2026-42" },
			{ filename: "desk.png", aiDescription: "An invoice on a desk" },
			{ filename: "cat.png", ocrText: "", aiDescription: "A cat" },
		],
	});
	const { call } = await connect(archive.deps);

	const { text } = await call("list_attachments", { query: "invoice" });

	expect(text).toContain("Attachments 1-3 of 3");
	expect(text).toContain("invoice.pdf");
	expect(text).toMatch(/scan\.png .* · text in image: "INVOICE 2026-42"$/m);
	expect(text).toMatch(/desk\.png .* · AI description: An invoice on a desk$/m);
});
